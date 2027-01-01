import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { customHttpPresets } from "../../../packages/connectors/src/custom-http/presets.js";
import { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import {
  smsCapabilities,
  unknownOutcome,
} from "../../../packages/connectors/src/sms/dispatch.js";
import {
  createNativeSmsSend,
  type NativeSmsTransport,
} from "../../../packages/connectors/src/sms/send.js";
import { createTwilioSmsAdapter } from "../../../packages/connectors/src/sms/twilio.js";
import { createUnifonicSmsAdapter } from "../../../packages/connectors/src/sms/unifonic-adapter.js";
import { createVonageSmsAdapter } from "../../../packages/connectors/src/sms/vonage-adapter.js";
import { ProviderError } from "../../../packages/connectors/src/types.js";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
} from "../../../packages/core/src/messaging-contract.js";
import { renderOutboundText } from "../../../packages/core/src/outbound-text.js";
import {
  normalizeSmsE164,
  SMS_PROVIDER_IDS,
} from "../../../packages/core/src/sms.js";
import { bindMessagingSecretResolver, type SecretResolver } from "./secrets.js";
import { nativeSmsBinding, parseSmsSettings } from "./sms-binding.js";
import { createSmsSubmissionWriter } from "./sms-delivery.js";

const binding = z.object({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  connectionVersion: z.string().regex(/^[1-9]\d*$/u),
  channelType: z.string(),
  provider: z.string(),
  configuration: z.record(z.string(), z.unknown()),
  secretReference: z.string(),
  providerConnectionId: z.string().min(1).nullable(),
});
const phone = z.strictObject({
  type: z.literal("PHONE"),
  value: z.string().refine((value) => normalizeSmsE164(value) === value),
});
const routeSchema = binding
  .omit({ configuration: true, secretReference: true })
  .extend({
    messageId: z.uuid(),
    sourceRecordId: z.uuid(),
    sourceId: CanonicalMessageSchema.shape.externalId,
    sourceTime: z.iso.datetime({ offset: true }),
    direction: CanonicalMessageSchema.shape.direction,
    conversationId: CanonicalMessageSchema.shape.conversationId,
    messageType: z.literal("TEXT"),
    commentId: z.null(),
    threadExternalId: z.null(),
    sender: phone,
    recipients: z.array(phone).length(1),
  });
const attempt = z.strictObject({
  id: z.uuid(),
  lease: z.uuid(),
  attempts: z.int().positive(),
});
type Permission = { tenantId: string; connectionId: string; recipient: string };
type Scope = Readonly<
  z.infer<typeof binding> & {
    signal: AbortSignal;
    authorizeSend(input: Permission): Promise<boolean>;
  }
>;
type Route = z.infer<typeof routeSchema> & z.infer<typeof binding>;
type Context = Readonly<{
  client: Parameters<typeof createSmsSubmissionWriter>[0];
  job: z.infer<typeof attempt>;
  route: unknown;
}>;
type Dependencies = Pick<NativeSmsTransport, "resolve" | "fetch"> & {
  secrets: SecretResolver;
  publicOrigin: string;
};
type Writer = ReturnType<typeof createSmsSubmissionWriter>;
const presets = {
  [SMS_PROVIDER_IDS.twilio]: customHttpPresets.twilioSms,
  [SMS_PROVIDER_IDS.vonage]: customHttpPresets.vonageSms,
  [SMS_PROVIDER_IDS.unifonic]: customHttpPresets.unifonicSms,
};

function denied(): never {
  throw new ProviderError("SMS unavailable", false, "SMS_SEND_BLOCKED");
}

// Compare the complete dispatcher projection with the pinned database route.
// Neither a job ID alone nor a submitted callback URL is a send authority.
async function lockAttempt(
  client: Context["client"],
  job: Context["job"],
  route: Route,
  message: CanonicalMessage,
) {
  if (client.getTransactionStatus() !== "T") denied();
  const { rows } = await client.query<{
    route: unknown;
    source_record_id: string;
    message_body: string;
    content_type: string;
    route_token_hash: string;
  }>(
    `SELECT pinned.route,m.id AS source_record_id,d.message_body,d.content_type,w.route_token_hash
     FROM delivery_outbox d
     JOIN delivery_attempts a ON a.tenant_id=d.tenant_id AND a.delivery_id=d.id AND a.attempt_number=d.attempts
     JOIN messaging_webhook_routes w ON w.tenant_id=d.tenant_id AND w.connection_id=d.messaging_connection_id
     CROSS JOIN LATERAL app.lock_canonical_delivery_route(d) pinned
     JOIN messaging_messages m ON m.tenant_id=d.tenant_id AND m.conversation_id=d.messaging_conversation_record_id
       AND m.external_message_id=pinned.route->>'sourceId'
     WHERE d.tenant_id=app.current_tenant_id() AND d.tenant_id=$1 AND d.id=$2 AND d.lease_id=$3 AND d.attempts=$4
       AND current_setting('transaction_isolation')='read committed'
       AND d.state='SENDING' AND d.external_message_id IS NULL AND d.lease_expires_at>clock_timestamp()
       AND d.channel_type='SMS' AND d.canonical_route_digest=pinned.binding
       AND d.content_type IN ('text/plain','text/html') AND d.reply_to_message_id IS NULL
       AND NOT app.delivery_has_active_privacy_target(d.id)
       AND a.state='SENDING' AND a.finished_at IS NULL AND a.external_message_id IS NULL
       AND w.state='ACTIVE' AND w.channel_key='SMS' AND w.provider_key=$5 AND w.revision_id=$6
       AND w.connection_version=$7 AND w.connection_id=$8
       AND app.lock_sms_binding($8,$6,$7,$5)
       AND NOT EXISTS (SELECT FROM sms_submissions s WHERE s.tenant_id=d.tenant_id AND s.id=d.id)
       AND d.attempts-1=(SELECT count(*) FROM delivery_attempts history
         WHERE history.tenant_id=d.tenant_id AND history.delivery_id=d.id
           AND history.attempt_number BETWEEN 1 AND d.attempts-1)
       AND NOT EXISTS (SELECT FROM delivery_attempts prior WHERE prior.tenant_id=d.tenant_id
         AND prior.delivery_id=d.id AND prior.id<>a.id AND (prior.state<>'FAILED_RETRYABLE'
           OR prior.finished_at IS NULL OR prior.external_message_id IS NOT NULL))
     FOR UPDATE OF d,a FOR SHARE OF w,m`,
    [
      route.tenantId,
      job.id,
      job.lease,
      job.attempts,
      route.provider,
      route.revisionId,
      route.connectionVersion,
      route.connectionId,
    ],
  );
  const row = rows[0];
  const { sourceRecordId, messageId, ...expected } = route;
  if (
    rows.length !== 1 ||
    messageId !== job.id ||
    row.source_record_id !== sourceRecordId ||
    !isDeepStrictEqual(row.route, expected) ||
    message.text !==
      renderOutboundText({
        text: row.message_body,
        contentType: row.content_type,
      })
  )
    denied();
  return row.route_token_hash;
}

function makeAdapter(
  bound: ReturnType<typeof nativeSmsBinding>,
  permission: Permission,
  transport: NativeSmsTransport,
  recordSubmission: Writer,
) {
  let approved = true;
  const runtime = {
    now: denied,
    resolveSigningKey: denied,
    resolveDelivery: denied,
    resolveWebhookSecret: denied,
    persistWebhook: denied,
    async authorizeSend(input: Permission) {
      const allowed =
        approved &&
        !transport.signal?.aborted &&
        isDeepStrictEqual(input, permission);
      approved = false;
      return allowed;
    },
    send: createNativeSmsSend(bound, transport),
  };
  switch (bound.preset) {
    case "twilioSms":
      return createTwilioSmsAdapter(bound.config, runtime);
    case "unifonicSms":
      return createUnifonicSmsAdapter(bound.config, runtime);
    case "vonageSms":
      return createVonageSmsAdapter(bound.config, {
        ...runtime,
        recordSubmission,
      });
  }
}

async function prepareAdapter(
  route: Route,
  signal: AbortSignal,
  digest: string,
  permission: Permission,
  settings: ReturnType<typeof parseSmsSettings>,
  recordSubmission: Writer,
  { secrets, publicOrigin, resolve, fetch }: Dependencies,
) {
  const { tenantId, connectionId, secretReference, provider } = route;
  const read = bindMessagingSecretResolver(secrets, { ...route, signal });
  const { token, apiKey, routeToken } = await read(secretReference, {
    kind: "exact",
    expectedReference: secretReference,
  });
  if (
    provider === SMS_PROVIDER_IDS.twilio &&
    (!routeToken ||
      createHash("sha256").update(routeToken).digest("hex") !== digest)
  )
    denied();
  const bound = nativeSmsBinding(
    permission,
    settings,
    publicOrigin,
    provider === SMS_PROVIDER_IDS.twilio ? routeToken : undefined,
  );
  if (!token || (bound.preset === "vonageSms" && !apiKey) || signal.aborted)
    denied();
  const tokenRef =
    bound.preset === "twilioSms"
      ? bound.authTokenRef
      : bound.preset === "vonageSms"
        ? bound.config.apiSecretRef
        : bound.config.appSidRef;
  return makeAdapter(
    bound,
    permission,
    {
      signal,
      resolve,
      fetch,
      async resolveSecret(request) {
        if (
          request.signal.aborted ||
          request.provider !== provider ||
          request.tenantId !== tenantId ||
          request.connectionId !== connectionId
        )
          denied();
        if (request.reference === tokenRef) return token;
        if (
          bound.preset === "vonageSms" &&
          request.reference === bound.config.apiKeyRef
        )
          return apiKey;
        return denied();
      },
    },
    recordSubmission,
  );
}

async function sendAndRecord(
  adapter: ReturnType<typeof makeAdapter>,
  message: CanonicalMessage,
  { tenantId, connectionId, recipient }: Permission,
  recordSubmission: Writer,
) {
  const { provider } = message;
  // Vonage records its decoded multipart evidence inside the adapter.
  if (provider === SMS_PROVIDER_IDS.vonage)
    return adapter.sendCanonicalMessage(message);
  let result;
  let rejection;
  try {
    result = await adapter.sendCanonicalMessage(message);
  } catch (error) {
    if (error instanceof ProviderError && error.outcomeKnown) {
      if (!["TWILIO_REJECTED", "UNIFONIC_REJECTED"].includes(error.code))
        throw error;
      rejection = error;
    }
  }
  try {
    await recordSubmission({
      tenantId,
      connectionId,
      messageId: message.id,
      sender: message.sender.value,
      submission: {
        recipient,
        partIds: result ? [result.externalId] : [],
        errorCodes: [],
        outcome: result ? "ACCEPTED" : rejection ? "REJECTED" : "UNKNOWN",
        retryable: false,
      },
    });
  } catch {
    throw unknownOutcome();
  }
  if (rejection) throw rejection;
  if (!result) throw unknownOutcome();
  return result;
}

/** Trusted worker only. Construct once per locked SENDING attempt. No
 * transaction handles, leases or sidecar references go to native adapters. */
export function createSmsRegistryFactory(deps: Dependencies) {
  return async (
    scope: Scope,
    { client, job: input, route: source }: Context,
  ) => {
    const job = attempt.safeParse(input).data;
    const projected = routeSchema.safeParse(source).data;
    const setup = binding.safeParse(scope).data;
    const { signal, authorizeSend } = scope;
    if (
      !job ||
      !projected ||
      !setup ||
      !isDeepStrictEqual(projected, source) ||
      projected.channelType !== "SMS" ||
      projected.messageId !== job.id ||
      !isDeepStrictEqual(setup, binding.parse({ ...setup, ...projected })) ||
      !(signal instanceof AbortSignal) ||
      signal.aborted ||
      typeof authorizeSend !== "function"
    )
      denied();
    const route = { ...structuredClone(setup), ...projected };
    const { tenantId, connectionId, provider, conversationId } = route;
    const settings = parseSmsSettings(provider, route.configuration);
    const [from, to] =
      route.direction === "INBOUND"
        ? [route.recipients[0], route.sender]
        : [route.sender, route.recipients[0]];
    if (
      from.value !== settings.configuration.sender ||
      from.value === to.value ||
      (route.providerConnectionId !== null &&
        ((settings.provider === SMS_PROVIDER_IDS.twilio &&
          route.providerConnectionId !== settings.configuration.accountSid) ||
          (settings.provider === SMS_PROVIDER_IDS.unifonic &&
            route.providerConnectionId !== settings.configuration.accountId)))
    )
      denied();
    const recipient = to.value;
    const permission = Object.freeze({ tenantId, connectionId, recipient });
    const recordSubmission = createSmsSubmissionWriter(client, route, job);
    const registry = new MessagingAdapterRegistry();
    let used = false;
    registry.registerCanonicalAdapter({
      provider,
      channelType: "SMS",
      capabilities: smsCapabilities(presets[settings.provider]),
      verifyWebhook: denied,
      normalizeWebhookEvents: denied,
      async sendCanonicalMessage(raw) {
        if (used || signal.aborted) denied();
        used = true;
        const message = CanonicalMessageSchema.safeParse(raw).data;
        if (
          !message ||
          message.id !== job.id ||
          message.externalId !== job.id ||
          message.provider !== provider ||
          message.conversationId !== conversationId ||
          message.direction !== "OUTBOUND" ||
          message.type !== "TEXT" ||
          !isDeepStrictEqual(message.sender, from) ||
          !isDeepStrictEqual(message.recipients, [to])
        )
          denied();

        let adapter;
        try {
          const digest = await lockAttempt(client, job, route, message);
          // The dispatcher holds the current STOP lock until this call settles.
          // Consume its permission once, before even looking up a credential.
          if (signal.aborted || (await authorizeSend(permission)) !== true)
            denied();
          adapter = await prepareAdapter(
            route,
            signal,
            digest,
            permission,
            settings,
            recordSubmission,
            deps,
          );
        } catch {
          return denied();
        }
        if (signal.aborted || client.getTransactionStatus() !== "T") denied();
        return sendAndRecord(adapter, message, permission, recordSubmission);
      },
    });
    return registry;
  };
}
