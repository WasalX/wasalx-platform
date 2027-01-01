import type { PoolClient } from "pg";
import type { ReplyPage } from "./web-chat-events.js";

const batchSize = 8;

type Scope = {
  tenantId: string;
  connectionId: string;
  revisionId: string;
  routeId: string;
  tokenHash: string;
  visitorAddress: string;
  conversationId: string;
};

// Called in the same tenant transaction as authenticateSession. The session
// store holds the binding and session locks. The publisher must assign sent_at
// strictly increasingly under the conversation lock, never from a client clock.
// Keep the keyset comparison in PostgreSQL to preserve sub-millisecond precision.
export async function readWebChatReplies(
  client: PoolClient,
  scope: Scope,
  after?: string,
): Promise<ReplyPage | null> {
  const { rows } = await client.query<{
    id: string | null;
    text: string;
    deadline: Date;
  }>(
    `WITH live AS (
       SELECT s.id,s.tenant_id,s.connection_id,s.visitor_address,s.issued_at,s.expires_at,
              c.channel_type_id,c.provider_adapter_id
         FROM web_chat_sessions s
         JOIN messaging_connections c ON c.tenant_id=s.tenant_id AND c.id=s.connection_id
        WHERE s.tenant_id=$1 AND s.connection_id=$2 AND s.revision_id=$3 AND s.token_hash=$4
          AND s.visitor_address=$5 AND s.revoked_at IS NULL AND s.connection_version=c.version
          AND s.issued_at<=statement_timestamp() AND s.expires_at>statement_timestamp()
          AND c.active_revision_id=s.revision_id AND c.state='WORKING'
     ), eligible AS NOT MATERIALIZED (
       SELECT m.id,m.sent_at,m.text_content AS text,
              least(s.expires_at,v.retention_expires_at,m.retention_expires_at,
                    sender.retention_expires_at,visitor.retention_expires_at) AS deadline
         FROM live s
         JOIN messaging_conversations v ON v.tenant_id=s.tenant_id AND v.connection_id=s.connection_id
           AND v.channel_type_id=s.channel_type_id AND v.external_conversation_id=$6
           AND v.state='OPEN' AND v.legacy_whatsapp_group_id IS NULL
         JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
         JOIN messaging_participant_addresses sender ON sender.tenant_id=v.tenant_id
           AND sender.id=m.sender_address_id AND sender.conversation_id=v.id
           AND sender.address_type='EXTERNAL_ID' AND sender.address_value=s.connection_id::text
         JOIN messaging_participant_addresses visitor ON visitor.tenant_id=v.tenant_id
           AND visitor.conversation_id=v.id AND visitor.address_type='EXTERNAL_ID'
           AND visitor.address_value=s.visitor_address
           AND visitor.address_sha256=encode(sha256(convert_to(s.visitor_address,'UTF8')),'hex')
        WHERE m.direction='OUTBOUND' AND m.message_type='TEXT' AND m.text_content IS NOT NULL
          AND m.redacted_at IS NULL AND m.legacy_normalized_message_id IS NULL
          AND m.sent_at>=s.issued_at AND m.sent_at<s.expires_at
          AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',s.visitor_address))
          AND m.content=jsonb_build_object('webChat',jsonb_build_object('sessionId',s.id,'visibility','PUBLIC'))
          AND least(s.expires_at,v.retention_expires_at,m.retention_expires_at,
                    sender.retention_expires_at,visitor.retention_expires_at)>statement_timestamp()
          AND NOT EXISTS (
            SELECT FROM privacy_job_targets p JOIN privacy_jobs j ON j.tenant_id=p.tenant_id AND j.id=p.job_id
             WHERE p.tenant_id=s.tenant_id AND j.job_type IN ('DELETE','RETENTION_SWEEP')
               AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')
               AND (p.target_type,p.target_id) IN (
                 ('MESSAGING_CHANNEL_TYPE',s.channel_type_id::text),
                 ('MESSAGING_PROVIDER_ADAPTER',s.provider_adapter_id::text),
                 ('MESSAGING_CONNECTION',s.connection_id::text),
                 ('MESSAGING_CONNECTION_REVISION',$3::uuid::text),
                 ('MESSAGING_WEBHOOK_ROUTE',$7::uuid::text),
                 ('MESSAGING_CONVERSATION',v.id::text),('MESSAGING_MESSAGE',m.id::text),
                 ('MESSAGING_PARTICIPANT_ADDRESS',sender.id::text),
                 ('MESSAGING_PARTICIPANT_ADDRESS',visitor.id::text)))
     )
     SELECT page.id,page.text,least(live.expires_at,anchor.deadline,page.deadline) AS deadline
       FROM live LEFT JOIN eligible anchor ON anchor.id=$8::uuid
       LEFT JOIN LATERAL (
         SELECT * FROM eligible e
          WHERE (e.sent_at,e.id)>(coalesce(anchor.sent_at,'-infinity'),anchor.id)
          ORDER BY e.sent_at,e.id LIMIT $9
       ) page ON true
      WHERE $8::uuid IS NULL OR anchor.id IS NOT NULL
      ORDER BY page.sent_at,page.id`,
    [
      scope.tenantId,
      scope.connectionId,
      scope.revisionId,
      scope.tokenHash,
      scope.visitorAddress,
      scope.conversationId,
      scope.routeId,
      after ?? null,
      batchSize,
    ],
  );
  // The outer join distinguishes a live subscription with no replies (including
  // before the first visitor message) from a foreign or erased resume point.
  if (!rows.length) return null;
  return {
    expiresAt: Math.min(...rows.map((row) => row.deadline.getTime())),
    replies: rows.flatMap(({ id, text }) => (id ? [{ id, text }] : [])),
    more: rows.length === batchSize,
  };
}
