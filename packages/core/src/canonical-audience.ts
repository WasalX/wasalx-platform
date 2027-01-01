import { createHash } from "node:crypto";
import type { TicketEventTransaction as Transaction } from "./ticket-event-runtime.js";
import type { Binding } from "./canonical-message-persistence.ts";
import type { CanonicalMessage } from "./messaging-contract.ts";

const sources = {
  x: ["X_DM", "X_MENTION"],
  instagram: ["INSTAGRAM_DM", "INSTAGRAM_COMMENT"],
  slack: ["SLACK_IM", "SLACK_CHANNEL"],
  telegram: ["TELEGRAM_PRIVATE", "TELEGRAM_GROUP"],
} as const;
export type AudienceSource = (typeof sources)[keyof typeof sources][number];
export type AudienceBinding = Binding & { providerConnectionId: string };

function digest(...values: string[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest();
}

function identity(
  b: AudienceBinding,
  source: AudienceSource,
  conversation: string,
  externalId: string,
  sender: string,
  recipient: string,
) {
  return digest(
    b.tenantId,
    b.connectionId,
    b.revisionId,
    b.channelType,
    b.provider,
    b.providerConnectionId,
    source,
    conversation,
    externalId,
    sender,
    recipient,
  );
}

export function providerSources({ provider, channelType }: Binding) {
  if (
    Object.hasOwn(sources, provider) &&
    channelType === provider.toUpperCase()
  )
    return sources[provider as keyof typeof sources];
}

export function inboundEvidence(
  b: AudienceBinding,
  m: CanonicalMessage,
  source: AudienceSource,
) {
  const allowed = providerSources(b);
  if (
    !allowed ||
    !allowed.some((value) => source === value) ||
    !b.providerConnectionId ||
    m.provider !== b.provider ||
    m.direction !== "INBOUND" ||
    m.recipients.length !== 1 ||
    m.sender.type !== "EXTERNAL_ID" ||
    m.recipients[0].type !== "EXTERNAL_ID"
  )
    throw new Error("Invalid inbound audience");
  // X separates DM and post IDs. Slack and Telegram message IDs are chat
  // local. Instagram message IDs remain stable across content types.
  const event = b.provider === "instagram" ? m.externalId : m.id;
  return {
    source,
    direct: source === allowed[0],
    account: b.providerConnectionId,
    revisionId: b.revisionId,
    event: digest(b.tenantId, b.connectionId, b.provider, event),
    binding: identity(
      b,
      source,
      m.conversationId,
      m.externalId,
      m.sender.value,
      m.recipients[0].value,
    ),
  };
}

type DirectSource = Binding & {
  conversationId: string;
  messageId: string;
  sender: string;
  recipient: string;
};

/** Audience proof only. Call inside the same tenant transaction as the
 * independent capability, route, grant, privacy and reply policy checks. */
export async function hasVerifiedDirectAudience(
  client: Transaction,
  expected: DirectSource,
) {
  const direct = providerSources(expected)?.[0];
  if (!direct || !expected.sender || !expected.recipient) return false;
  const { tenantId, connectionId, revisionId, conversationId, messageId } =
    expected;
  const { channelType, provider, sender, recipient } = expected;
  const { rows } = await client.query<{
    provider_connection_id: string;
    external_conversation_id: string;
    external_message_id: string;
    inbound_binding_sha256: Buffer;
  }>(
    `SELECT c.provider_connection_id,v.external_conversation_id,m.external_message_id,m.inbound_binding_sha256
     FROM messaging_messages m
     JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
       AND v.state='OPEN' AND v.legacy_whatsapp_group_id IS NULL
     JOIN messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id
       AND c.channel_type_id=v.channel_type_id AND c.legacy_connection_id IS NULL AND c.state='WORKING'
     JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
       AND r.id=c.active_revision_id AND r.id=m.inbound_revision_id AND r.state='ACTIVE'
     JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
       AND t.channel_key=$6 AND t.state='ACTIVE'
     JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
       AND a.channel_type_id=t.id AND a.provider_key=$7 AND a.state='ACTIVE'
     JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id AND s.conversation_id=v.id
       AND s.id=m.sender_address_id AND s.address_type='EXTERNAL_ID' AND s.address_value=$8
       AND s.address_sha256=encode(sha256(convert_to($8,'UTF8')),'hex')
     JOIN messaging_participant_addresses d ON d.tenant_id=m.tenant_id AND d.conversation_id=v.id
       AND d.address_type='EXTERNAL_ID' AND d.address_value=$9
       AND d.address_sha256=encode(sha256(convert_to($9,'UTF8')),'hex')
       AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type',d.address_type,'value',d.address_value))
     WHERE m.tenant_id=$1 AND app.current_tenant_id()=$1 AND c.id=$2 AND r.id=$3 AND v.id=$4 AND m.id=$5
       AND m.inbound_source=$10 AND m.direction='INBOUND' AND m.redacted_at IS NULL
       AND coalesce(least(m.retention_expires_at,v.retention_expires_at,s.retention_expires_at,d.retention_expires_at),
                    'infinity'::timestamptz)>clock_timestamp()
       AND NOT EXISTS (SELECT FROM privacy_jobs WHERE tenant_id=m.tenant_id AND job_type='DELETE'
                       AND state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
       AND NOT EXISTS (SELECT FROM privacy_job_targets p JOIN privacy_jobs j
         ON j.tenant_id=p.tenant_id AND j.id=p.job_id AND j.job_type IN ('DELETE','RETENTION_SWEEP')
         WHERE p.tenant_id=m.tenant_id AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')
           AND (p.target_type,p.target_id) IN (('MESSAGING_MESSAGE',m.id::text),
             ('MESSAGING_CONVERSATION',v.id::text),('MESSAGING_PARTICIPANT_ADDRESS',s.id::text),
             ('MESSAGING_PARTICIPANT_ADDRESS',d.id::text)))
     FOR SHARE OF m,v,c,r,s,d`,
    [
      tenantId,
      connectionId,
      revisionId,
      conversationId,
      messageId,
      channelType,
      provider,
      sender,
      recipient,
      direct,
    ],
  );
  const row = rows[0];
  return (
    rows.length === 1 &&
    !!row.provider_connection_id &&
    row.inbound_binding_sha256.equals(
      identity(
        { ...expected, providerConnectionId: row.provider_connection_id },
        direct,
        row.external_conversation_id,
        row.external_message_id,
        sender,
        recipient,
      ),
    )
  );
}
