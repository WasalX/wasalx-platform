import { createHash } from "node:crypto";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { z } from "zod";
import {
  type createTikTokRuntime,
  type ReplyEvent,
  verifiedReplyEvent,
} from "../../../packages/connectors/src/tiktok/runtime.js";
import { tiktokReplySeconds } from "../../../packages/core/src/messaging-providers.js";
import type { CanonicalMessage } from "../../../packages/core/src/messaging-contract.js";

type Admission = {
  inserted: boolean;
  messageId: string;
  conversationId: string;
};
type Admit<T extends Admission> = (
  client: PoolClient,
  message: CanonicalMessage,
) => Promise<T>;
type Runtime = Extract<
  ReturnType<typeof createTikTokRuntime>,
  { status: "TIKTOK_READY" }
>;
type Account = Omit<ReplyEvent["binding"], "provider">;
// The canonical dispatch callback supplies only a transaction-scoped client.
export type Dispatch = {
  getTransactionStatus: PoolClient["getTransactionStatus"];
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
};
const digest = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest();

export function installation({ appId, businessId }: Account) {
  return digest(["tiktok", appId, businessId]).toString("hex");
}

export function eventDigest(id: string, e: ReplyEvent) {
  const b = e.binding;
  return digest([
    "tiktok/inbound/1",
    id,
    b.tenantId,
    b.connectionId,
    b.revisionId,
    b.version,
    b.routeId,
    b.routeVersion,
    b.provider,
    b.appId,
    b.businessId,
    e.event,
    e.source,
    e.sourceId,
    e.sentAtMs,
    e.peerId,
    e.conversationId,
    e.textSha256,
    e.verifiedAtMs,
    e.expiresAtMs,
  ]);
}

function denied(): never {
  throw new Error("TikTok inbound evidence unavailable");
}

// A callback returning inserted=false must never backfill, refresh or replace
// an earlier receipt. Propagate every error to roll back the whole admission.
export async function admitTikTokWebhook<T extends Admission>(
  client: PoolClient,
  account: Account,
  runtime: Runtime,
  raw: Uint8Array,
  headers: Headers,
  admit: Admit<T>,
) {
  const delivery = runtime.verifyInbound(raw, headers);
  if (
    !delivery ||
    delivery.message.recipients[0]?.value !== account.businessId ||
    client.getTransactionStatus() !== "T"
  )
    denied();
  const { message, replyEvent: e } = delivery;
  if (e) {
    const b = e.binding;
    if (
      !verifiedReplyEvent.safeParse(e).success ||
      b.tenantId !== account.tenantId ||
      b.connectionId !== account.connectionId ||
      b.revisionId !== account.revisionId ||
      b.version !== account.version ||
      b.appId !== account.appId ||
      b.businessId !== account.businessId ||
      b.routeId !== account.routeId ||
      b.routeVersion !== account.routeVersion
    )
      denied();
  }
  // The caller binds admitVerifiedWebhookMessage to its resolved context and automation hook.
  const result = await admit(client, message);
  if (result.inserted && !e) {
    const inbox = await client.query(
      `
      SELECT 1 FROM tiktok_inbound_events e
      JOIN messaging_messages m ON m.tenant_id=e.tenant_id AND m.id=e.id
      JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
      JOIN messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id
      JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
        AND w.revision_id=c.active_revision_id AND w.connection_version=c.version
      WHERE e.tenant_id=$1 AND e.id=$2 AND c.id=$3 AND c.version=$4 AND c.active_revision_id=$5
        AND c.provider_connection_id=$6 AND w.id=$7 AND w.version::text=$8 AND w.state='ACTIVE'
        AND w.channel_key='TIKTOK' AND w.provider_key='tiktok' AND app.lock_tiktok_installation(c.id,c.version,$9)
        AND e.inserted_in=pg_current_xact_id() FOR SHARE OF c,w`,
      [
        account.tenantId,
        result.messageId,
        account.connectionId,
        account.version,
        account.revisionId,
        account.businessId,
        account.routeId,
        account.routeVersion,
        installation(account),
      ],
    );
    if (inbox.rowCount !== 1) denied();
  }
  if (result.inserted && e) {
    const row = await lockSource(
      client,
      e.binding,
      result.messageId,
      e.sourceId,
      e.sentAtMs,
      e.peerId,
      e.conversationId,
    );
    if (
      !row ||
      row.text_hash !== e.textSha256 ||
      row.proof ||
      !verifiedReplyEvent.safeParse(e).success
    )
      denied();
    const sealed = await client.query<{ ok: boolean }>(
      "SELECT app.seal_tiktok_event($1,$2,$3,$4,$5) AS ok",
      [
        result.messageId,
        eventDigest(result.messageId, e),
        e.source,
        new Date(e.verifiedAtMs),
        new Date(e.expiresAtMs),
      ],
    );
    if (!sealed.rows[0]?.ok || !verifiedReplyEvent.safeParse(e).success)
      denied();
  }
  return result;
}

type Source = {
  tenantId: string;
  connectionId: string;
  revisionId: string;
  connectionVersion: string;
  provider: string;
  channelType: string;
  providerConnectionId: string | null;
  sourceRecordId: string;
  sourceId: string;
  sourceTime: string;
  conversationId: string;
  direction: string;
  messageType: string;
  sender: { type: string; value: string };
  recipients: readonly { type: string; value: string }[];
  threadExternalId: string | null;
  commentId: string | null;
};
type Receipt = {
  transaction_id: string;
  proof: Buffer | null;
  origin: ReplyEvent["source"] | null;
  verified_at: Date | null;
  expires_at: Date | null;
  text_hash: string;
};

// Same checks at admission, hydration and on each side of the send claim.
export const sourcePrivacy = `AND (m.retention_expires_at IS NULL OR m.retention_expires_at>clock_timestamp())
      AND (v.retention_expires_at IS NULL OR v.retention_expires_at>clock_timestamp())
      AND (s.retention_expires_at IS NULL OR s.retention_expires_at>clock_timestamp())
      AND (dest.retention_expires_at IS NULL OR dest.retention_expires_at>clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id
        AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
      AND NOT EXISTS (SELECT 1 FROM privacy_job_targets p WHERE p.tenant_id=c.tenant_id
        AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') AND (p.target_type,p.target_id) IN
        (('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text),
         ('MESSAGING_CONNECTION',c.id::text),('MESSAGING_CONNECTION_REVISION',r.id::text),
         ('MESSAGING_WEBHOOK_ROUTE',w.id::text),('MESSAGING_CONVERSATION',v.id::text),('MESSAGING_MESSAGE',m.id::text),
         ('MESSAGING_PARTICIPANT_ADDRESS',s.id::text),('MESSAGING_PARTICIPANT_ADDRESS',dest.id::text)))`;

async function lockSource(
  client: Dispatch,
  a: Account,
  id: string,
  external: string,
  at: number,
  peer: string,
  conversation: string,
) {
  if (
    client.getTransactionStatus() !== "T" ||
    !Number.isSafeInteger(at) ||
    peer === a.businessId
  )
    return null;
  const result = await client.query<Receipt>(
    `
    SELECT pg_current_xact_id()::text AS transaction_id,e.proof,e.origin,e.verified_at,e.expires_at,
      encode(sha256(convert_to(m.text_content,'UTF8')),'hex') AS text_hash
    FROM tiktok_inbound_events e
    JOIN messaging_messages m ON m.tenant_id=e.tenant_id AND m.id=e.id
    JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
    JOIN messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id AND c.channel_type_id=v.channel_type_id
    JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
    JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id AND w.revision_id=r.id
      AND w.connection_version=c.version AND w.channel_key='TIKTOK' AND w.provider_key='tiktok'
    JOIN messaging_participant_addresses s ON s.tenant_id=v.tenant_id AND s.conversation_id=v.id AND s.id=m.sender_address_id
    JOIN messaging_participant_addresses dest ON dest.tenant_id=v.tenant_id AND dest.conversation_id=v.id
      AND dest.address_type='EXTERNAL_ID' AND dest.address_value=c.provider_connection_id
      AND dest.address_sha256=encode(sha256(convert_to(dest.address_value,'UTF8')),'hex')
    WHERE e.tenant_id=app.current_tenant_id() AND e.tenant_id=$1 AND e.id=$2
      AND current_setting('transaction_isolation')='read committed'
      AND app.lock_current_active_tenant_for_event_admission()
      AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||e.tenant_id::text,0))
      AND c.id=$3 AND c.version=$4 AND c.provider_connection_id=$5 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
      AND r.id=$6 AND r.state='ACTIVE' AND w.id=$7 AND w.version::text=$8 AND w.state='ACTIVE'
      AND app.lock_tiktok_catalog(c.channel_type_id,c.provider_adapter_id,r.capability_snapshot)
      AND app.lock_tiktok_installation(c.id,c.version,$9)
      AND v.external_conversation_id=$10 AND v.state='OPEN'
      AND s.address_type='EXTERNAL_ID' AND s.address_value=$11
      AND s.address_sha256=encode(sha256(convert_to(s.address_value,'UTF8')),'hex')
      AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',c.provider_connection_id))
      AND m.external_message_id=$12 AND m.direction='INBOUND' AND m.redacted_at IS NULL
      AND m.legacy_normalized_message_id IS NULL AND m.message_type='TEXT' AND m.content='{}'::jsonb AND m.text_content IS NOT NULL
      AND m.sent_at=$13 AND m.sent_at<=clock_timestamp() AND m.sent_at>clock_timestamp()-make_interval(secs=>$14)
      AND (e.proof IS NULL OR (e.verified_at>=m.sent_at AND e.verified_at<=clock_timestamp() AND e.expires_at>clock_timestamp()))
      ${sourcePrivacy}
    FOR SHARE OF m,v,c,r,w,s,dest`,
    [
      a.tenantId,
      id,
      a.connectionId,
      a.version,
      a.businessId,
      a.revisionId,
      a.routeId,
      a.routeVersion,
      installation(a),
      conversation,
      peer,
      external,
      new Date(at),
      tiktokReplySeconds,
    ],
  );
  return result.rowCount === 1 ? result.rows[0] : null;
}

// A pooled client object may be reused by a different transaction.
const loaded = new WeakMap<
  ReplyEvent,
  { client: Dispatch; transactionId: string }
>();
export function eventTransaction(event: ReplyEvent) {
  return loaded.get(event)?.transactionId ?? null;
}
export const replyEvidence = z.custom<ReplyEvent>(
  (value) =>
    loaded.get(value as ReplyEvent)?.client.getTransactionStatus() === "T" ||
    verifiedReplyEvent.safeParse(value).success,
);

export function validForDispatch(client: Dispatch, e: ReplyEvent) {
  return (
    (loaded.get(e)?.client === client &&
      client.getTransactionStatus() === "T") ||
    verifiedReplyEvent.safeParse(e).success
  );
}

/** Call from the canonical registry factory with its locked source projection
 * and the account resolved independently for this job. */
export async function loadTikTokReplyEvent(
  client: Dispatch,
  account: Account,
  route: Source,
) {
  const binding = Object.freeze({ ...account, provider: "tiktok" as const });
  const {
    sourceRecordId: id,
    sourceId,
    sourceTime,
    conversationId,
    sender,
    recipients,
  } = route;
  if (
    !z.uuid().safeParse(id).success ||
    !z.iso.datetime({ offset: true }).safeParse(sourceTime).success ||
    /\.\d{3}\d*[1-9]\d*(?:Z|[+-])/u.test(sourceTime) ||
    route.tenantId !== binding.tenantId ||
    route.connectionId !== binding.connectionId ||
    route.revisionId !== binding.revisionId ||
    route.connectionVersion !== String(binding.version) ||
    route.provider !== "tiktok" ||
    route.providerConnectionId !== binding.businessId ||
    route.channelType !== "TIKTOK" ||
    route.direction !== "INBOUND" ||
    route.messageType !== "TEXT" ||
    route.commentId !== null ||
    route.threadExternalId !== null ||
    sender.type !== "EXTERNAL_ID" ||
    recipients.length !== 1 ||
    recipients[0].type !== "EXTERNAL_ID" ||
    recipients[0].value !== binding.businessId
  )
    return null;
  const sentAtMs = Date.parse(sourceTime),
    peerId = sender.value;
  const row = await lockSource(
    client,
    binding,
    id,
    sourceId,
    sentAtMs,
    peerId,
    conversationId,
  );
  if (!row?.proof || !row.origin || !row.verified_at || !row.expires_at)
    return null;
  const event: ReplyEvent = Object.freeze({
    binding,
    source: row.origin,
    event: "im_receive_msg",
    peerId,
    conversationId,
    sourceId,
    sentAtMs,
    verifiedAtMs: row.verified_at.getTime(),
    expiresAtMs: row.expires_at.getTime(),
    textSha256: row.text_hash,
  });
  if (!eventDigest(id, event).equals(row.proof)) return null;
  loaded.set(event, { client, transactionId: row.transaction_id });
  return event;
}
