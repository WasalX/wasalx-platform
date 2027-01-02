import type { PoolClient } from "pg";
import { z } from "zod";
import {
  CanonicalMessagingEventsSchema,
  type CanonicalMessagingEvent,
} from "../../../packages/core/src/messaging-contract.js";
import type { MetaSocialBinding } from "../../../packages/connectors/src/meta-social/index.js";
import {
  account,
  hash,
  mid,
} from "../../../packages/connectors/src/meta-social/protocol.js";
import {
  receiptPeer,
  receiptScopeId,
} from "../../../packages/connectors/src/meta-social/webhooks.js";

const provider = z.enum(["instagram", "messenger"]);
const version = z.string().regex(/^[1-9]\d{0,18}$/u);
export const MetaSocialWebhookScope = z.object({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  provider,
  accountId: account,
  revisionId: z.uuid(),
  connectionVersion: version,
  routeId: z.uuid(),
  routeVersion: version,
  channelType: z.enum(["INSTAGRAM", "MESSENGER"]),
});
const watermark = z.strictObject({
  provider,
  accountId: account,
  peerId: account,
  status: z.enum(["DELIVERED", "READ"]),
  watermark: z.int().min(1e12).lt(1e13),
});

function denied(): never {
  throw new Error("Meta receipt scope unavailable");
}

function evidence(binding: MetaSocialBinding, event: CanonicalMessagingEvent) {
  if (event.type === "RECEIPT") {
    const {
      provider,
      status,
      externalMessageId: id,
      receivedAt: at,
      messageId,
      errorCode,
    } = event.receipt;
    const peer = messageId.slice(0, 64);
    if (
      provider !== binding.provider ||
      errorCode !== undefined ||
      !(
        status === "READ" ||
        (provider === "messenger" && status === "DELIVERED")
      ) ||
      !mid.safeParse(id).success ||
      /\p{Cc}/u.test(id) ||
      !/^[0-9a-f]{64}$/u.test(peer) ||
      peer === receiptPeer(binding.accountId) ||
      messageId !== receiptScopeId(binding, peer, id, status, at) ||
      Date.parse(at) < 1e12 ||
      Date.parse(at) >= 1e13 ||
      new Date(at).toISOString() !== at
    )
      denied();
    return { peer, id, status, at };
  }
  if (event.type !== "EVENT" || event.eventType !== "MESSAGE_WATERMARK")
    denied();
  const mark = watermark.safeParse(event.metadata).data;
  if (
    !mark ||
    mark.provider !== binding.provider ||
    mark.accountId !== binding.accountId ||
    mark.peerId === binding.accountId ||
    (mark.provider === "instagram" && mark.status !== "READ") ||
    event.eventId !== hash(binding, mark.status, mark.peerId, mark.watermark)
  )
    denied();
  return {
    peer: receiptPeer(mark.peerId),
    id: null,
    status: mark.status,
    at: new Date(mark.watermark).toISOString(),
  };
}

/**
 * Pass only receipt events from the signature-verifying adapter and the server
 * route used to construct it, in one tenant transaction. A missing outbound
 * projection is never permission to create a message or to send again.
 */
export async function reconcileMetaSocialReceipts(
  client: PoolClient,
  context: z.input<typeof MetaSocialWebhookScope>,
  events: readonly CanonicalMessagingEvent[],
) {
  const scope = MetaSocialWebhookScope.safeParse(context).data;
  const batch = CanonicalMessagingEventsSchema.safeParse(events).data;
  if (
    !scope ||
    scope.channelType !== scope.provider.toUpperCase() ||
    !batch?.length ||
    client.getTransactionStatus() !== "T"
  )
    denied();
  const { tenantId, connectionId, provider, accountId } = scope;
  const binding = { tenantId, connectionId, provider, accountId };
  const facts = batch.map((event) => evidence(binding, event));
  const latest = facts.reduce(
    (max, f) => (f.at > max ? f.at : max),
    facts[0].at,
  );
  const channelId = await lockMetaSocialWebhookRoute(client, scope, latest);

  return insertReceipts(client, scope, channelId, facts);
}

/** Message-only batches need the same route and privacy locks as receipts. */
export async function lockMetaSocialWebhookRoute(
  client: PoolClient,
  scope: z.infer<typeof MetaSocialWebhookScope>,
  latest: string | null,
) {
  const { tenantId, connectionId, provider, accountId } = scope;
  if (client.getTransactionStatus() !== "T") denied();
  const lock = await client.query<{ admitted: boolean }>(
    `SELECT pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0))
       AND app.lock_current_active_tenant_for_event_admission() AS admitted
     WHERE app.current_tenant_id()=$1 AND current_setting('transaction_isolation')='read committed'
       AND ($2::timestamptz IS NULL OR $2<=statement_timestamp())`,
    [tenantId, latest],
  );
  if (!lock.rows[0]?.admitted) denied();

  const current = await client.query<{ channel_type_id: string }>(
    `SELECT c.channel_type_id
     FROM messaging_connections c
     JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
       AND w.id=$3 AND w.version::text=$4 AND w.state='ACTIVE'
     JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
       AND r.id=c.active_revision_id AND r.id=$5 AND r.state='ACTIVE'
     JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
       AND t.channel_key=$6 AND t.state='ACTIVE'
     JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
       AND a.channel_type_id=t.id AND a.provider_key=$7 AND a.state='ACTIVE'
     WHERE c.tenant_id=$1 AND c.id=$2 AND c.version::text=$8 AND c.state='WORKING'
       AND c.legacy_connection_id IS NULL AND c.provider_connection_id=$9
       AND r.configuration->'accountId'=to_jsonb($9::text)
       AND NOT EXISTS (SELECT 1 FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id
         AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
       AND NOT EXISTS (SELECT 1 FROM privacy_job_targets p WHERE p.tenant_id=c.tenant_id
         AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',t.id::text),
           ('MESSAGING_PROVIDER_ADAPTER',a.id::text),('MESSAGING_CONNECTION',c.id::text),
           ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_WEBHOOK_ROUTE',w.id::text))
         AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
     FOR SHARE OF c,r,w`,
    [
      tenantId,
      connectionId,
      scope.routeId,
      scope.routeVersion,
      scope.revisionId,
      scope.channelType,
      provider,
      scope.connectionVersion,
      accountId,
    ],
  );
  if (current.rows.length !== 1) denied();

  return current.rows[0].channel_type_id;
}

async function insertReceipts(
  client: PoolClient,
  scope: z.infer<typeof MetaSocialWebhookScope>,
  channelId: string,
  facts: ReturnType<typeof evidence>[],
) {
  const { tenantId, connectionId, accountId } = scope;
  // Serialize competing deliveries and reads per peer, then use a fresh
  // READ COMMITTED snapshot for the append-only status check.
  await client.query(
    `SELECT pg_advisory_xact_lock(key) FROM (
       SELECT DISTINCT hashtextextended('meta-receipts:'||$1::text||':'||peer,0) AS key
       FROM unnest($2::text[]) AS peers(peer) ORDER BY key
     ) ordered`,
    [connectionId, facts.map((f) => f.peer)],
  );
  const inserted = await client.query(
    `WITH facts AS (
       SELECT peer,id,status,max(at) AS cutoff
       FROM jsonb_to_recordset($1::jsonb) AS f(peer text,id text,status text,at timestamptz)
       GROUP BY peer,id,status
     ), targets AS (
       -- Message identity is unique only within a conversation. Never pick
       -- a winner among duplicate provider IDs, even if one was redacted.
       SELECT f.peer,f.status,f.cutoff,min(m.id::text)::uuid AS message_id
       FROM facts f
       JOIN messaging_conversations v ON v.tenant_id=$2 AND v.connection_id=$3
       JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
         AND digest(m.external_message_id,'sha256')=digest(f.id,'sha256') AND m.external_message_id=f.id
       WHERE f.id IS NOT NULL
       GROUP BY f.id,f.peer,f.status,f.cutoff HAVING count(*)=1
       UNION ALL
       -- Use the participant and conversation timeline indexes for cumulative
       -- events, without expanding every explicit mid over the whole history.
       SELECT f.peer,f.status,f.cutoff,m.id
       FROM facts f
       JOIN messaging_participant_addresses d ON d.tenant_id=$2 AND d.address_type='EXTERNAL_ID'
         AND d.address_sha256=f.peer
       JOIN messaging_conversations v ON v.tenant_id=d.tenant_id AND v.id=d.conversation_id
         AND v.connection_id=$3
       JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
         AND m.sent_at<=f.cutoff
       WHERE f.id IS NULL
     ), eligible AS (
       SELECT m.id,m.external_message_id,f.status,f.cutoff,
         least(v.retention_expires_at,m.retention_expires_at,s.retention_expires_at,d.retention_expires_at) AS expires
       FROM targets f
       JOIN messaging_messages m ON m.tenant_id=$2 AND m.id=f.message_id
         AND m.direction='OUTBOUND' AND m.sent_at<=f.cutoff AND m.redacted_at IS NULL
         AND m.legacy_normalized_message_id IS NULL AND m.message_type IN ('TEXT','MEDIA','CHOICE')
         AND NOT (m.content ? 'threadExternalId') AND length(m.external_message_id)<=512
       JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
         AND v.connection_id=$3 AND v.channel_type_id=$4 AND v.legacy_whatsapp_group_id IS NULL
       JOIN messaging_participant_addresses d ON d.tenant_id=m.tenant_id AND d.conversation_id=v.id
         AND d.address_type='EXTERNAL_ID' AND d.address_sha256=f.peer AND encode(digest(d.address_value,'sha256'),'hex')=f.peer
         AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',d.address_value))
       JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id AND s.conversation_id=v.id
         AND s.id=m.sender_address_id AND s.address_type='EXTERNAL_ID' AND s.address_value=$5
       WHERE NOT EXISTS (SELECT 1 FROM messaging_receipts prior
           WHERE prior.tenant_id=m.tenant_id AND prior.message_id=m.id AND prior.status IN ('READ','FAILED',f.status))
         AND NOT EXISTS (SELECT 1 FROM privacy_job_targets p WHERE p.tenant_id=m.tenant_id
           AND (p.target_type,p.target_id) IN (('MESSAGING_CONVERSATION',v.id::text),
             ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',s.id::text),
             ('MESSAGING_PARTICIPANT_ADDRESS',d.id::text))
           AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
       FOR SHARE OF v,m,s,d
     ), strongest AS (
       SELECT DISTINCT ON (id) * FROM eligible
       WHERE expires IS NULL OR expires>statement_timestamp()
       ORDER BY id,(status='READ') DESC,cutoff
     )
     INSERT INTO messaging_receipts(tenant_id,message_id,external_message_id,status,received_at,retention_expires_at)
     SELECT $2,e.id,e.external_message_id,e.status,e.cutoff,e.expires FROM strongest e
     ON CONFLICT (tenant_id,message_id,status) DO NOTHING`,
    [JSON.stringify(facts), tenantId, connectionId, channelId, accountId],
  );
  return { inserted: inserted.rowCount };
}
