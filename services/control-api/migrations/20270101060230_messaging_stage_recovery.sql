-- One attempt per connection. Keep the uniqueness fence after reservation and
-- expiry, and let connection privacy deletion remove it with the parent.
ALTER TABLE public.messaging_connections
  ADD COLUMN stage_operation_sha256 text
    CHECK (stage_operation_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN stage_recover_until timestamptz,
  ADD CONSTRAINT messaging_stage_recovery_window CHECK (
    (stage_operation_sha256 IS NULL AND stage_recover_until IS NULL)
    OR (stage_operation_sha256 IS NOT NULL
        AND stage_recover_until IS NOT NULL AND stage_recover_until > created_at
        AND isfinite(stage_recover_until))
  );

CREATE UNIQUE INDEX messaging_stage_operation_idx
  ON public.messaging_connections (tenant_id,stage_operation_sha256)
  WHERE stage_operation_sha256 IS NOT NULL;
