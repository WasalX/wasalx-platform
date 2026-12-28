-- wasalx:non-transactional
-- The latest reaction to each message of an open group chat. Only reactions are written here.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_reaction_target_idx
  ON public.delivery_outbox (tenant_id, connection_id, reply_to_message_id, created_at DESC, id DESC)
  WHERE content_type='application/vnd.wasalx.whatsapp-reaction';

-- wasalx:statement-break
-- WAHA message IDs have several forms that share one start. Byte order makes each form one range in the index.
-- Other providers use other IDs, so their messages are never written to these two indexes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS normalized_messages_quote_form_idx
  ON public.normalized_messages (tenant_id, connection_id, external_message_id COLLATE "C")
  WHERE external_message_id~'^(true|false)_';

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_quote_form_idx
  ON public.delivery_outbox (tenant_id, connection_id, external_message_id COLLATE "C")
  WHERE external_message_id~'^(true|false)_';

-- wasalx:statement-break
-- Deliveries of one ticket. Without it, every delivery of the workspace is checked for a link to the ticket.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_ticket_links_ticket_idx
  ON public.delivery_ticket_links (tenant_id, zammad_ticket_id, delivery_id);
