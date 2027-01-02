import type { PoolClient, QueryResultRow } from "pg";
import { z } from "zod";
import { ProviderError } from "../../../packages/connectors/src/types.js";
import type { WebChatConfig } from "../../../packages/connectors/src/web-chat/index.js";
import {
  scopedId,
  visitorAddress,
} from "../../../packages/connectors/src/web-chat/session.js";
import { renderOutboundText } from "../../../packages/core/src/outbound-text.js";

type Binding = {
  tenantId: string;
  connectionId: string;
  revisionId: string;
  connectionVersion: string;
  signal: AbortSignal;
};

function unavailable(retryable = false): never {
  throw new ProviderError(
    "Web chat publication unavailable",
    retryable,
    "WEB_CHAT_UNAVAILABLE",
  );
}

// The dispatcher verifies the pinned route and holds FOR SHARE on the
// conversation in this READ COMMITTED transaction. Never upgrade that lock
// or wait behind an ingress writer that needs to update the conversation.
export function createWebChatPublisher(
  binding: Binding,
  {
    client,
    job,
    route,
  }: {
    client: {
      getTransactionStatus: PoolClient["getTransactionStatus"];
      query<R extends QueryResultRow>(
        text: string,
        values: unknown[],
      ): Promise<{ rows: R[] }>;
    };
    job: Readonly<{ id: string; lease: string; attempts: number }>;
    route: Readonly<{ sourceRecordId: string; sourceId: string }>;
  },
): WebChatConfig["publish"] {
  const { tenantId, connectionId, revisionId, connectionVersion, signal } =
    binding;
  return async (scope, reply) => {
    const [visitor] = reply.recipients;
    if (
      signal.aborted ||
      client.getTransactionStatus() !== "T" ||
      scope.tenantId !== tenantId ||
      scope.connectionId !== connectionId ||
      reply.provider !== "web-chat" ||
      reply.type !== "TEXT" ||
      reply.direction !== "OUTBOUND" ||
      !reply.text?.trim() ||
      reply.mediaAttachments ||
      reply.id !== job.id ||
      reply.id !== reply.externalId ||
      !z.uuid().safeParse(route.sourceRecordId).success ||
      !route.sourceId ||
      (reply.replyToExternalId !== undefined &&
        reply.replyToExternalId !== route.sourceId) ||
      !z.uuid().safeParse(reply.id).success ||
      reply.sender.type !== "EXTERNAL_ID" ||
      reply.sender.value !== connectionId ||
      reply.recipients.length !== 1 ||
      visitor.type !== "EXTERNAL_ID" ||
      !visitorAddress.safeParse(visitor.value).success ||
      reply.conversationId !== scopedId(scope, "conversation", visitor.value)
    )
      unavailable();

    const delivery = await client.query<{
      body: string;
      content_type: string;
      locked: boolean;
    }>(
      `SELECT d.message_body AS body,d.content_type,
              pg_try_advisory_xact_lock(hashtextextended($8,0)) AS locked
         FROM delivery_outbox d
        WHERE app.current_tenant_id()=$1 AND d.tenant_id=$1 AND d.id=$2
          AND current_setting('transaction_isolation')='read committed'
          AND d.state='SENDING' AND d.lease_id=$4 AND d.attempts=$5 AND d.lease_expires_at>clock_timestamp()
          AND d.external_message_id IS NULL AND d.content_redacted_at IS NULL
          AND d.channel_type='WEB_CHAT' AND d.delivery_origin='TICKET'
          AND d.messaging_connection_id=$3 AND d.messaging_conversation_id=$6
          AND d.reply_to_message_id IS NOT DISTINCT FROM $7::text
          AND d.content_type IN ('text/plain','text/html') AND d.batch_id IS NULL
          AND app.lock_current_active_tenant_for_event_admission()
          AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0))
          AND NOT app.delivery_has_active_privacy_target(d.id)
          AND NOT EXISTS (SELECT FROM delivery_media x WHERE x.tenant_id=$1 AND x.delivery_id=d.id)
          AND EXISTS (SELECT FROM delivery_attempts a WHERE a.tenant_id=$1 AND a.delivery_id=d.id
            AND a.attempt_number=d.attempts AND a.state='SENDING' AND a.finished_at IS NULL)
        FOR UPDATE OF d`,
      [
        tenantId,
        reply.id,
        connectionId,
        job.lease,
        job.attempts,
        reply.conversationId,
        reply.replyToExternalId ?? null,
        JSON.stringify([tenantId, connectionId, reply.conversationId]),
      ],
    );
    const row = delivery.rows[0];
    if (
      delivery.rows.length !== 1 ||
      !row ||
      signal.aborted ||
      renderOutboundText({ text: row.body, contentType: row.content_type }) !==
        reply.text
    )
      unavailable();
    if (row.locked !== true) unavailable(true);

    // A new statement sees the prior lock holder's commit. Keep PostgreSQL's
    // timestamp precision through the replay read, insert and SSE cursor.
    const externalId = scopedId(scope, "reply", reply.id);
    const result = await client.query<{ external_message_id: string }>(
      `WITH authorized AS MATERIALIZED (
         SELECT v.id AS conversation,sender.id AS sender,m.sent_at AS source_time,
                jsonb_build_object('webChat',jsonb_build_object('sessionId',s.id,'visibility','PUBLIC')) AS marker,
                least(s.expires_at,v.retention_expires_at,m.retention_expires_at,
                      visitor.retention_expires_at,sender.retention_expires_at) AS deadline,
                d.lease_expires_at
           FROM delivery_outbox d
           JOIN messaging_conversations v ON v.tenant_id=d.tenant_id AND v.id=d.messaging_conversation_record_id
             AND v.connection_id=d.messaging_connection_id AND v.external_conversation_id=d.messaging_conversation_id
             AND v.state='OPEN' AND v.legacy_whatsapp_group_id IS NULL
           JOIN messaging_ticket_handoffs h ON h.tenant_id=v.tenant_id AND h.messaging_connection_id=v.connection_id
             AND h.messaging_conversation_id=v.id AND h.channel_type_id=v.channel_type_id
             AND h.zammad_ticket_id=d.zammad_ticket_id AND h.state IN ('OPEN','RESOLVED')
           JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
             AND m.id=$11 AND d.messaging_message_id IN (m.id::text,m.external_message_id)
             AND m.external_message_id=$10 AND m.direction='INBOUND'
             AND m.message_type IN ('TEXT','MEDIA') AND m.legacy_normalized_message_id IS NULL
             AND m.redacted_at IS NULL AND m.recipient_addresses=$3::jsonb
           JOIN messaging_participant_addresses visitor ON visitor.tenant_id=v.tenant_id
             AND visitor.conversation_id=v.id AND visitor.id=m.sender_address_id
             AND visitor.address_type='EXTERNAL_ID' AND visitor.address_value=$4
             AND visitor.address_sha256=encode(sha256(convert_to($4,'UTF8')),'hex')
           JOIN messaging_participant_addresses sender ON sender.tenant_id=v.tenant_id
             AND sender.conversation_id=v.id AND sender.address_type='EXTERNAL_ID'
             AND sender.address_value=v.connection_id::text
             AND sender.address_sha256=encode(sha256(convert_to(v.connection_id::text,'UTF8')),'hex')
           CROSS JOIN LATERAL app.lock_web_chat_reply_session(
             CASE WHEN m.content#>>'{webChat,sessionId}' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
               THEN (m.content#>>'{webChat,sessionId}')::uuid END,
             v.connection_id,$5,$6,$4,m.sent_at) s
          WHERE d.tenant_id=$1 AND d.id=$2
            AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=$1
              AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
            AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=$1
              AND (p.target_type,p.target_id) IN (('MESSAGING_CONVERSATION',v.id::text),
                ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',visitor.id::text),
                ('MESSAGING_PARTICIPANT_ADDRESS',sender.id::text))
              AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
          FOR SHARE OF v,h,m,visitor,sender
       ), ready AS MATERIALIZED (
         SELECT a.*,greatest(clock_timestamp(),(
           SELECT m.sent_at+interval '1 microsecond' FROM messaging_messages m
            WHERE m.tenant_id=$1 AND m.conversation_id=a.conversation AND m.direction='OUTBOUND'
            ORDER BY m.sent_at DESC,m.id DESC LIMIT 1)) AS stamp
           FROM authorized a
       ), prior AS (
         SELECT m.* FROM messaging_messages m JOIN ready r ON m.conversation_id=r.conversation
          WHERE m.tenant_id=$1 AND digest(m.external_message_id,'sha256')=digest($7::text,'sha256')
            AND m.external_message_id=$7
          FOR SHARE OF m
       ), published AS (
         INSERT INTO messaging_messages (tenant_id,conversation_id,external_message_id,direction,
           sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,retention_expires_at)
         SELECT $1,conversation,$7,'OUTBOUND',sender,$8::jsonb,'TEXT',$9,marker,stamp,deadline
           FROM ready WHERE stamp<deadline AND stamp<lease_expires_at AND NOT EXISTS (SELECT FROM prior)
         ON CONFLICT DO NOTHING RETURNING external_message_id
       )
       SELECT external_message_id FROM published
       UNION ALL
       SELECT p.external_message_id FROM prior p JOIN ready r ON r.conversation=p.conversation_id
        WHERE p.direction='OUTBOUND' AND p.message_type='TEXT' AND p.sender_address_id=r.sender
          AND p.recipient_addresses=$8::jsonb AND p.text_content=$9 AND p.content=r.marker
          AND p.legacy_normalized_message_id IS NULL AND p.redacted_at IS NULL
          AND p.sent_at>=r.source_time AND p.sent_at<r.deadline
          AND p.retention_expires_at<=r.deadline AND p.retention_expires_at>clock_timestamp()
          AND r.lease_expires_at>clock_timestamp()
          AND NOT EXISTS (SELECT FROM privacy_job_targets t WHERE t.tenant_id=$1
            AND t.target_type='MESSAGING_MESSAGE' AND t.target_id=p.id::text
            AND t.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))`,
      [
        tenantId,
        reply.id,
        JSON.stringify([reply.sender]),
        visitor.value,
        revisionId,
        connectionVersion,
        externalId,
        JSON.stringify(reply.recipients),
        reply.text,
        route.sourceId,
        route.sourceRecordId,
      ],
    );
    if (
      result.rows.length !== 1 ||
      result.rows[0]?.external_message_id !== externalId
    )
      unavailable();
    return result.rows[0].external_message_id;
  };
}
