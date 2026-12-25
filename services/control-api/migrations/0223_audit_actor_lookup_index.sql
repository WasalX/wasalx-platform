-- wasalx:non-transactional
-- Finds audit entries by actor for app.audit_actor_display_name in 0224.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_tenant_actor_idx
  ON public.audit_events (tenant_id, actor_id);
