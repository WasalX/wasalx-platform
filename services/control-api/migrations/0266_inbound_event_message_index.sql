-- wasalx:non-transactional
-- Completing an event and deleting an inbox row both find messages by event.
CREATE INDEX CONCURRENTLY IF NOT EXISTS normalized_messages_event_inbox_idx
  ON public.normalized_messages (tenant_id, event_inbox_id);
