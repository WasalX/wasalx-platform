import type { TicketEventTransaction } from "./ticket-event-runtime.js";

export type RatingPreview = { version: 1; closed_at: string };
export type Rating = RatingPreview & { expires_at: string };
export type RatingContent = {
  type: "rating";
  instanceId: string;
  rating: Rating;
};

function utcTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/u.test(value)
  )
    return false;
  const instant = new Date(value);
  return (
    Number.isFinite(instant.getTime()) &&
    instant.toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

// Preserve the native close key's microseconds for PostgreSQL's comparison.
export function parseRating(
  value: unknown,
  preview: true,
): RatingPreview | null;
export function parseRating(value: unknown, preview?: false): Rating | null;
export function parseRating(
  value: unknown,
  preview = false,
): RatingPreview | Rating | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { version, closed_at, expires_at } = value as Record<string, unknown>;
  if (
    version !== 1 ||
    !utcTimestamp(closed_at) ||
    Object.keys(value).length !== (preview ? 2 : 3)
  )
    return null;
  if (preview) return { version, closed_at };
  if (
    !utcTimestamp(expires_at) ||
    new Date(expires_at).toISOString() !== expires_at
  )
    return null;
  return { version, closed_at, expires_at };
}

type RatingTarget = {
  tenantId: string;
  instanceId: string;
  conversationId: string;
  connectionId: string;
  ticketId: string;
  chatId: string;
};

// Select the newest customer message BEFORE validating its evidence. Never fall
// back to a previous message after a new inbound, session change or redaction.
export async function ratingExpiry(
  client: TicketEventTransaction,
  target: RatingTarget,
  closedAt: string,
) {
  const row = (
    await client.query<{ expires_at: Date }>(
      `WITH latest_rating_inbound AS MATERIALIZED (
    SELECT message.id, message.provider_timestamp, message.processing_status, message.provider_metadata,
      message.event_inbox_id, message.created_at, link.created_at AS linked_at
    FROM message_links link
    JOIN normalized_messages message ON message.tenant_id=link.tenant_id AND message.connection_id=link.connection_id
      AND message.external_message_id=link.external_message_id AND message.external_group_id=$5
    WHERE link.tenant_id=$1 AND link.connection_id=$2 AND link.zammad_ticket_id=$3 AND link.direction='INBOUND'
      AND NOT message.from_me AND NOT message.from_api
    ORDER BY message.provider_timestamp DESC, message.created_at DESC, message.id DESC LIMIT 1
  ), eligible AS (
  SELECT message.provider_timestamp + make_interval(secs => LEAST(86400,
    CASE WHEN connection.provider='WAHA' THEN policy.response_window_seconds END,
    (revision.capability_snapshot->>'customerServiceWindowSeconds')::numeric)) AS expires_at
  FROM latest_rating_inbound message
  JOIN bot_conversations conversation ON conversation.tenant_id=$1 AND conversation.id=$4 AND conversation.state='HUMAN'
    AND conversation.connection_id=$2 AND conversation.zammad_ticket_id=$3 AND conversation.external_chat_id=$5
    AND conversation.created_at<=message.linked_at
    AND conversation.zammad_customer_id::text=message.provider_metadata->>'zammad_customer_id'
  JOIN zammad_instances instance ON instance.tenant_id=$1 AND instance.id=$6 AND instance.state='WORKING'
  JOIN connections connection ON connection.tenant_id=$1 AND connection.id=$2 AND connection.state='WORKING'
  JOIN provider_sessions session ON session.tenant_id=$1 AND session.connection_id=$2
    AND session.ownership_state='ACTIVE' AND session.state='WORKING'
  JOIN event_inbox source ON source.tenant_id=$1 AND source.connection_id=$2 AND source.id=message.event_inbox_id
    AND source.provider=connection.provider AND source.status='PROCESSED' AND source.received_at>=session.created_at
  LEFT JOIN waha_outbound_connection_policies policy ON policy.tenant_id=$1 AND policy.connection_id=$2
  LEFT JOIN LATERAL (
    SELECT active.capability_snapshot FROM messaging_connections binding
    JOIN messaging_connection_revisions active ON active.tenant_id=binding.tenant_id
      AND active.connection_id=binding.id AND active.state='ACTIVE'
    WHERE binding.tenant_id=$1 AND binding.legacy_connection_id=$2
    ORDER BY active.revision_no DESC LIMIT 1
  ) revision ON true
  WHERE app.is_valid_channel_capabilities(revision.capability_snapshot)
    AND message.provider_metadata @> '{"direct":true}' AND
      (message.provider_metadata->>'input_type' IN ('text','choice','location','unsupported')
        OR (connection.provider='META' AND message.provider_metadata->>'input_type'='flow_response'))
    AND NOT message.provider_metadata @> '{"mutations":[{"kind":"REVOKED"}]}'
    AND isfinite(message.provider_timestamp) AND message.provider_timestamp<=source.received_at
    AND message.processing_status='COMPLETE' AND message.provider_timestamp<=$7 AND $7<=clock_timestamp()
    AND message.created_at<=$7 AND message.linked_at<=$7 AND source.received_at<=$7
    AND NOT EXISTS (SELECT 1 FROM message_links newer WHERE newer.tenant_id=$1 AND newer.connection_id=$2
      AND newer.zammad_ticket_id=$3 AND newer.direction='INBOUND' AND newer.created_at>$7)
    AND NOT EXISTS (SELECT 1 FROM zammad_ticket_state_events transition
      WHERE transition.tenant_id=$1 AND transition.zammad_instance_id=$6 AND transition.zammad_ticket_id=$3
        AND (transition.transitioned_at>$7 OR (transition.transitioned_at=$7 AND transition.lifecycle_state='OPEN')))
    AND NOT EXISTS (SELECT 1 FROM privacy_job_targets target WHERE target.tenant_id=$1
      AND target.target_type='NORMALIZED_MESSAGE' AND target.target_id=message.id::text
      AND target.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
    AND ((connection.provider='WAHA' AND policy.enabled AND source.event_type IN ('message','message.any','poll.vote')
        AND source.payload->>'session'=session.opaque_session_id)
      OR (connection.provider='META' AND source.event_type='messages' AND source.meta_direct_identity_change IS NULL
        AND source.meta_direct_asset=jsonb_build_object('providerSessionId',session.id::text,
          'phoneNumberId',session.opaque_session_id,'wabaId',session.provider_state_data->>'wabaId')
        AND app.meta_customer_window_open($2,$5)))
  )
  SELECT expires_at FROM eligible WHERE expires_at>clock_timestamp()`,
      [
        target.tenantId,
        target.connectionId,
        target.ticketId,
        target.conversationId,
        target.chatId,
        target.instanceId,
        closedAt,
      ],
    )
  ).rows[0];
  const expiry = row?.expires_at?.getTime();
  return expiry !== undefined && expiry > Date.now()
    ? new Date(expiry).toISOString()
    : null;
}
