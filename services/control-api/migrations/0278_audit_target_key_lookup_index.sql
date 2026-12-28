-- wasalx:non-transactional
-- Keep oversized opaque target IDs out of the B-tree. The hash index from 0219
-- serves those IDs, while this bounded key index serves the common exact lookup
-- and preserves the requested newest-first order under RLS.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_tenant_target_key_time_idx
  ON public.audit_events (
    tenant_id,
    (app.audit_target_lookup_key(target_id) COLLATE "C"),
    created_at DESC,
    id DESC
  )
  WHERE octet_length(app.audit_target_lookup_key(target_id)) <= 2048;
