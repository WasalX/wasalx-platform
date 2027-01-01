import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { tiktokReplySeconds as windowSeconds } from "../../../packages/core/src/messaging-providers.js";
import {
  type Dispatch,
  type Source,
  loadTikTokReplyEvent,
  eventDigest,
  eventTransaction,
  sourcePrivacy,
  installation,
  replyEvidence,
  validForDispatch,
} from "./tiktok-inbound.js";
import {
  binding,
  reservation,
  target,
  type ReplyRequest,
} from "../../../packages/connectors/src/tiktok/reply.js";
import {
  identifier,
  instant,
  localId,
} from "../../../packages/connectors/src/tiktok/webhook.js";

const account = binding
  .extend({
    tenantId: z.uuid(),
    connectionId: z.uuid(),
    revisionId: z.uuid(),
    version: z.int().positive(),
    routeId: z.uuid(),
    routeVersion: binding.shape.routeVersion.unwrap(),
  })
  .strict();
const grant = reservation.extend(account.shape);
const requestAccount = account.strip();
const proof = z.strictObject({
  binding: account.extend({ provider: z.literal("tiktok") }),
  verifiedAtMs: instant,
  expiresAtMs: instant,
});
const jobSchema = z.strictObject({
  account,
  messageId: z.uuid(),
  leaseId: z.uuid(),
  attempt: z.int().positive(),
  route: proof.extend({
    level: z.literal("APP"),
    eventType: z.literal("DIRECT_MESSAGE"),
    owned: z.literal(true),
    active: z.literal(true),
  }),
  replyEvent: replyEvidence,
  // Independent server assessment of conversation initiation and current policy.
  inbound: proof.extend({
    conversationId: localId,
    peerId: identifier,
    sourceId: localId,
    sourceRecordId: z.uuid(),
    sentAtMs: instant,
    userInitiated: z.literal(true),
    peerRegionAllowed: z.literal(true),
  }),
});
export type TikTokReplyJob = z.infer<typeof jobSchema>;
const text = target
  .extend({
    ...account.shape,
    messageId: z.uuid(),
    kind: z.literal("TEXT"),
    assetId: z.undefined().optional(),
  })
  .strict();
type Transaction = <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>;

// The dispatcher keeps its original route, privacy and outbox locks through
// transport. Do not lock the attempt here: the independent claim must commit.
async function current(
  client: Dispatch,
  job: TikTokReplyJob,
  subject: Buffer,
  claimed: boolean,
) {
  const { account: a, inbound: m, route, replyEvent } = job;
  if (
    client.getTransactionStatus() !== "T" ||
    !validForDispatch(client, replyEvent)
  )
    return false;
  const result = await client.query(
    `
    -- Evaluate the deadline after row-lock waits.
    WITH locked AS MATERIALIZED (
    SELECT d.lease_expires_at FROM delivery_outbox d
    JOIN delivery_attempts u ON u.tenant_id=d.tenant_id AND u.delivery_id=d.id AND u.attempt_number=d.attempts
    JOIN messaging_connections c ON c.tenant_id=d.tenant_id AND c.id=d.messaging_connection_id
    JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
      AND w.id=$19 AND w.version::text=$20 AND w.state='ACTIVE' AND w.provider_path='tiktok'
    JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
    JOIN messaging_conversations v ON v.tenant_id=c.tenant_id AND v.connection_id=c.id AND v.channel_type_id=c.channel_type_id
      AND v.id=d.messaging_conversation_record_id AND v.external_conversation_id=d.messaging_conversation_id
    JOIN messaging_ticket_handoffs h ON h.tenant_id=v.tenant_id AND h.messaging_connection_id=c.id
      AND h.messaging_conversation_id=v.id AND h.channel_type_id=c.channel_type_id
      AND h.zammad_ticket_id=d.zammad_ticket_id AND h.state IN ('OPEN','RESOLVED')
    JOIN zammad_instances z ON z.tenant_id=h.tenant_id AND z.id=h.zammad_instance_id AND z.state='WORKING'
    JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id AND d.messaging_message_id IN (m.id::text,m.external_message_id) AND m.legacy_normalized_message_id IS NULL
    JOIN messaging_participant_addresses dest ON dest.tenant_id=v.tenant_id AND dest.conversation_id=v.id
      AND dest.address_type='EXTERNAL_ID' AND dest.address_value=c.provider_connection_id
      AND dest.address_sha256=encode(sha256(convert_to(c.provider_connection_id,'UTF8')),'hex')
    JOIN messaging_participant_addresses s ON s.tenant_id=v.tenant_id AND s.conversation_id=v.id AND s.id=m.sender_address_id
    WHERE d.tenant_id=app.current_tenant_id() AND d.tenant_id=$1 AND d.id=$2 AND d.lease_id=$3 AND d.attempts=$4
      AND current_setting('transaction_isolation')='read committed'
      AND app.lock_current_active_tenant_for_event_admission()
      AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||d.tenant_id::text,0))
      AND d.state='SENDING' AND isfinite(d.lease_expires_at) AND d.lease_expires_at>clock_timestamp() AND d.content_redacted_at IS NULL
      AND d.external_message_id IS NULL AND d.external_message_id_sha256 IS NULL AND d.blocked_by_delivery_id IS NULL
      AND NOT app.delivery_has_active_privacy_target(d.id)
      AND d.channel_type='TIKTOK' AND d.connection_id IS NULL AND d.batch_id IS NULL
      AND d.reply_to_message_id IS NULL AND d.bot_content IS NULL AND d.content_type IN ('text/plain','text/html')
      AND d.message_body ~ '[^[:space:]]'
      AND NOT EXISTS (SELECT 1 FROM delivery_media WHERE tenant_id=d.tenant_id AND delivery_id=d.id)
      AND u.state='SENDING' AND u.finished_at IS NULL AND u.external_message_id IS NULL
      AND CASE WHEN $5 THEN u.tiktok_reply_deadline=d.lease_expires_at AND u.tiktok_reply_subject=$6
               ELSE u.tiktok_reply_deadline IS NULL END
      AND d.attempts-1=(SELECT count(*) FROM delivery_attempts history WHERE history.tenant_id=d.tenant_id
        AND history.delivery_id=d.id AND history.attempt_number BETWEEN 1 AND d.attempts-1)
      AND NOT EXISTS (SELECT 1 FROM delivery_attempts prior WHERE prior.tenant_id=d.tenant_id
        AND prior.delivery_id=d.id AND prior.attempt_number<>d.attempts AND
        (prior.tiktok_reply_deadline IS NOT NULL OR prior.state<>'FAILED_RETRYABLE'
          OR prior.finished_at IS NULL OR prior.external_message_id IS NOT NULL))
      AND c.id=$7 AND c.version=$8 AND c.provider_connection_id=$9 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
      AND w.revision_id=r.id AND w.connection_version=c.version AND w.channel_key='TIKTOK' AND w.provider_key='tiktok'
      AND app.lock_tiktok_installation(c.id,c.version,$23)
      AND EXISTS (SELECT 1 FROM tiktok_inbound_events e WHERE e.tenant_id=m.tenant_id AND e.id=m.id
        AND ($24::text IS NULL OR pg_current_xact_id()::text=$24) AND e.proof=$22 AND e.verified_at<=clock_timestamp() AND e.expires_at>clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM messaging_messages other WHERE other.tenant_id=m.tenant_id
        AND other.conversation_id=m.conversation_id AND other.id<>m.id
        AND (other.id=CASE WHEN d.messaging_message_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN d.messaging_message_id::uuid END OR (digest(other.external_message_id,'sha256')=digest(d.messaging_message_id,'sha256')
          AND other.external_message_id=d.messaging_message_id)))
      AND r.id=$10 AND r.state='ACTIVE' AND r.capability_snapshot=d.messaging_capability_snapshot
      AND app.lock_tiktok_catalog(c.channel_type_id,c.provider_adapter_id,r.capability_snapshot)
      AND v.external_conversation_id=$11 AND v.state='OPEN'
      AND s.address_type='EXTERNAL_ID' AND s.address_value=$12
      AND s.address_sha256=encode(sha256(convert_to(s.address_value,'UTF8')),'hex')
      AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',c.provider_connection_id))
      AND m.id=$13 AND m.external_message_id=$14 AND m.direction='INBOUND' AND m.redacted_at IS NULL
      AND m.message_type='TEXT' AND m.content='{}'::jsonb
      AND encode(sha256(convert_to(m.text_content,'UTF8')),'hex')=$21
      AND m.sent_at=$15 AND m.sent_at<=d.created_at AND m.sent_at<=clock_timestamp() AND m.sent_at>clock_timestamp()-make_interval(secs=>$16)
      ${sourcePrivacy}
    FOR UPDATE OF d FOR SHARE OF c,r,v,h,m,s,dest,w)
    SELECT 1 FROM locked WHERE clock_timestamp()>=$17::timestamptz
      AND clock_timestamp()<least($18::timestamptz,lease_expires_at)`,
    [
      a.tenantId,
      job.messageId,
      job.leaseId,
      job.attempt,
      claimed,
      subject,
      a.connectionId,
      a.version,
      a.businessId,
      a.revisionId,
      m.conversationId,
      m.peerId,
      m.sourceRecordId,
      m.sourceId,
      new Date(m.sentAtMs),
      windowSeconds,
      new Date(
        Math.max(route.verifiedAtMs, m.verifiedAtMs, replyEvent.verifiedAtMs),
      ),
      new Date(
        Math.min(route.expiresAtMs, m.expiresAtMs, replyEvent.expiresAtMs),
      ),
      a.routeId,
      a.routeVersion,
      replyEvent.textSha256,
      eventDigest(m.sourceRecordId, replyEvent),
      installation(a),
      eventTransaction(replyEvent),
    ],
  );
  return result.rowCount === 1 && validForDispatch(client, replyEvent);
}

async function claim(
  client: PoolClient,
  job: TikTokReplyJob,
  subject: Buffer,
  signal: AbortSignal,
) {
  if (client.getTransactionStatus() !== "T" || signal.aborted) return null;
  const { tenantId } = job.account;
  const lock = await client.query(
    `
    SELECT pg_advisory_xact_lock($2) WHERE app.current_tenant_id()=$1
      AND current_setting('transaction_isolation')='read committed'`,
    [tenantId, subject.readBigInt64BE()],
  );
  if (lock.rowCount !== 1 || signal.aborted) return null;

  // A separate statement sees the previous holder's commit. Charge through
  // the latest possible send (lease expiry), including pending/unknown sends.
  const result = await client.query<{ slot: number }>(
    `
    WITH usage AS (
      SELECT count(*)::int + 1 AS slot FROM (
        SELECT 1 FROM delivery_attempts WHERE tenant_id=$1
          AND (tiktok_reply_subject=$2 OR tiktok_reply_subject IS NULL)
          AND tiktok_reply_deadline>statement_timestamp()-make_interval(secs=>$3)
        LIMIT $7::integer
      ) recent
    )
    UPDATE delivery_attempts u SET tiktok_reply_subject=$2,tiktok_reply_deadline=d.lease_expires_at
    FROM delivery_outbox d,usage WHERE d.tenant_id=$1 AND d.id=$4 AND d.lease_id=$5 AND d.attempts=$6
      AND d.state='SENDING' AND isfinite(d.lease_expires_at) AND d.lease_expires_at>clock_timestamp() AND d.content_redacted_at IS NULL
      AND u.tenant_id=d.tenant_id AND u.delivery_id=d.id AND u.attempt_number=d.attempts
      AND u.state='SENDING' AND u.finished_at IS NULL AND u.external_message_id IS NULL
      AND u.tiktok_reply_deadline IS NULL AND usage.slot<=$7 RETURNING usage.slot`,
    [
      tenantId,
      subject,
      windowSeconds,
      job.messageId,
      job.leaseId,
      job.attempt,
      reservation.shape.slot.maxValue,
    ],
  );
  return result.rows[0]?.slot ?? null;
}

// The registry factory has no access to the dispatch transaction. Bind the
// independently verified policy now and hydrate only during the scoped send.
const policy = jobSchema.omit({ replyEvent: true });
export function createTikTokDispatchReservation(
  dispatch: Dispatch,
  transaction: Transaction,
  input: z.infer<typeof policy>,
  source: Source,
) {
  const job = policy.safeParse(input).data;
  return async (request: Readonly<ReplyRequest>, signal: AbortSignal) => {
    if (
      !job ||
      signal.aborted ||
      source.messageId !== job.messageId ||
      source.sourceRecordId !== job.inbound.sourceRecordId
    )
      return null;
    const replyEvent = await loadTikTokReplyEvent(
      dispatch,
      job.account,
      source,
    );
    if (!replyEvent || signal.aborted) return null;
    return createTikTokReplyReservation(dispatch, transaction, {
      ...job,
      replyEvent,
    })(request, signal);
  };
}

/** Server only. Pass the dispatch transaction after canonical route validation,
 * a separately committing tenant transaction and independently verified proofs.
 * Never derive either proof from the adapter request or editable settings. */
export function createTikTokReplyReservation(
  dispatch: Dispatch,
  transaction: Transaction,
  input: TikTokReplyJob,
) {
  const job = jobSchema.safeParse(input).data;
  return async (request: Readonly<ReplyRequest>, signal: AbortSignal) => {
    const req = text.safeParse(request).data;
    if (!job || !req || signal.aborted) return null;
    const { account, inbound, route, replyEvent } = job;
    const expected = { ...account, provider: "tiktok" };
    if (
      !isDeepStrictEqual(route.binding, expected) ||
      !isDeepStrictEqual(inbound.binding, expected) ||
      !isDeepStrictEqual(replyEvent.binding, expected) ||
      replyEvent.sourceId !== inbound.sourceId ||
      replyEvent.sentAtMs !== inbound.sentAtMs ||
      replyEvent.peerId !== inbound.peerId ||
      replyEvent.conversationId !== inbound.conversationId ||
      !isDeepStrictEqual(requestAccount.parse(req), account) ||
      req.messageId !== job.messageId ||
      req.peerId !== inbound.peerId ||
      req.peerId === account.businessId ||
      req.conversationId !== inbound.conversationId ||
      inbound.sentAtMs > inbound.verifiedAtMs
    )
      return null;

    const subject = createHash("sha256")
      .update(
        JSON.stringify([
          "tiktok",
          account.tenantId.toLowerCase(),
          account.businessId,
          req.peerId,
        ]),
      )
      .digest();
    if (!(await current(dispatch, job, subject, false)) || signal.aborted)
      return null;
    const slot = await transaction((client) =>
      client === dispatch
        ? Promise.resolve(null)
        : claim(client, job, subject, signal),
    );
    if (
      !slot ||
      signal.aborted ||
      !(await current(dispatch, job, subject, true)) ||
      signal.aborted
    )
      return null;
    return grant.parse({
      ...req,
      slot,
      userInitiated: true,
      peerRegionAllowed: true,
      lastInboundAtMs: inbound.sentAtMs,
    });
  };
}
