import type { PoolClient } from "pg";
import { z } from "zod";
import { smsPresetIdentities } from "../../../packages/connectors/src/sms-presets.js";
import {
  persistCanonicalMessage,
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

type VerifiedRoute = Binding & {
  connectionVersion: string;
  routeId: string;
  routeVersion: string;
  requestId: string;
};

type Hooks = {
  recordSmsOptOut(
    client: PoolClient,
    input: {
      tenantId: string;
      connectionId: string;
      recipient: string;
      verifiedOptOut: true;
      observedAt: Date;
      requestId: string;
    },
  ): Promise<void>;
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
  const {
    tenantId,
    connectionId,
    revisionId,
    channelType,
    provider,
    routeId,
    routeVersion,
    connectionVersion,
    requestId,
  } = context;
  const message = CanonicalMessageSchema.safeParse(input).data;
  if (
    client.getTransactionStatus() !== "T" ||
    !message ||
    message.direction !== "INBOUND" ||
    message.provider !== provider ||
    !z.uuid().safeParse(requestId).success ||
    typeof hooks?.enqueueAutomation !== "function" ||
    typeof hooks.recordSmsOptOut !== "function"
  )
    denied();
  const { rows } = await client.query<Binding & { configuration: unknown }>(
    `
    SELECT c.tenant_id AS "tenantId",c.id AS "connectionId",r.id AS "revisionId",
      a.provider_key AS provider,t.channel_key AS "channelType",
      CASE WHEN t.channel_key='SMS' THEN r.configuration END AS configuration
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
      tenantId,
      routeId,
      routeVersion,
      connectionId,
      connectionVersion,
      revisionId,
      channelType,
      provider,
    ],
  );
  if (rows.length !== 1) denied();
  const binding = rows[0];
  const stop =
    binding.channelType === "SMS" && isStop(binding.configuration, message);
  // Twilio supplies a stable SID but no send time. Vonage signs its timestamp.
  const receipt =
    binding.channelType === "SMS" &&
    binding.provider === smsPresetIdentities.twilioSms?.id;
  const result = await persistCanonicalMessage(
    client,
    binding,
    message,
    undefined,
    receipt ? "SERVER_RECEIPT" : "PROVIDER",
  );
  if (result.inserted) {
    if (stop)
      await hooks.recordSmsOptOut(client, {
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
