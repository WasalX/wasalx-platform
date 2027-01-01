import { createHash, timingSafeEqual } from "node:crypto";
import { inspect, isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MessagingStageReceipt } from "../../../core/src/messaging-providers.js";
import { SMS_PROVIDER_IDS } from "../../../core/src/sms.js";
import { twilioSmsBinding } from "./twilio.js";
import { unifonicSmsBinding } from "./unifonic-adapter.js";
import { vonageWebhookSettings } from "./vonage-webhook.js";

const { twilio, vonage, unifonic } = SMS_PROVIDER_IDS;
const owner = {
  tenantId: z.uuid(),
  connectionId: MessagingStageReceipt.shape.connectionId,
};
const reservation = z.strictObject({
  ...owner,
  actorId: z.uuid(),
  provider: z.enum(SMS_PROVIDER_IDS),
  version: MessagingStageReceipt.shape.version.gt(1),
  state: z.literal("PROVISIONING"),
  channelType: z.literal("SMS"),
});

const common = {
  ...owner,
  schema: z.literal(1),
  revision: z.uuidv4(),
  credentialSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  sender: twilioSmsBinding.shape.sender,
};
const approval = z.discriminatedUnion("provider", [
  z.strictObject({
    ...common,
    provider: z.literal(twilio),
    accountSid: twilioSmsBinding.shape.accountSid,
    // An explicit null attests to account-token signatures.
    signing: twilioSmsBinding.shape.signing.unwrap().nullable(),
  }),
  z.strictObject({
    ...common,
    provider: z.literal(vonage),
    signedWebhooks: vonageWebhookSettings.shape.signedWebhooks,
  }),
  z.strictObject({
    ...common,
    provider: z.literal(unifonic),
    accountId: unifonicSmsBinding.shape.accountId,
    senderId: unifonicSmsBinding.shape.senderId,
    deliveryReportsOnly: z.literal(true),
  }),
]);

type Approval = z.infer<typeof approval>;
type Scope = z.infer<typeof reservation>;
type Secrets = {
  resolveSmsSenderApproval(
    owner: Pick<Scope, "tenantId" | "connectionId">,
  ): Promise<string>;
};

// Staging supplies validated, non-enumerable own properties. Hash all fields in
// fixed order, including the Vonage account key and any separate signing key.
function matchCredentials(row: Approval, material: object) {
  const hasApiKey = row.provider === vonage;
  const hasSigningKey = row.provider !== twilio || row.signing !== null;
  const keys = ["token"];
  if (hasApiKey) keys.push("apiKey");
  if (hasSigningKey) keys.push("hmacKey");
  if (Reflect.ownKeys(material).length !== keys.length) return null;
  const values = new Map<string, string>();
  for (const key of keys) {
    const value = Object.getOwnPropertyDescriptor(material, key)?.value;
    if (typeof value !== "string" || !value.trim()) return null;
    values.set(key, value);
  }
  const apiKey = values.get("apiKey");
  if (
    hasApiKey &&
    !vonageWebhookSettings.shape.apiKey.safeParse(apiKey).success
  )
    return null;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        row.provider,
        values.get("token"),
        apiKey,
        values.get("hmacKey"),
      ]),
    )
    .digest();
  if (!timingSafeEqual(digest, Buffer.from(row.credentialSha256, "hex")))
    return null;
  return { apiKey };
}

// Staging compares enumerable fields including the Vonage account key.
// Keep successful proofs out of ordinary logs and JSON.
function proof<T extends object>(result: T) {
  const redact = () => "[SMS sender evidence]";
  return Object.freeze(
    Object.defineProperties(result, {
      toJSON: { value: redact },
      [inspect.custom]: { value: redact },
    }),
  );
}

function evidence(
  scope: Scope,
  row: Approval,
  settings: object,
  material: object,
) {
  if (
    row.tenantId !== scope.tenantId ||
    row.connectionId !== scope.connectionId ||
    row.provider !== scope.provider
  )
    return null;
  const match = matchCredentials(row, material);
  if (!match) return null;
  // Only local STOP words are outside the provider's authority.
  const { additionalOptOutKeywords, ...actual } = settings as {
    additionalOptOutKeywords?: unknown;
  };
  const { sender } = row;
  switch (row.provider) {
    case twilio: {
      const binding = {
        sender,
        accountSid: row.accountSid,
        ...(row.signing && { signing: Object.freeze(row.signing) }),
      };
      return isDeepStrictEqual(actual, binding)
        ? proof({ ...scope, ...binding })
        : null;
    }
    case vonage: {
      const binding = { sender, signedWebhooks: row.signedWebhooks };
      return match.apiKey && isDeepStrictEqual(actual, binding)
        ? proof({ ...scope, ...binding, apiKey: match.apiKey })
        : null;
    }
    case unifonic: {
      const binding = {
        sender,
        accountId: row.accountId,
        senderId: row.senderId,
      };
      return additionalOptOutKeywords === undefined &&
        isDeepStrictEqual(actual, binding)
        ? proof({
            ...scope,
            ...binding,
            deliveryReportsOnly: row.deliveryReportsOnly,
          })
        : null;
    }
  }
}

/** One instance per authenticated handoff. Re-read the approval against the
 * actual staged provider material immediately before adopting the revision. */
export function smsSenderVerifier(secrets: Secrets) {
  let started = false;
  let pin: { scope: Scope; row: Approval } | undefined;

  async function read(
    input: unknown,
    settings: object,
    credentials: object,
    expected?: Scope,
  ) {
    try {
      const scope = reservation.parse(input);
      if (expected && !isDeepStrictEqual(scope, expected)) return null;
      const { tenantId, connectionId } = scope;
      const raw = await secrets.resolveSmsSenderApproval({
        tenantId,
        connectionId,
      });
      const record: unknown = JSON.parse(raw);
      // A duplicate field (including an escaped spelling) cannot round-trip.
      if (JSON.stringify(record) !== raw) return null;
      const row = approval.parse(record);
      const proof = evidence(scope, row, settings, credentials);
      return proof && { scope, row, proof };
    } catch {
      // Sidecar and schema errors may contain private configuration.
      return null;
    }
  }

  return {
    async verifySender(input: unknown, settings: object, credentials: object) {
      if (started) return null;
      started = true;
      const verified = await read(input, settings, credentials);
      if (!verified) return null;
      pin = { scope: verified.scope, row: verified.row };
      return verified.proof;
    },
    async recheckForAdoption(
      input: unknown,
      settings: object,
      credentials: object,
    ) {
      const initial = pin;
      pin = undefined;
      if (!initial) return false;
      const current = await read(input, settings, credentials, initial.scope);
      return !!current && isDeepStrictEqual(initial.row, current.row);
    },
  };
}
