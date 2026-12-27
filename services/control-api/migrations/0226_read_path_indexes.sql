-- wasalx:non-transactional
-- Health counts deliveries by state; an index-only scan replaces reading every delivery.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_tenant_state_idx
  ON public.delivery_outbox (tenant_id, state, created_at);

-- wasalx:statement-break
-- Claims and the delivery list look for an earlier unfinished delivery on the same connection.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_unfinished_order_idx
  ON public.delivery_outbox (tenant_id, connection_id, created_at, id)
  WHERE state NOT IN ('SENT','DELIVERED','READ','PRIVACY_CANCELLED')
    AND (state <> 'FAILED_TERMINAL' OR manual_retry_allowed);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS case_correlations_page_idx
  ON public.case_correlations (tenant_id, updated_at DESC, generation DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS case_correlations_ticket_number_idx
  ON public.case_correlations (tenant_id, zammad_ticket_number);

-- wasalx:statement-break
-- Matches the review list order: unresolved first, then newest.
CREATE INDEX CONCURRENTLY IF NOT EXISTS quarantine_records_page_idx
  ON public.quarantine_records (
    tenant_id, (state IN ('OPEN','REPROCESS_QUEUED')) DESC, created_at DESC, id DESC
  );

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS whatsapp_groups_name_page_idx
  ON public.whatsapp_groups (tenant_id, (COALESCE(wasalx_name, display_name)), id);

-- wasalx:statement-break
-- The scheduler checks each connection's last successful group sync on every tick.
CREATE INDEX CONCURRENTLY IF NOT EXISTS connection_operations_group_sync_idx
  ON public.connection_operations (tenant_id, connection_id, completed_at DESC)
  WHERE operation_type = 'SYNC_GROUPS' AND state = 'SUCCEEDED';
