import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReserveMessagingConnection } from "../../../core/src/messaging-providers.js";
import {
  createSmsOptOutClassifier,
  SMS_PROVIDER_IDS,
} from "../../../core/src/sms.js";
import { ProviderError } from "../types.js";
import { twilioSmsBinding } from "./twilio.js";
import { unifonicSmsBinding } from "./unifonic-adapter.js";
import { unifonicSenderId, unifonicWebhookSecret } from "./unifonic.js";
import { vonageSmsBinding } from "./vonage-adapter.js";
import { vonageWebhookSettings } from "./vonage-webhook.js";

const { twilio, vonage, unifonic } = SMS_PROVIDER_IDS;
const actorSchema = z.strictObject({ tenantId: z.uuid(), actorId: z.uuid() });
const { connectionId, expectedVersion } = ReserveMessagingConnection.shape;
// Staging revalidates the consumed version with the same core schema.
const selection = {
  connectionId,
  expectedVersion: expectedVersion.refine(
    (v) => expectedVersion.safeParse(v + 1).success,
  ),
};
const token = z
  .string()
  .regex(/^[!-~]{16,4096}$/u)
  .refine((value) => !value.includes("://"));
const hmacKey = z
  .string()
  .min(16)
  .max(4096)
  .refine(
    (value) =>
      value.trim() === value &&
      !/[\p{Cc}\p{Cf}\p{Cs}]|:\/\//u.test(value) &&
      Buffer.byteLength(value) <= 4096,
  );
const owned = { tenantId: true, connectionId: true } as const;
const requestSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    ...selection,
    provider: z.literal(twilio),
    configuration: twilioSmsBinding.omit({
      ...owned,
      inboundUrl: true,
      statusCallbackUrl: true,
    }),
    credentials: z.strictObject({ token, hmacKey: hmacKey.optional() }),
  }),
  z.strictObject({
    ...selection,
    provider: z.literal(vonage),
    configuration: z.strictObject(vonageSmsBinding.shape).omit({
      ...owned,
      webhookPath: true,
      apiKeyRef: true,
      apiSecretRef: true,
      signatureSecretRef: true,
    }),
    credentials: z.strictObject({
      token,
      apiKey: vonageWebhookSettings.shape.apiKey,
      hmacKey: vonageWebhookSettings.shape.signatureSecret.pipe(hmacKey),
    }),
  }),
  z.strictObject({
    ...selection,
    provider: z.literal(unifonic),
    configuration: z
      .strictObject(unifonicSmsBinding.shape)
      .omit({
        ...owned,
        appSidRef: true,
        webhookSecretRef: true,
      })
      .extend({ senderId: unifonicSenderId }),
    credentials: z.strictObject({ token, hmacKey: unifonicWebhookSecret }),
  }),
]);
const receiptSchema = z.strictObject({
  stageId: z.uuidv4(),
  version: expectedVersion,
});
type Actor = z.infer<typeof actorSchema>;
export type SmsStageRequest = z.infer<typeof requestSchema>;
type Selection = Pick<
  SmsStageRequest,
  "provider" | "connectionId" | "expectedVersion"
>;
type Reserved = Readonly<
  Actor &
    Pick<Selection, "provider" | "connectionId"> & {
      version: number;
      channelType: "SMS";
      state: "PROVISIONING";
    }
>;

export type SmsStageDependencies = {
  /** Bound to the authenticated principal and request by the control API. */
  reserve(input: Selection): Promise<unknown>;
  /** Return independent provider evidence for these credentials, never a client assertion. */
  verifySender(
    scope: Reserved,
    settings: Readonly<SmsStageRequest["configuration"]>,
    credentials: Readonly<SmsStageRequest["credentials"]>,
  ): Promise<ReturnType<typeof expectedEvidence> | null>;
  /** Only the shared route issuer may allocate a future Twilio callback token. */
  preissueRoute(
    scope: Reserved,
  ): Promise<Reserved & { routeToken: string; routeTokenHash: string }>;
  stageCredentials(
    reservation: Selection,
    material: {
      readonly primary: Readonly<
        SmsStageRequest["credentials"] & { routeToken?: string }
      >;
    },
  ): Promise<{ stageId: string; version: number }>;
};

function unavailable(code: string): never {
  throw new ProviderError(
    "SMS setup unavailable",
    false,
    code,
    undefined,
    code !== "SMS_STAGE_UNCONFIRMED",
  );
}

// Keep real own data properties for the credential writer, outside JSON,
// ordinary diagnostics and object spreads. Never return raw credentials.
function internal<T extends object, U extends object>(target: T, fields: U) {
  for (const [key, value] of Object.entries(fields))
    Object.defineProperty(target, key, { value });
  return Object.freeze(target) as Readonly<T & U>;
}

// Only inspect values of schema-validated settings. A short Vonage API key
// can legitimately be a substring of a field name.
function containsSecret(value: unknown, secrets: string[]): boolean {
  if (typeof value === "string")
    return secrets.some((secret) => value.includes(secret));
  return (
    !!value &&
    typeof value === "object" &&
    Object.values(value).some((item) => containsSecret(item, secrets))
  );
}

function validate(input: unknown) {
  const request = requestSchema.parse(input);
  const { configuration, credentials } = request;
  if (request.provider === twilio) {
    const { signing } = request.configuration;
    if (
      !!signing !== Object.hasOwn(credentials, "hmacKey") ||
      (signing && !credentials.hmacKey)
    )
      unavailable("SMS_SETUP_INVALID");
    if (signing) Object.freeze(signing);
  }
  if (
    "additionalOptOutKeywords" in configuration &&
    configuration.additionalOptOutKeywords
  ) {
    const words = configuration.additionalOptOutKeywords;
    createSmsOptOutClassifier(words);
    if (words.some((word) => word.includes("://")))
      unavailable("SMS_SETUP_INVALID");
    Object.freeze(words);
  }
  const values = Object.values(credentials);
  if (
    new Set(values).size !== values.length ||
    containsSecret(configuration, values)
  )
    unavailable("SMS_SETUP_INVALID");
  Object.freeze(configuration);
  return request;
}

// The verifier must authenticate the exact account and sender with these
// credentials and confirm callback policy. Local STOP keywords are unrelated.
function expectedEvidence(scope: Reserved, request: SmsStageRequest) {
  const base = { ...scope, sender: request.configuration.sender };
  if (request.provider === twilio) {
    const { accountSid, signing } = request.configuration;
    return { ...base, accountSid, ...(signing ? { signing } : {}) };
  }
  if (request.provider === vonage)
    return {
      ...base,
      apiKey: request.credentials.apiKey,
      signedWebhooks: request.configuration.signedWebhooks,
    };
  return {
    ...base,
    accountId: request.configuration.accountId,
    senderId: request.configuration.senderId,
    deliveryReportsOnly: true,
  };
}

// These are adapter-local field selectors. The worker resolves only the
// revision's exact primary reference, never one of these aliases.
function revisionSettings(scope: Reserved, request: SmsStageRequest) {
  const prefix = `secret://${scope.tenantId}/connections/${scope.connectionId}/`;
  if (request.provider === vonage)
    return Object.freeze({
      ...request.configuration,
      apiKeyRef: prefix + "vonage/key",
      apiSecretRef: prefix + "vonage/send",
      signatureSecretRef: prefix + "vonage/sign",
    });
  if (request.provider === unifonic)
    return Object.freeze({
      ...request.configuration,
      appSidRef: prefix + "unifonic/app",
      webhookSecretRef: prefix + "unifonic/report",
    });
  return request.configuration;
}

/** Internal only. Staging does not create a revision or enable any traffic. */
export async function stageSmsConnection(
  deps: SmsStageDependencies,
  actor: Actor,
  input: unknown,
) {
  let code = "SMS_SETUP_INVALID";
  try {
    const principal = actorSchema.parse(actor);
    const request = validate(input);
    const {
      connectionId,
      expectedVersion,
      provider,
      configuration,
      credentials,
    } = request;
    const receipt = {
      connectionId,
      provider,
      channelType: "SMS",
      state: "PROVISIONING",
      version: expectedVersion + 1,
    } as const;
    const scope = Object.freeze({ ...principal, ...receipt });
    // Never consume a one-use reservation when setup cannot even start.
    if (
      typeof deps.verifySender !== "function" ||
      typeof deps.stageCredentials !== "function" ||
      (provider === twilio && typeof deps.preissueRoute !== "function")
    )
      unavailable(code);
    code = "SMS_RESERVATION_UNAVAILABLE";
    const reserved = await deps.reserve({
      connectionId,
      expectedVersion,
      provider,
    });
    if (!isDeepStrictEqual(reserved, scope)) unavailable(code);

    code = "SMS_SENDER_UNVERIFIED";
    const evidence = await deps.verifySender(
      scope,
      configuration,
      internal({}, credentials),
    );
    if (!isDeepStrictEqual(evidence, expectedEvidence(scope, request)))
      unavailable(code);

    let routeTokenHash: string | undefined;
    let primary: SmsStageRequest["credentials"] & { routeToken?: string } =
      credentials;
    if (provider === twilio) {
      code = "SMS_ROUTE_UNAVAILABLE";
      // The issuer keeps the one-time token non-enumerable.
      const {
        routeToken,
        routeTokenHash: digest,
        ...owner
      } = await deps.preissueRoute(scope);
      if (typeof routeToken !== "string" || !/^[\w-]{43}$/u.test(routeToken))
        unavailable(code);
      routeTokenHash = createHash("sha256").update(routeToken).digest("hex");
      if (
        !isDeepStrictEqual(owner, scope) ||
        routeTokenHash !== digest ||
        containsSecret(configuration, [routeToken]) ||
        Object.values(credentials).includes(routeToken)
      )
        unavailable(code);
      primary = { ...credentials, routeToken };
    }

    code = "SMS_STAGE_UNCONFIRMED";
    const staged = receiptSchema.parse(
      await deps.stageCredentials(
        { connectionId, provider, expectedVersion: scope.version },
        Object.freeze({ primary: internal({}, primary) }),
      ),
    );
    if (staged.version !== scope.version) unavailable(code);
    return internal(receipt, {
      stageId: staged.stageId,
      configuration: revisionSettings(scope, request),
      routeTokenHash,
    });
  } catch {
    // Neither a provider exception nor a validation error may echo private input.
    // A lost stage receipt leaves compensation to the shared lifecycle.
    unavailable(code);
  }
}
