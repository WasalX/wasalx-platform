import { providerSources } from "../../../packages/core/src/canonical-audience.ts";
import type { PoolClient } from "pg";
import { recordSmsOptOut } from "./sms-suppression.js";
import { z } from "zod";
import { smsPresetIdentities } from "../../../packages/connectors/src/sms-presets.js";
import {
  persistCanonicalMessage,
  persistAuthenticatedMessages,
  type Binding,
} from "../../../packages/core/src/canonical-message-persistence.ts";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
} from "../../../packages/core/src/messaging-contract.ts";
import {
  createSmsOptOutClassifier,
  normalizeSmsE164,
} from "../../../packages/core/src/sms.ts";

import {
  normalizeAudience,
  type AudienceVerifier,
} from "./inbound-audience.js";

type VerifiedRoute = Binding & {
  connectionVersion: string;
  routeId: string;
  routeVersion: string;
  requestId: string;
};

type Hooks = {
  enqueueAutomation(
    client: PoolClient,
    ids: { conversationId: string; messageId: string },
  ): Promise<void>;
};

const smsSettings = z.object({
  sender: z.string().optional(),
  from: z.string().optional(),
  additionalOptOutKeywords: z.array(z.string()).optional(),
});

function denied(): never {
  throw new Error("Verified messaging route unavailable");
}

function isStop(configuration: unknown, message: CanonicalMessage) {
  const settings = smsSettings.safeParse(configuration).data;
  const number = settings?.sender ?? settings?.from;
  const [target] = message.recipients;
  if (
    !settings ||
    !number ||
    normalizeSmsE164(number) !== number ||
    (settings.from !== undefined && settings.from !== number) ||
    message.recipients.length !== 1 ||
    target.type !== "PHONE" ||
    target.value !== number ||
    message.sender.type !== "PHONE" ||
    normalizeSmsE164(message.sender.value) !== message.sender.value ||
    message.type !== "TEXT" ||
    !message.text?.trim()
  )
    denied();
  const classify = createSmsOptOutClassifier(settings.additionalOptOutKeywords);
  // A signed carrier opt-out can extend the keywords, never cancel them.
  return (
    classify(message.text) === "OPT_OUT" || message.metadata?.smsOptOut === true
  );
}

/** Only for an adapter-verified message and the server route used for verification.
 * Pass the caller's tenant transaction and enqueue database work only. Any failure
 * must abort that transaction, including a failed STOP write. */
export async function admitVerifiedWebhookMessage(
  client: PoolClient,
  context: VerifiedRoute,
  input: CanonicalMessage,
  hooks: Hooks,
) {
  const { provider, requestId } = context;
  const message = CanonicalMessageSchema.safeParse(input).data;
  if (
    client.getTransactionStatus() !== "T" ||
    !message ||
    message.direction !== "INBOUND" ||
    message.provider !== provider ||
    !z.uuid().safeParse(requestId).success ||
    typeof hooks?.enqueueAutomation !== "function"
  )
    denied();
  const binding = await lockRoute(client, context);
  const stop =
    binding.channelType === "SMS" && isStop(binding.configuration, message);
  // Twilio supplies a stable SID but no send time. Vonage signs its timestamp.
  if (
    binding.channelType === "SMS" &&
    binding.provider === smsPresetIdentities.twilioSms?.id
  )
    binding.timestampSource = "SERVER_RECEIPT";
  const result = await persistCanonicalMessage(client, binding, message);
  if (result.inserted) {
    if (stop)
      await recordSmsOptOut(client, {
        tenantId: binding.tenantId,
        connectionId: binding.connectionId,
        recipient: message.sender.value,
        observedAt: new Date(message.sentAt),
        requestId,
        verifiedOptOut: true,
      });
    else
      await hooks.enqueueAutomation(client, {
        conversationId: result.conversationId,
        messageId: result.messageId,
      });
  }
  return { ...result, suppressed: stop };
}

type LockedRoute = Binding & {
  configuration: unknown;
  secretReference?: string;
  providerConnectionId: string | null;
  connectionVersion: string;
};

async function lockRoute(
  client: PoolClient,
  context: VerifiedRoute,
  audience = false,
) {
  const settings = audience
    ? 'c.secret_reference AS "secretReference",r.configuration'
    : "CASE WHEN t.channel_key='SMS' THEN r.configuration END AS configuration";
  const { rows } = await client.query<LockedRoute>(
    `
    SELECT c.tenant_id AS "tenantId",c.id AS "connectionId",r.id AS "revisionId",
      a.provider_key AS provider,t.channel_key AS "channelType",
      c.provider_connection_id AS "providerConnectionId",c.version::text AS "connectionVersion",
      ${settings}
    FROM messaging_webhook_routes w
    JOIN messaging_connections c ON c.tenant_id=w.tenant_id AND c.id=w.connection_id
    JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
      AND r.connection_id=c.id AND r.id=c.active_revision_id AND r.state='ACTIVE'
    JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.state='ACTIVE'
    JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
      AND a.channel_type_id=t.id AND a.state='ACTIVE'
    WHERE w.tenant_id=$1 AND w.id=$2 AND w.version=$3 AND w.state='ACTIVE'
      AND c.id=$4 AND c.version=$5 AND c.legacy_connection_id IS NULL AND c.state='WORKING'
      AND r.id=$6 AND t.channel_key=$7 AND a.provider_key=$8
      AND t.channel_key NOT IN ('WEB_CHAT','EMAIL','WHATSAPP')
      AND app.lock_current_active_tenant_for_event_admission()
    FOR SHARE OF w,c,r`,
    [
      context.tenantId,
      context.routeId,
      context.routeVersion,
      context.connectionId,
      context.connectionVersion,
      context.revisionId,
      context.channelType,
      context.provider,
    ],
  );
  if (rows.length !== 1) denied();
  return rows[0];
}

/** Resolve a fresh, authenticated adapter under the route lock. No request
 * object or previously decoded canonical message is accepted as evidence.
 * The caller owns the transaction and must roll it back on any failure. */
export async function admitAudienceWebhook(
  client: PoolClient,
  context: VerifiedRoute,
  rawBody: Uint8Array,
  headers: Headers,
  resolveVerifier: (
    route: Readonly<
      LockedRoute & { secretReference: string; providerConnectionId: string }
    >,
  ) => Promise<AudienceVerifier>,
) {
  if (
    client.getTransactionStatus() !== "T" ||
    !z.uuid().safeParse(context.requestId).success ||
    !(rawBody instanceof Uint8Array) ||
    !rawBody.length ||
    rawBody.length > 2_000_000 ||
    !providerSources(context)
  )
    denied();
  const bytes = Buffer.from(rawBody);
  const signed = new Headers(headers);
  const locked = await lockRoute(client, context, true);
  if (!locked.providerConnectionId || !locked.secretReference) denied();
  const binding = Object.freeze({
    ...locked,
    providerConnectionId: locked.providerConnectionId,
    secretReference: locked.secretReference,
  });
  const verifier = await resolveVerifier(binding);
  return persistAuthenticatedMessages(client, binding, () =>
    normalizeAudience(binding, verifier, bytes, signed),
  );
}
