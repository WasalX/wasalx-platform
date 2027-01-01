import type { PoolClient } from "pg";
import { z } from "zod";
import type {
  MetaSocialBinding,
  MetaSocialConfig,
  MetaSocialPolicy,
  MetaSocialSendScope,
} from "../../../packages/connectors/src/meta-social/index.js";
import {
  account,
  DAY,
  fail,
  hash,
  mid,
  WEEK,
} from "../../../packages/connectors/src/meta-social/protocol.js";
import { ParticipantAddressSchema } from "../../../packages/core/src/messaging-contract.js";

type TenantTransaction = <T>(
  run: (client: PoolClient) => Promise<T>,
) => Promise<T>;

// Projection of the locked canonical outbox route, never a message's metadata.
// Only an admission decision for this exact manual, non-promotional support
// reply may set humanAgentApproved. Missing approval is always a denial.
export const MetaSocialOutboxSchema = z.object({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  connectionVersion: z.string().regex(/^[1-9]\d*$/u),
  revisionId: z.uuid(),
  provider: z.enum(["instagram", "messenger"]),
  providerConnectionId: account,
  messageId: z.uuid(),
  attempt: z.int().positive(),
  lease: z.uuid(),
  sourceRecordId: z.uuid().optional(),
  conversationId: z.string(),
  direction: z.literal("INBOUND"),
  sender: ParticipantAddressSchema,
  recipients: z.array(ParticipantAddressSchema).length(1),
  sourceId: mid,
  sourceTime: z.iso.datetime({ offset: true }),
  messageType: z.enum(["TEXT", "MEDIA", "CHOICE", "STORY_REPLY", "COMMENT"]),
  commentId: account.nullable(),
  replyIntent: z.enum(["PUBLIC_REPLY", "PRIVATE_REPLY", "DM"]).nullish(),
  humanAgentApproved: z.boolean().optional(),
});
export type MetaSocialOutboxContext = z.infer<typeof MetaSocialOutboxSchema>;

// Only the registry validates credentials. Recheck its active grant against
// the independent outbox projection before reserving or sending.
type ActiveGrant = Readonly<
  MetaSocialBinding & {
    state: "ACTIVE";
    revisionId: string;
    connectionVersion: string;
    expiresAt: number | null;
  }
>;

function checkGrant(
  grant: ActiveGrant,
  r: MetaSocialOutboxContext,
  signal: AbortSignal,
  time: number,
) {
  if (signal.aborted) fail("CANCELLED");
  if (
    grant.state !== "ACTIVE" ||
    grant.tenantId !== r.tenantId ||
    grant.connectionId !== r.connectionId ||
    grant.provider !== r.provider ||
    grant.accountId !== r.providerConnectionId ||
    grant.revisionId !== r.revisionId ||
    grant.connectionVersion !== r.connectionVersion ||
    !Number.isSafeInteger(time) ||
    (grant.expiresAt !== null &&
      (!Number.isSafeInteger(grant.expiresAt) ||
        time / 1000 >= grant.expiresAt))
  )
    fail("CREDENTIAL");
}

function authorize(
  r: MetaSocialOutboxContext,
  s: Readonly<MetaSocialSendScope>,
) {
  const {
    tenantId,
    connectionId,
    provider,
    providerConnectionId: accountId,
  } = r;
  const peer = r.sender.value;
  const destination = r.recipients[0];
  const comment = r.messageType === "COMMENT";
  const operation = r.replyIntent ?? (comment ? "PUBLIC_REPLY" : "DM");
  const human = s.humanAgentRequested;
  const binding = { tenantId, connectionId, provider, accountId };
  // Match the signed webhook's conversation domains. A public interaction
  // cannot become a direct conversation by dropping its comment ID.
  const conversation = comment
    ? hash(binding, "comment", r.sourceId)
    : hash(binding, "direct", peer);
  if (
    s.tenantId !== tenantId ||
    s.connectionId !== connectionId ||
    s.accountId !== accountId ||
    s.provider !== provider ||
    s.messageId !== r.messageId ||
    (s.replyToExternalId !== undefined && s.replyToExternalId !== r.sourceId) ||
    s.threadExternalId !== undefined ||
    s.conversationId !== r.conversationId ||
    conversation !== r.conversationId ||
    s.recipientId !== peer ||
    r.sender.type !== "EXTERNAL_ID" ||
    peer === accountId ||
    !account.safeParse(peer).success ||
    destination.type !== "EXTERNAL_ID" ||
    destination.value !== accountId ||
    operation !== s.operation ||
    (comment
      ? operation === "DM" ||
        provider !== "instagram" ||
        r.sourceId !== r.commentId
      : operation !== "DM" || r.commentId !== null) ||
    s.commentId !== (r.commentId ?? undefined) ||
    (r.messageType === "STORY_REPLY" && provider !== "instagram") ||
    (human && (provider !== "messenger" || r.humanAgentApproved !== true)) ||
    !/^[a-f0-9]{64}$/u.test(s.requestHash)
  )
    fail("POLICY");

  const start = Date.parse(r.sourceTime);
  const privateReply = operation === "PRIVATE_REPLY";
  const policy: MetaSocialPolicy = comment
    ? { commentCreatedAtMs: start, privateReplyAvailable: privateReply }
    : { lastInboundAtMs: start, humanAgentApproved: human };
  const seconds =
    operation === "PUBLIC_REPLY"
      ? Infinity
      : privateReply || human
        ? WEEK
        : DAY;
  const fingerprint = hash(
    binding,
    r.revisionId,
    r.connectionVersion,
    r.messageId,
    conversation,
    peer,
    r.messageType,
    r.sourceId,
    ...(r.sourceRecordId ? [r.sourceRecordId] : []),
    start,
    operation,
    human,
    s.requestHash,
  );
  // Account scoped even across connection replacement and revision rotation.
  const privateKey = privateReply
    ? hash(tenantId, provider, accountId, r.commentId)
    : null;
  return { fingerprint, privateKey, policy, start, seconds };
}

/**
 * The canonical worker holds the route and outbox locks across dispatch.
 * Use a separate, tenant-scoped transaction that commits before resolving.
 * Never take another lock on the outbox row from this second connection.
 */
export function createMetaSocialAuthorizeAndSend(
  transaction: TenantTransaction,
  context: Readonly<MetaSocialOutboxContext>,
  now = Date.now,
) {
  const r = MetaSocialOutboxSchema.safeParse(context).data;
  return async (
    grant: ActiveGrant,
    scope: Readonly<MetaSocialSendScope>,
    dispatch: Parameters<MetaSocialConfig["authorizeAndSend"]>[1],
    signal: AbortSignal,
  ) => {
    if (!r) return fail("POLICY");
    checkGrant(grant, r, signal, now());
    const { fingerprint, privateKey, policy, start, seconds } = authorize(
      r,
      scope,
    );
    const { tenantId, messageId } = r;
    const result = await transaction(async (client) => {
      const time = now();
      if (
        !signal.aborted &&
        Number.isSafeInteger(time) &&
        start > 0 &&
        start <= time &&
        time - start < seconds * 1000
      ) {
        const claimed = await client.query(
          `INSERT INTO meta_social_send_reservations
             (tenant_id,delivery_id,attempt_id,request_sha256,private_reply_sha256)
           SELECT d.tenant_id,d.id,a.id,$3,$4 FROM delivery_outbox d
           JOIN delivery_attempts a ON a.tenant_id=d.tenant_id AND a.delivery_id=d.id
             AND a.attempt_number=d.attempts AND a.state='SENDING' AND a.finished_at IS NULL
           JOIN messaging_connections c ON c.tenant_id=d.tenant_id AND c.id=d.messaging_connection_id
             AND c.state='WORKING' AND c.id=$5 AND c.version=$6 AND c.active_revision_id=$7
             AND c.provider_connection_id=$8
           JOIN messaging_connection_revisions v ON v.tenant_id=c.tenant_id AND v.connection_id=c.id
             AND v.id=c.active_revision_id AND v.state='ACTIVE'
           WHERE d.tenant_id=$1 AND d.id=$2 AND d.connection_id IS NULL
             AND d.attempts=$12 AND d.lease_id=$13
             AND d.messaging_conversation_id=$9 AND d.channel_type=$10
             AND (($14::uuid IS NULL AND d.messaging_message_id=$11) OR EXISTS (
               SELECT 1 FROM messaging_messages m
               WHERE m.tenant_id=d.tenant_id AND m.conversation_id=d.messaging_conversation_record_id
                 AND digest(m.external_message_id,'sha256')=digest($11::text,'sha256')
                 AND m.external_message_id=$11 AND ($14 IS NULL OR m.id=$14)
                 AND d.messaging_message_id IN (m.id::text,$11) AND m.redacted_at IS NULL))
             AND d.state='SENDING' AND d.content_redacted_at IS NULL AND d.external_message_id IS NULL
             AND d.lease_expires_at>clock_timestamp()
           ON CONFLICT DO NOTHING`,
          [
            tenantId,
            messageId,
            fingerprint,
            privateKey,
            r.connectionId,
            r.connectionVersion,
            r.revisionId,
            r.providerConnectionId,
            r.conversationId,
            r.provider.toUpperCase(),
            r.sourceId,
            r.attempt,
            r.lease,
            r.sourceRecordId ?? null,
          ],
        );
        if (claimed.rowCount === 1) return { claimed: true } as const;
      }
      // A separate statement sees a competing winner after ON CONFLICT waits.
      const saved = await client.query<{ graph_id: string | null }>(
        `SELECT graph_id FROM meta_social_send_reservations
           WHERE tenant_id=$1 AND delivery_id=$2 AND request_sha256=$3
             AND EXISTS (SELECT FROM delivery_outbox d
               WHERE d.tenant_id=$1 AND d.id=$2 AND d.attempts=$4 AND d.lease_id=$5)`,
        [tenantId, messageId, fingerprint, r.attempt, r.lease],
      );
      return { claimed: false, saved: saved.rows[0] } as const;
    });
    checkGrant(grant, r, signal, now());
    if (!result.claimed) {
      if (!result.saved) return fail("POLICY");
      if (result.saved.graph_id === null) return fail("UNKNOWN_OUTCOME", false);
      return mid.parse(result.saved.graph_id);
    }
    // A crash anywhere after reservation leaves a non-replayable attempt.
    const graphId = mid.parse(await dispatch(policy));
    const saved = await transaction((client) =>
      client.query(
        `UPDATE meta_social_send_reservations SET graph_id=$4
       WHERE tenant_id=$1 AND delivery_id=$2 AND request_sha256=$3 AND graph_id IS NULL`,
        [tenantId, messageId, fingerprint, graphId],
      ),
    );
    if (saved.rowCount !== 1) return fail("UNKNOWN_OUTCOME", false);
    return graphId;
  };
}
