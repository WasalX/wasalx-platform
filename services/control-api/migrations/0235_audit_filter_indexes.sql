-- wasalx:non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_page_idx
  ON public.audit_events (tenant_id, created_at DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_area_time_idx
  ON public.audit_events (tenant_id, app.audit_action_root(action), created_at DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_actor_time_idx
  ON public.audit_events (tenant_id, actor_type, actor_id, created_at DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_operator_time_idx
  ON public.audit_events (created_at DESC, id DESC)
  WHERE actor_type = 'PLATFORM_OPERATOR';

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS platform_operations_audit_page_idx
  ON public.platform_operations_audit_events (created_at DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS platform_operations_audit_request_idx
  ON public.platform_operations_audit_events (request_id);
