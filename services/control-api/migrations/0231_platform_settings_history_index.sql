-- wasalx:non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS platform_operations_audit_target_time_idx
  ON public.platform_operations_audit_events (target_type,target_id,created_at DESC,id DESC)
  WHERE target_type IN ('feature','meta_app');
