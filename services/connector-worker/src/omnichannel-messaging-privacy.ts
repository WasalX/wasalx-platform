import type { PoolClient } from "pg";
import { exportRows, type ExportRows } from "./privacy-export-parts.js";
import {
  PrivacyLegalHoldError,
  PrivacyRepositoryError,
  RETAINED_TICKET_MESSAGES,
  type PrivacyJob,
} from "./privacy-repository.js";

const TABLES = {
  MESSAGING_CHANNEL_TYPE: "messaging_channel_types",
  MESSAGING_PROVIDER_ADAPTER: "messaging_provider_adapters",
  MESSAGING_CONNECTION: "messaging_connections",
  MESSAGING_CONNECTION_REVISION: "messaging_connection_revisions",
  MESSAGING_WEBHOOK_ROUTE: "messaging_webhook_routes",
  MESSAGING_CONVERSATION: "messaging_conversations",
  MESSAGING_PARTICIPANT_ADDRESS: "messaging_participant_addresses",
  MESSAGING_MESSAGE: "messaging_messages",
  MESSAGING_RECEIPT: "messaging_receipts",
} as const;
export type MessagingTarget = keyof typeof TABLES;
export const OMNICHANNEL_MESSAGING_TARGET_TYPES = Object.keys(TABLES);

const emptyList = (): Record<string, unknown>[] => [];
export const emptyOmnichannelMessagingExport = () => ({
  conversations: emptyList(),
  participantAddresses: emptyList(),
  messages: emptyList(),
  receipts: emptyList(),
  channelTypes: emptyList(),
  providerAdapters: emptyList(),
  connections: emptyList(),
  connectionRevisions: emptyList(),
  webhookRoutes: emptyList(),
});
type ExportKey = keyof ReturnType<typeof emptyOmnichannelMessagingExport>;
const emptySummary = () => ({
  messagingChannelTypes: 0,
  messagingProviderAdapters: 0,
  messagingConnections: 0,
  messagingConnectionRevisions: 0,
  messagingWebhookRoutes: 0,
  messagingConversations: 0,
  messagingParticipantAddresses: 0,
  messagingMessages: 0,
  messagingMessagesRedacted: 0,
  messagingReceipts: 0,
});
type ExpSpec = [ExportKey, string, string, string];

const SENSITIVE_KEY =
  /(?:^|[_-])(secret|token|password|passwd|passphrase|authorization|auth[_-]?headers?|api[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|credential|credentials|cookie|bearer)(?:$|[_-]|s$)|secret[_-]?reference|route[_-]?token[_-]?hash|x[_-]?api[_-]?key/iu;
const SENSITIVE_STR = /^(?:secret:\/\/|(?:Bearer|Basic)\s+\S+)/iu;
const isSensitiveKey = (key: string) =>
  SENSITIVE_KEY.test(
    key.replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, "_"),
  );

/** Removes secret/token/auth-header keys and redacts credential values in JSONB exports. */
export function sanitizeExportJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return "[redacted]";
  if (typeof value === "string")
    return SENSITIVE_STR.test(value.trim()) ? "[redacted]" : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => sanitizeExportJsonValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    if (!isSensitiveKey(k)) out[k] = sanitizeExportJsonValue(v, depth + 1);
  return out;
}

const participantMsgSql = (p: string) =>
  `((message.sender_address_id IS NOT NULL AND EXISTS (SELECT 1 FROM messaging_participant_addresses sa WHERE sa.tenant_id=message.tenant_id AND sa.id=message.sender_address_id AND sa.address_value=${p})) OR EXISTS (SELECT 1 FROM jsonb_array_elements(message.recipient_addresses) AS r(e) WHERE r.e=to_jsonb(${p}::text) OR (jsonb_typeof(r.e)='object' AND (r.e->>'address'=${p} OR r.e->>'value'=${p} OR r.e->>'address_value'=${p}))) OR (message.legacy_normalized_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM normalized_messages nm WHERE nm.tenant_id=message.tenant_id AND nm.id=message.legacy_normalized_message_id AND (nm.external_participant_id=${p} OR (nm.provider_metadata->'direct'='true'::jsonb AND app.meta_direct_participant_matches(nm.connection_id,nm.external_participant_id,${p}))))))`;
const legacyTicketMsgSql = (expr: string) =>
  `(message.legacy_normalized_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM normalized_messages nm JOIN message_links l ON l.tenant_id=nm.tenant_id AND l.connection_id=nm.connection_id AND l.external_message_id=nm.external_message_id WHERE nm.tenant_id=message.tenant_id AND nm.id=message.legacy_normalized_message_id AND l.zammad_ticket_id=ANY(${expr})))`;
const legacyRefMsgSql = (p: string) =>
  `(message.legacy_normalized_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM normalized_messages nm JOIN message_links l ON l.tenant_id=nm.tenant_id AND l.connection_id=nm.connection_id AND l.external_message_id=nm.external_message_id JOIN case_correlations cc ON cc.tenant_id=l.tenant_id AND cc.zammad_ticket_id=l.zammad_ticket_id WHERE nm.tenant_id=message.tenant_id AND nm.id=message.legacy_normalized_message_id AND cc.normalized_reference=${p}))`;
const legacyUserMsgSql = (p: string) =>
  `(message.legacy_normalized_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM normalized_messages nm WHERE nm.tenant_id=message.tenant_id AND nm.id=message.legacy_normalized_message_id AND nm.provider_metadata->>'zammad_customer_id'=${p}))`;
const targetedNormalized = (alias: string) =>
  `(${alias}.legacy_normalized_message_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM privacy_job_targets t WHERE t.tenant_id=${alias}.tenant_id
      AND t.job_id=$2 AND t.target_type='NORMALIZED_MESSAGE'
      AND t.target_id=${alias}.legacy_normalized_message_id::text
      AND t.state IN ('PENDING','EXTERNAL_COMPLETE')))`;
const TARGETED_NORM = targetedNormalized("message");

const tenantRows = Object.entries(TABLES).map(
  ([kind, table]) => `SELECT '${kind}',id FROM ${table} WHERE tenant_id=$1`,
);
const TENANT_CANDIDATES_SQL = `WITH all_candidates(kind,id) AS (${tenantRows.join(" UNION ALL ")})`;

// A mapped DM is addressed by its remote peer. A matching external ID alone
// is insufficient: group threads and other channels share that namespace.
// After retention detaches the normalized row, the immutable sender/recipient
// pair on the redacted message still identifies the two endpoints.
const mappedDm = (
  matchPeer: boolean,
) => `conversation.legacy_whatsapp_group_id IS NULL AND EXISTS (
  SELECT 1 FROM messaging_connections line
  JOIN messaging_channel_types channel ON channel.tenant_id=line.tenant_id
    AND channel.id=line.channel_type_id AND channel.channel_key='WHATSAPP'
  WHERE line.tenant_id=conversation.tenant_id AND line.id=conversation.connection_id
    AND line.channel_type_id=conversation.channel_type_id AND line.legacy_connection_id IS NOT NULL
    ${matchPeer ? "AND app.meta_direct_participant_matches(line.legacy_connection_id,conversation.external_conversation_id,$3)" : ""}
    AND NOT EXISTS (
      SELECT 1 FROM messaging_participant_addresses a
      WHERE a.tenant_id=conversation.tenant_id AND a.conversation_id=conversation.id
        AND a.address_value<>conversation.external_conversation_id
        AND NOT (a.address_type='EXTERNAL_ID' AND a.address_value=line.legacy_connection_id::text)
    )
    AND (SELECT bool_and(CASE WHEN m.legacy_normalized_message_id IS NOT NULL THEN
        n.connection_id=line.legacy_connection_id AND n.provider_metadata->'direct'='true'::jsonb
        AND n.external_group_id=conversation.external_conversation_id
        AND n.external_participant_id=conversation.external_conversation_id
      ELSE m.redacted_at IS NOT NULL
        AND sender.address_value=CASE m.direction WHEN 'INBOUND' THEN conversation.external_conversation_id ELSE line.legacy_connection_id::text END
        AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',
          CASE m.direction WHEN 'INBOUND' THEN line.legacy_connection_id::text ELSE conversation.external_conversation_id END))
      END IS TRUE)
      FROM messaging_messages m
      LEFT JOIN normalized_messages n ON n.tenant_id=m.tenant_id AND n.id=m.legacy_normalized_message_id
      LEFT JOIN messaging_participant_addresses sender ON sender.tenant_id=m.tenant_id
        AND sender.conversation_id=m.conversation_id AND sender.id=m.sender_address_id
      WHERE m.tenant_id=conversation.tenant_id AND m.conversation_id=conversation.id)
)`;

function deleteCandidatesQuery(job: PrivacyJob) {
  if (job.scopeType === "TENANT")
    return {
      cte: TENANT_CANDIDATES_SQL,
      heldValues: [job.tenantId],
      insertValues: [job.tenantId, job.id],
    };
  const directConv =
    job.scopeType === "REFERENCE"
      ? "conversation.external_conversation_id=$3"
      : job.scopeType === "PARTICIPANT"
        ? mappedDm(true)
        : "false";
  const addrPred =
    job.scopeType === "PARTICIPANT"
      ? "(address.address_value=$3 OR address.conversation_id IN (SELECT id FROM direct_conversations))"
      : job.scopeType === "REFERENCE"
        ? "address.conversation_id IN (SELECT id FROM direct_conversations)"
        : "false";
  const msgPred =
    job.scopeType === "PARTICIPANT"
      ? `(message.conversation_id IN (SELECT id FROM direct_conversations) OR ${participantMsgSql("$3")} OR ${TARGETED_NORM})`
      : job.scopeType === "REFERENCE"
        ? `(message.conversation_id IN (SELECT id FROM direct_conversations) OR ${legacyRefMsgSql("$3")} OR ${TARGETED_NORM})`
        : job.scopeType === "ZAMMAD_TICKET"
          ? `(${legacyTicketMsgSql("ARRAY[$3::text]")} OR ${TARGETED_NORM})
             AND NOT EXISTS (SELECT 1 FROM (${RETAINED_TICKET_MESSAGES}) retained
               WHERE retained.id=message.legacy_normalized_message_id)`
          : `(${legacyUserMsgSql("$3")} OR ${legacyTicketMsgSql("ARRAY(SELECT target_id FROM privacy_job_targets WHERE tenant_id=$1 AND job_id=$2 AND target_type='ZAMMAD_TICKET')")} OR ${TARGETED_NORM})`;
  // Ticket, reference and user deletion can also remove the last message.
  // Prove both endpoints now, while normalized provenance is still available.
  const wholeDm =
    job.scopeType === "PARTICIPANT"
      ? "false"
      : `
    address.conversation_id IN (
      SELECT conversation.id FROM messaging_conversations conversation
      WHERE conversation.tenant_id=$1 AND conversation.id IN (SELECT conversation_id FROM matched_messages)
        AND NOT EXISTS (SELECT 1 FROM messaging_messages m
          WHERE m.tenant_id=conversation.tenant_id AND m.conversation_id=conversation.id
            AND m.id NOT IN (SELECT id FROM matched_messages))
        AND ${mappedDm(false)}
    )`;
  const addrGuard =
    job.scopeType === "PARTICIPANT"
      ? "address.address_value=$3"
      : "NOT EXISTS (SELECT 1 FROM messaging_messages om WHERE om.tenant_id=address.tenant_id AND om.conversation_id=address.conversation_id AND om.id NOT IN (SELECT id FROM matched_messages))";
  const values = [job.tenantId, job.id, job.scopeValue];
  return {
    heldValues: values,
    insertValues: values,
    cte: `WITH direct_conversations AS (SELECT conversation.id FROM messaging_conversations conversation WHERE conversation.tenant_id=$1 AND ${directConv}),
      matched_messages AS (SELECT message.id,message.conversation_id,message.sender_address_id FROM messaging_messages message WHERE message.tenant_id=$1 AND ${msgPred}),
      matched_receipts AS (SELECT receipt.id FROM messaging_receipts receipt WHERE receipt.tenant_id=$1 AND receipt.message_id IN (SELECT id FROM matched_messages)),
      matched_addresses AS (SELECT DISTINCT address.id,address.conversation_id FROM messaging_participant_addresses address WHERE address.tenant_id=$1 AND (${addrPred} OR ${wholeDm} OR (address.id IN (SELECT sender_address_id FROM matched_messages WHERE sender_address_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM messaging_messages om WHERE om.tenant_id=address.tenant_id AND om.sender_address_id=address.id AND om.id NOT IN (SELECT id FROM matched_messages)) AND ${addrGuard}))),
      matched_conversations AS (SELECT conversation.id FROM messaging_conversations conversation WHERE conversation.tenant_id=$1 AND (conversation.id IN (SELECT id FROM direct_conversations) OR conversation.id IN (SELECT conversation_id FROM matched_messages) OR conversation.id IN (SELECT conversation_id FROM matched_addresses)) AND NOT EXISTS (SELECT 1 FROM messaging_messages rm WHERE rm.tenant_id=conversation.tenant_id AND rm.conversation_id=conversation.id AND rm.id NOT IN (SELECT id FROM matched_messages)) AND NOT EXISTS (SELECT 1 FROM messaging_participant_addresses ra WHERE ra.tenant_id=conversation.tenant_id AND ra.conversation_id=conversation.id AND ra.id NOT IN (SELECT id FROM matched_addresses))),
      all_candidates(kind,id) AS (SELECT 'MESSAGING_RECEIPT',id FROM matched_receipts UNION ALL SELECT 'MESSAGING_MESSAGE',id FROM matched_messages UNION ALL SELECT 'MESSAGING_PARTICIPANT_ADDRESS',id FROM matched_addresses UNION ALL SELECT 'MESSAGING_CONVERSATION',id FROM matched_conversations)`,
  };
}

export const ACTIVE_MESSAGING_POLICY =
  "SELECT 1 FROM retention_policies WHERE tenant_id=$1 AND state='ACTIVE'";

// Check both representations while ticket links and hold evidence still exist.
export const HELD_MESSAGE_PROJECTION = `EXISTS (
  SELECT 1 FROM messaging_messages m
  WHERE m.tenant_id=message.tenant_id AND m.legacy_normalized_message_id=message.id
    AND app.messaging_privacy_hold_active(m.tenant_id,'MESSAGING_MESSAGE',m.id)
)`;

export async function assertMappedRetentionAllowed(
  client: PoolClient,
  job: PrivacyJob,
) {
  if (
    !(
      await client.query(`${ACTIVE_MESSAGING_POLICY} FOR SHARE`, [job.tenantId])
    ).rowCount
  )
    throw new PrivacyRepositoryError(
      "PRIVACY_RETENTION_PAUSED",
      "Resume retention before processing the discovered messages.",
      true,
    );
  const held = `SELECT 1 FROM messaging_messages m WHERE m.tenant_id=$1
    AND ${targetedNormalized("m")}
    AND app.messaging_privacy_hold_active(m.tenant_id,'MESSAGING_MESSAGE',m.id) LIMIT 1`;
  if ((await client.query(held, [job.tenantId, job.id])).rowCount)
    throw new PrivacyLegalHoldError();
}

// An older or incomplete manifest must never detach a live projection via
// normalized_messages ON DELETE SET NULL. Roll back the entire local stage.
export async function assertMappedRetentionComplete(
  client: PoolClient,
  job: PrivacyJob,
) {
  const retained = `SELECT 1 FROM messaging_messages m WHERE m.tenant_id=$1
    AND m.redacted_at IS NULL AND ${targetedNormalized("m")} LIMIT 1`;
  if ((await client.query(retained, [job.tenantId, job.id])).rowCount)
    throw new PrivacyRepositoryError(
      "PRIVACY_MESSAGE_RETAINED",
      "A mapped message still requires retention processing.",
      false,
    );
}

/** Discovers omnichannel targets for DELETE (fail-closed on holds) and RETENTION_SWEEP (skip held rows). */
export async function discoverOmnichannelMessagingPrivacy(
  client: PoolClient,
  job: PrivacyJob,
): Promise<void> {
  if (job.jobType === "EXPORT" || job.jobType === "CORRECTION") return;
  if (job.jobType === "DELETE") {
    const { cte, heldValues, insertValues } = deleteCandidatesQuery(job);
    const heldSql = `${cte} SELECT true AS blocked FROM all_candidates c WHERE app.messaging_privacy_hold_active($1,c.kind,c.id) LIMIT 1`;
    if ((await client.query(heldSql, heldValues)).rowCount)
      throw new PrivacyLegalHoldError();
    const insSql = `${cte} INSERT INTO privacy_job_targets (tenant_id,job_id,target_type,target_id,target_sha256) SELECT $1::uuid,$2::uuid,c.kind,c.id::text,encode(digest(c.id::text,'sha256'),'hex') FROM all_candidates c WHERE c.id IS NOT NULL ON CONFLICT (tenant_id,job_id,target_type,target_sha256) DO NOTHING`;
    await client.query(insSql, insertValues);
    return;
  }

  // RETENTION_SWEEP requires an ACTIVE policy and never targets shared config/routing tables.
  if (!(await client.query(ACTIVE_MESSAGING_POLICY, [job.tenantId])).rowCount)
    return;
  const convTarget = (col: string) =>
    `EXISTS (SELECT 1 FROM privacy_job_targets ct WHERE ct.tenant_id=$1 AND ct.job_id=$2 AND ct.target_type='MESSAGING_CONVERSATION' AND ct.target_id=${col}::text)`;
  const retained = `SELECT m.id,m.conversation_id FROM messaging_messages m
    WHERE m.tenant_id=$1 AND m.legacy_normalized_message_id IN (${RETAINED_TICKET_MESSAGES})`;
  const canExpireChat = (id: string) =>
    `NOT EXISTS (SELECT 1 FROM (${retained}) protected WHERE protected.conversation_id=${id})`;
  const canExpireMessage = `NOT EXISTS (SELECT 1 FROM (${retained}) protected WHERE protected.id=m.id)`;
  const specs: readonly string[] = [
    `MESSAGING_CONVERSATION|SELECT c.id AS row_id FROM messaging_conversations c JOIN retention_policies p ON p.tenant_id=c.tenant_id WHERE c.tenant_id=$1 AND p.state='ACTIVE' AND ((c.retention_expires_at IS NOT NULL AND c.retention_expires_at<=$3::timestamptz) OR (c.retention_expires_at IS NULL AND (c.state IN ('CLOSED','ARCHIVED') OR p.include_open_cases) AND COALESCE(c.closed_at,c.last_message_at,c.created_at)<=$3::timestamptz-make_interval(days=>p.resolved_case_days))) AND ${canExpireChat("c.id")}`,
    `MESSAGING_MESSAGE|SELECT m.id AS row_id FROM messaging_messages m WHERE m.tenant_id=$1 AND (${convTarget("m.conversation_id")} OR (m.redacted_at IS NULL AND (${targetedNormalized("m")} OR m.retention_expires_at<=$3::timestamptz))) AND ${canExpireMessage}`,
    `MESSAGING_RECEIPT|SELECT r.id AS row_id FROM messaging_receipts r JOIN messaging_messages m ON m.tenant_id=r.tenant_id AND m.id=r.message_id WHERE r.tenant_id=$1 AND (${convTarget("m.conversation_id")} OR (r.retention_expires_at IS NOT NULL AND r.retention_expires_at<=$3::timestamptz)) AND ${canExpireMessage}`,
    `MESSAGING_PARTICIPANT_ADDRESS|SELECT a.id AS row_id FROM messaging_participant_addresses a WHERE a.tenant_id=$1 AND (${convTarget("a.conversation_id")} OR (a.retention_expires_at IS NOT NULL AND a.retention_expires_at<=$3::timestamptz AND NOT EXISTS (SELECT 1 FROM messaging_messages rm WHERE rm.tenant_id=a.tenant_id AND rm.sender_address_id=a.id AND NOT ${convTarget("rm.conversation_id")}))) AND ${canExpireChat("a.conversation_id")}`,
  ];
  for (const spec of specs) {
    const [kind, body] = spec.split("|");
    const sql = `INSERT INTO privacy_job_targets (tenant_id,job_id,target_type,target_id,target_sha256) SELECT $1::uuid,$2::uuid,'${kind}',row_id::text,encode(digest(row_id::text,'sha256'),'hex') FROM (${body}) src WHERE EXISTS (${ACTIVE_MESSAGING_POLICY}) AND NOT app.messaging_privacy_hold_active($1,'${kind}',src.row_id) ON CONFLICT (tenant_id,job_id,target_type,target_sha256) DO NOTHING`;
    await client.query(sql, [job.tenantId, job.id, job.createdAt]);
  }
}

const pending = (kind: string, col: string) =>
  `EXISTS (SELECT 1 FROM privacy_job_targets t WHERE t.tenant_id=$1 AND t.job_id=$2 AND t.target_type='${kind}' AND t.target_id=${col}::text AND t.state IN ('PENDING','EXTERNAL_COMPLETE'))`;

/** Executes local omnichannel deletes/redactions during LOCAL stage in strict child-to-parent order. */
export async function finalizeOmnichannelMessagingPrivacy(
  client: PoolClient,
  job: PrivacyJob,
) {
  const summary = emptySummary();
  if (job.jobType !== "DELETE" && job.jobType !== "RETENTION_SWEEP")
    return summary;
  const baseArgs = [job.tenantId, job.id];
  const targetArgs = [...baseArgs, OMNICHANNEL_MESSAGING_TARGET_TYPES];
  const remove = async (
    kind: MessagingTarget,
    where = pending(kind, "row.id"),
    values = baseArgs,
  ) => {
    const sql = `DELETE FROM ${TABLES[kind]} row WHERE row.tenant_id=$1 AND (${where}) AND NOT app.messaging_privacy_hold_active(row.tenant_id,'${kind}',row.id)`;
    return (await client.query(sql, values)).rowCount ?? 0;
  };
  const hasSql =
    "SELECT 1 FROM privacy_job_targets WHERE tenant_id=$1 AND job_id=$2 AND target_type=ANY($3::text[]) AND state IN ('PENDING','EXTERNAL_COMPLETE') LIMIT 1";
  if (!(await client.query(hasSql, targetArgs)).rowCount) return summary;

  await client.query(
    "SELECT set_config('app.actor_id',COALESCE(NULLIF(current_setting('app.actor_id',true),''),'privacy-worker'),true), set_config('app.request_id',COALESCE(NULLIF(current_setting('app.request_id',true),''),$1),true)",
    [`privacy:${job.id}:${job.fencingToken}`],
  );
  const pendingTargets =
    "WHERE t.tenant_id=$1 AND t.job_id=$2 AND t.target_type=ANY($3::text[]) AND t.state IN ('PENDING','EXTERNAL_COMPLETE')";
  const held =
    "CASE WHEN t.target_type=ANY($3::text[]) THEN app.messaging_privacy_hold_active(t.tenant_id,t.target_type,t.target_id::uuid) ELSE false END";
  if (job.jobType === "DELETE") {
    const check = `SELECT 1 FROM privacy_job_targets t ${pendingTargets} AND ${held} LIMIT 1`;
    if ((await client.query(check, targetArgs)).rowCount)
      throw new PrivacyLegalHoldError();
    if (job.scopeType !== "TENANT") {
      // An old manifest may lack the proven DM parent, or a newly arrived
      // message may no longer be covered by a scoped conversation target.
      const parent = pending("MESSAGING_CONVERSATION", "conversation.id");
      const child = pending("MESSAGING_MESSAGE", "m.id");
      const incomplete = `SELECT 1 FROM messaging_conversations conversation
        WHERE conversation.tenant_id=$1 AND (
          (${parent} AND EXISTS (SELECT 1 FROM messaging_messages m
            WHERE m.tenant_id=$1 AND m.conversation_id=conversation.id AND NOT ${child}))
          OR (NOT ${parent} AND EXISTS (SELECT 1 FROM messaging_messages m
            WHERE m.tenant_id=$1 AND m.conversation_id=conversation.id AND ${child})
            AND NOT EXISTS (SELECT 1 FROM messaging_messages m
              WHERE m.tenant_id=$1 AND m.conversation_id=conversation.id AND NOT ${child})
            AND ${mappedDm(false)})
        ) LIMIT 1`;
      if ((await client.query(incomplete, baseArgs)).rowCount)
        throw new PrivacyRepositoryError(
          "PRIVACY_CONVERSATION_RETAINED",
          "Conversation coverage changed. A new deletion request is required.",
          false,
        );
    }
  } else {
    // A policy may be paused between discovery and the local transaction.
    const skip = `UPDATE privacy_job_targets t SET state='SKIPPED',completed_at=COALESCE(t.completed_at,now()),updated_at=now() ${pendingTargets} AND (NOT EXISTS (${ACTIVE_MESSAGING_POLICY} FOR SHARE) OR ${held})`;
    await client.query(skip, targetArgs);
  }

  const typed = [...baseArgs, job.jobType];
  const rcptW = `${pending("MESSAGING_RECEIPT", "row.id")} OR ($3::text='DELETE' AND ${pending("MESSAGING_MESSAGE", "row.message_id")}) OR EXISTS (SELECT 1 FROM messaging_messages m WHERE m.tenant_id=row.tenant_id AND m.id=row.message_id AND ${pending("MESSAGING_CONVERSATION", "m.conversation_id")})`;
  const msgW = `($3::text='DELETE' AND ${pending("MESSAGING_MESSAGE", "row.id")}) OR ${pending("MESSAGING_CONVERSATION", "row.conversation_id")}`;
  const addrW = `(${pending("MESSAGING_PARTICIPANT_ADDRESS", "row.id")} OR ${pending("MESSAGING_CONVERSATION", "row.conversation_id")}) AND NOT EXISTS (SELECT 1 FROM messaging_messages rm WHERE rm.tenant_id=row.tenant_id AND rm.sender_address_id=row.id)`;
  const convW = `${pending("MESSAGING_CONVERSATION", "row.id")} AND NOT EXISTS (SELECT 1 FROM messaging_messages rm WHERE rm.tenant_id=row.tenant_id AND rm.conversation_id=row.id) AND NOT EXISTS (SELECT 1 FROM messaging_participant_addresses ra WHERE ra.tenant_id=row.tenant_id AND ra.conversation_id=row.id) AND NOT EXISTS (SELECT 1 FROM delivery_outbox rd WHERE rd.tenant_id=row.tenant_id AND rd.messaging_conversation_record_id=row.id)
    AND NOT EXISTS (
      SELECT 1 FROM messaging_ticket_handoffs h
      WHERE h.tenant_id=row.tenant_id AND h.messaging_conversation_id=row.id
        AND NOT EXISTS (
          SELECT 1 FROM privacy_job_targets ticket WHERE ticket.tenant_id=h.tenant_id
            AND ticket.job_id=$2 AND ticket.target_type='ZAMMAD_TICKET'
            AND ticket.target_id=h.zammad_ticket_id AND ticket.state='EXTERNAL_COMPLETE'
        )
    )`;
  summary.messagingReceipts = await remove("MESSAGING_RECEIPT", rcptW, typed);
  summary.messagingMessages = await remove("MESSAGING_MESSAGE", msgW, typed);
  if (job.jobType === "RETENTION_SWEEP") {
    const redSql = `UPDATE messaging_messages m SET text_content=NULL,content='{"redacted":true}'::jsonb,redacted_at=clock_timestamp() WHERE m.tenant_id=$1 AND m.redacted_at IS NULL AND ${pending("MESSAGING_MESSAGE", "m.id")} AND NOT ${pending("MESSAGING_CONVERSATION", "m.conversation_id")} AND NOT app.messaging_privacy_hold_active(m.tenant_id,'MESSAGING_MESSAGE',m.id)`;
    summary.messagingMessagesRedacted =
      (await client.query(redSql, baseArgs)).rowCount ?? 0;
  }
  summary.messagingParticipantAddresses = await remove(
    "MESSAGING_PARTICIPANT_ADDRESS",
    addrW,
  );
  summary.messagingConversations = await remove(
    "MESSAGING_CONVERSATION",
    convW,
  );

  const retained = `SELECT 1 FROM messaging_conversations c WHERE c.tenant_id=$1 AND ${pending("MESSAGING_CONVERSATION", "c.id")} LIMIT 1`;
  if ((await client.query(retained, baseArgs)).rowCount)
    throw new PrivacyRepositoryError(
      "PRIVACY_CONVERSATION_RETAINED",
      "Resolve remaining conversation references before deletion.",
      false,
    );
  if (job.jobType === "DELETE") {
    if (job.scopeType !== "TENANT") return summary;
    summary.messagingWebhookRoutes = await remove("MESSAGING_WEBHOOK_ROUTE");
    const unlinkSql = `UPDATE messaging_connections c SET active_revision_id=NULL,state='REVOKED',name='[removed]',provider_connection_id=NULL,legacy_connection_id=NULL,last_provider_event_at=NULL,secret_reference='secret://redacted',version=c.version+1,updated_at=now() WHERE c.tenant_id=$1 AND (${pending("MESSAGING_CONNECTION", "c.id")} OR ${pending("MESSAGING_CONNECTION_REVISION", "c.active_revision_id")})`;
    await client.query(unlinkSql, baseArgs);
    const removeUnused = (kind: MessagingTarget, guard: string) =>
      remove(kind, `${pending(kind, "row.id")} AND ${guard}`);
    summary.messagingConnectionRevisions = await remove(
      "MESSAGING_CONNECTION_REVISION",
    );
    summary.messagingConnections = await removeUnused(
      "MESSAGING_CONNECTION",
      "NOT EXISTS (SELECT 1 FROM messaging_conversations rc WHERE rc.tenant_id=row.tenant_id AND rc.connection_id=row.id) AND NOT EXISTS (SELECT 1 FROM delivery_outbox rd WHERE rd.tenant_id=row.tenant_id AND rd.messaging_connection_id=row.id)",
    );
    summary.messagingProviderAdapters = await removeUnused(
      "MESSAGING_PROVIDER_ADAPTER",
      "NOT EXISTS (SELECT 1 FROM messaging_connections rc WHERE rc.tenant_id=row.tenant_id AND rc.provider_adapter_id=row.id)",
    );
    summary.messagingChannelTypes = await removeUnused(
      "MESSAGING_CHANNEL_TYPE",
      "NOT EXISTS (SELECT 1 FROM messaging_provider_adapters ra WHERE ra.tenant_id=row.tenant_id AND ra.channel_type_id=row.id) AND NOT EXISTS (SELECT 1 FROM messaging_connections rc WHERE rc.tenant_id=row.tenant_id AND rc.channel_type_id=row.id) AND NOT EXISTS (SELECT 1 FROM messaging_conversations rconv WHERE rconv.tenant_id=row.tenant_id AND rconv.channel_type_id=row.id) AND NOT EXISTS (SELECT 1 FROM messaging_ticket_handoffs rth WHERE rth.tenant_id=row.tenant_id AND rth.channel_type_id=row.id)",
    );
  }
  return summary;
}

function exportScopePredicates(job: PrivacyJob, ticketIds: string[]) {
  const msgExists = (where: string, col: string, target: string) =>
    `EXISTS (SELECT 1 FROM messaging_messages message WHERE message.tenant_id=${target}.tenant_id AND message.${col}=${target}.id AND ${where})`;
  if (job.scopeType === "TENANT")
    return { values: [job.tenantId], msg: "true", addr: "true", conv: "true" };
  const subject = [job.tenantId, job.scopeValue];
  if (job.scopeType === "PARTICIPANT") {
    const msg = participantMsgSql("$2");
    const conv = `(EXISTS (SELECT 1 FROM messaging_participant_addresses a WHERE a.tenant_id=conversation.tenant_id AND a.conversation_id=conversation.id AND a.address_value=$2) OR ${msgExists(msg, "conversation_id", "conversation")})`;
    return { values: subject, msg, addr: "address.address_value=$2", conv };
  }
  if (job.scopeType === "REFERENCE") {
    const msg = `(EXISTS (SELECT 1 FROM messaging_conversations c WHERE c.tenant_id=message.tenant_id AND c.id=message.conversation_id AND c.external_conversation_id=$2) OR ${legacyRefMsgSql("$2")} OR ${legacyTicketMsgSql("$3::text[]")})`;
    const addr = `(EXISTS (SELECT 1 FROM messaging_conversations c WHERE c.tenant_id=address.tenant_id AND c.id=address.conversation_id AND c.external_conversation_id=$2) OR ${msgExists(msg, "sender_address_id", "address")})`;
    const conv = `(conversation.external_conversation_id=$2 OR ${msgExists(msg, "conversation_id", "conversation")})`;
    return { values: [...subject, ticketIds], msg, addr, conv };
  }
  const byTicket = job.scopeType === "ZAMMAD_TICKET";
  const msg = byTicket
    ? legacyTicketMsgSql("$2::text[]")
    : `(${legacyUserMsgSql("$2")} OR ${legacyTicketMsgSql("$3::text[]")})`;
  const values = byTicket
    ? [job.tenantId, ticketIds.length ? ticketIds : [job.scopeValue]]
    : [...subject, ticketIds];
  const addr = msgExists(msg, "sender_address_id", "address");
  const conv = msgExists(msg, "conversation_id", "conversation");
  return { values, msg, addr, conv };
}

// Tenant config/routing exports omit secret_reference, route_token_hash, and raw configuration.
const CONFIG_EXPORTS = [
  "channelTypes|messaging_channel_types|id,channel_key,display_name,state,default_capabilities,version,created_at,updated_at|default_capabilities",
  "providerAdapters|messaging_provider_adapters|id,channel_type_id,provider_key,display_name,state,capability_snapshot,configuration_schema,version,created_at,updated_at|capability_snapshot,configuration_schema",
  "connections|messaging_connections|id,channel_type_id,provider_adapter_id,legacy_connection_id,name,provider_connection_id,state,active_revision_id,version,last_provider_event_at,created_at,updated_at|",
  "connectionRevisions|messaging_connection_revisions|id,connection_id,revision_no,state,capability_snapshot,created_by,activated_at,created_at|capability_snapshot",
  "webhookRoutes|messaging_webhook_routes|id,connection_id,provider_path,state,version,last_seen_at,created_at,updated_at|",
];

/** Exports scoped omnichannel records; shared config/routing summaries are TENANT-only and omit secrets/tokens/config. */
export async function exportOmnichannelMessagingPrivacy(
  client: PoolClient,
  job: PrivacyJob,
  ticketIds: string[],
  rows: ExportRows = exportRows(client, undefined, {}),
) {
  const result = emptyOmnichannelMessagingExport();
  const scope = exportScopePredicates(job, ticketIds);
  const run = async (k: ExportKey, sql: string, columns: string) => {
    const list = `omnichannelMessaging.${k}`;
    const err = () =>
      new PrivacyRepositoryError(
        "EXPORT_SCOPE_TOO_LARGE",
        `Export contains too many omnichannel ${k}; choose a narrower scope`,
        false,
      );
    const records = await rows(list, ["id"], sql, scope.values, err);
    for (const key of columns.split(",").filter(Boolean))
      for (const row of records)
        if (key in row) row[key] = sanitizeExportJsonValue(row[key]);
    result[k] = records;
  };
  const scopedSpecs = [
    `conversations|SELECT conversation.id,conversation.connection_id,conversation.channel_type_id,conversation.legacy_whatsapp_group_id,conversation.external_conversation_id,conversation.state,conversation.subject,conversation.started_at,conversation.last_message_at,conversation.closed_at,conversation.retention_expires_at,conversation.version,conversation.created_at,conversation.updated_at FROM messaging_conversations conversation WHERE conversation.tenant_id=$1 AND ${scope.conv} ORDER BY conversation.created_at,conversation.id|`,
    `participantAddresses|SELECT address.id,address.conversation_id,address.address_type,address.address_value,address.address_sha256,address.display_name,address.is_primary,address.retention_expires_at,address.created_at,address.updated_at FROM messaging_participant_addresses address WHERE address.tenant_id=$1 AND ${scope.addr} ORDER BY address.created_at,address.id|`,
    `messages|SELECT message.id,message.conversation_id,message.legacy_normalized_message_id,message.external_message_id,message.direction,message.sender_address_id,message.recipient_addresses,message.message_type,message.text_content,message.content,message.sent_at,message.received_at,message.retention_expires_at,message.redacted_at,message.created_at FROM messaging_messages message WHERE message.tenant_id=$1 AND ${scope.msg} ORDER BY message.sent_at,message.id|content,recipient_addresses`,
    `receipts|SELECT receipt.id,receipt.message_id,receipt.external_message_id,receipt.status,receipt.provider_status,receipt.error_code,receipt.received_at,receipt.safe_metadata,receipt.retention_expires_at,receipt.created_at FROM messaging_receipts receipt JOIN messaging_messages message ON message.tenant_id=receipt.tenant_id AND message.id=receipt.message_id WHERE receipt.tenant_id=$1 AND ${scope.msg} ORDER BY receipt.received_at,receipt.id|safe_metadata`,
  ];
  for (const spec of scopedSpecs) {
    const [k, sql, col] = spec.split("|") as [ExportKey, string, string];
    await run(k, sql, col);
  }
  if (job.scopeType === "TENANT") {
    for (const spec of CONFIG_EXPORTS) {
      const [k, tbl, cols, clean] = spec.split("|") as ExpSpec;
      const sql = `SELECT ${cols} FROM ${tbl} WHERE tenant_id=$1 ORDER BY created_at,id`;
      await run(k, sql, clean);
    }
  }
  return result;
}
