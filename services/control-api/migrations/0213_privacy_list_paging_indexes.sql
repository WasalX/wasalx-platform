-- wasalx:non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS privacy_legal_holds_page_idx
  ON privacy_legal_holds (tenant_id, created_at DESC, id DESC);

-- wasalx:statement-break
CREATE INDEX CONCURRENTLY IF NOT EXISTS privacy_requests_page_idx
  ON privacy_requests (tenant_id, created_at DESC, id DESC);
