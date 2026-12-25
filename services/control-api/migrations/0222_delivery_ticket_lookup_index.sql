-- wasalx:non-transactional
-- The staff inbox reads the delivery state of the visible messages of one ticket.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_ticket_article_idx
  ON public.delivery_outbox (tenant_id, zammad_ticket_id, zammad_article_id)
  WHERE zammad_ticket_id IS NOT NULL;
