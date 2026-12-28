-- wasalx:non-transactional
-- Keep the leakproof hash first for RLS-safe lookup, then index the exact
-- canonical key so the target equality is selective during planning.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_tenant_target_key_time_idx
  ON public.audit_events (
    tenant_id,
    app.audit_target_hash(target_id),
    (app.audit_target_lookup_key(target_id) COLLATE "C"),
    created_at DESC,
    id DESC
  );
