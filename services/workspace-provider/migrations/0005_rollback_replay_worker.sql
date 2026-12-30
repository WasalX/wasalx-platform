ALTER TABLE workspace_provider.operations
  ADD COLUMN rollback_attempts integer NOT NULL DEFAULT 0
    CHECK (rollback_attempts >= 0),
  ADD COLUMN rollback_max_attempts integer NOT NULL DEFAULT 5
    CHECK (rollback_max_attempts BETWEEN 1 AND 10);

CREATE INDEX workspace_provider_rollback_claim_idx
  ON workspace_provider.operations (updated_at, tenant_id)
  WHERE state = 'ROLLBACK_PENDING';
