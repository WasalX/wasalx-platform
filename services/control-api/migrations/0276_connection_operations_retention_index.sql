-- wasalx:non-transactional
-- Build the retention index without blocking connection operation writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS connection_operations_finished_retention_idx
  ON connection_operations (tenant_id,completed_at,id)
  WHERE state IN ('SUCCEEDED','FAILED_TERMINAL','CANCELLED') AND completed_at IS NOT NULL;
