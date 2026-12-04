-- wasalx:non-transactional
-- Index a fixed-width key because historical opaque target IDs are unconstrained text.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_tenant_target_time_idx
  ON public.audit_events (
    tenant_id, app.audit_target_hash(target_id),
    created_at DESC, id DESC
  );
