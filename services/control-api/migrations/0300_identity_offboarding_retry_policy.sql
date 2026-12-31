-- Bound identity-provider offboarding retries and retain terminal failures for reconciliation.
ALTER TABLE identity_offboarding_jobs
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 8;

-- Existing installations may already have consumed more than the new default.
-- Preserve their current progress while making every future job bounded.
UPDATE identity_offboarding_jobs
   SET max_attempts=GREATEST(max_attempts,attempts);

ALTER TABLE identity_offboarding_jobs
  ADD CONSTRAINT identity_offboarding_jobs_max_attempts_check
    CHECK (max_attempts >= 1),
  ADD CONSTRAINT identity_offboarding_jobs_attempt_limit_check
    CHECK (attempts <= max_attempts);

ALTER TABLE identity_offboarding_jobs
  DROP CONSTRAINT identity_offboarding_jobs_state_check;

ALTER TABLE identity_offboarding_jobs
  ADD CONSTRAINT identity_offboarding_jobs_state_check
    CHECK (state IN ('PENDING','PROCESSING','SUCCEEDED','FAILED_RETRYABLE','FAILED_TERMINAL'));
