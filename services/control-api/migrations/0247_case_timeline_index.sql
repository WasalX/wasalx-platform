-- wasalx:non-transactional
-- The public API lists a workspace's cases newest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS case_correlations_tenant_timeline_idx
  ON public.case_correlations (tenant_id, created_at DESC, id DESC);
