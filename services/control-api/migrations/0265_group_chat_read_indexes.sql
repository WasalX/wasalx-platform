-- wasalx:non-transactional
-- The latest reaction to each message of an open group chat. Reactions only, so other deliveries never write here.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_reaction_target_idx
  ON public.delivery_outbox (tenant_id, connection_id, reply_to_message_id, created_at DESC, id DESC)
  WHERE content_type='application/vnd.wasalx.whatsapp-reaction';
