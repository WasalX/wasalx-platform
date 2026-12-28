-- wasalx:non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_binding_unfinished_order_idx
  ON public.delivery_outbox (tenant_id, group_binding_id, created_at, id)
  WHERE group_binding_id IS NOT NULL
    AND state NOT IN ('SENT','DELIVERED','READ','PRIVACY_CANCELLED')
    AND (state<>'FAILED_TERMINAL' OR manual_retry_allowed);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_workspace_unfinished_order_idx
  ON public.delivery_outbox (tenant_id, group_workspace_group_id, created_at, id)
  WHERE group_workspace_group_id IS NOT NULL
    AND state NOT IN ('SENT','DELIVERED','READ','PRIVACY_CANCELLED')
    AND (state<>'FAILED_TERMINAL' OR manual_retry_allowed);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS platform_operations_audit_operator_changes_idx
  ON public.platform_operations_audit_events (operator_subject, created_at DESC, id DESC)
  WHERE action !~ '(_inspected|[.](viewed|read|list|listed|receipts|inspected))$';

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS platform_operations_audit_workspace_idx
  ON public.platform_operations_audit_events (
    (COALESCE(safe_metadata->>'tenantId', safe_metadata->>'tenant_id',
      CASE WHEN target_type IN ('tenant','workspace') THEN target_id END)),
    created_at DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS meta_cost_assessments_delivered_idx
  ON public.meta_cost_assessments (tenant_id, delivered_at)
  WHERE delivered_at IS NOT NULL;
