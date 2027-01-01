-- Membership removal and identity-provider offboarding are separate systems.
-- Persist the intent in the membership transaction and let the worker apply it
-- after commit so a database rollback can never leave Keycloak changed alone.
CREATE TABLE identity_offboarding_jobs (
  subject text PRIMARY KEY CHECK (length(subject) BETWEEN 1 AND 320 AND subject !~ '[[:cntrl:]]'),
  user_id uuid NOT NULL REFERENCES users(id),
  state text NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING','PROCESSING','SUCCEEDED','FAILED_RETRYABLE')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error_code text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX identity_offboarding_jobs_due_idx
  ON identity_offboarding_jobs (available_at, subject)
  WHERE state IN ('PENDING','FAILED_RETRYABLE');

GRANT SELECT, INSERT, UPDATE ON identity_offboarding_jobs TO wasalx_app;

