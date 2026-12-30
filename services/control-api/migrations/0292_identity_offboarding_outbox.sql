-- Membership changes commit before any identity-provider side effect. The
-- worker drains this outbox after commit and retries bounded, idempotent
-- Keycloak disable/logout calls without exposing another tenant's jobs.
CREATE TABLE identity_offboarding_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 320 AND subject !~ '[[:cntrl:]]'),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_by uuid NOT NULL REFERENCES users(id),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 255 AND request_id !~ '[[:cntrl:]]'),
  state text NOT NULL DEFAULT 'QUEUED' CHECK (
    state IN ('QUEUED','RUNNING','FAILED_RETRYABLE','SUCCEEDED','FAILED_TERMINAL','CANCELLED')
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 20),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_expires_at timestamptz,
  fencing_token bigint NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  error_code text CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 100),
  safe_error text CHECK (safe_error IS NULL OR length(safe_error) BETWEEN 1 AND 500),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject),
  CHECK (
    (state='RUNNING' AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (state<>'RUNNING' AND lease_id IS NULL AND lease_expires_at IS NULL)
  ),
  CHECK (
    (state IN ('SUCCEEDED','FAILED_TERMINAL','CANCELLED') AND completed_at IS NOT NULL)
    OR (state IN ('QUEUED','RUNNING','FAILED_RETRYABLE') AND completed_at IS NULL)
  )
);

ALTER TABLE identity_offboarding_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_offboarding_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity_offboarding_jobs
  USING (tenant_id=app.current_tenant_id())
  WITH CHECK (tenant_id=app.current_tenant_id());

CREATE INDEX identity_offboarding_jobs_claim_idx
  ON identity_offboarding_jobs (available_at,created_at)
  WHERE state IN ('QUEUED','FAILED_RETRYABLE','RUNNING');

GRANT SELECT,INSERT,UPDATE ON identity_offboarding_jobs TO wasalx_app;

CREATE OR REPLACE FUNCTION app.claim_identity_offboarding_jobs(
  worker_lease uuid,
  claim_limit integer DEFAULT 25
)
RETURNS TABLE (
  task_id uuid,
  tenant_id uuid,
  subject text,
  user_id uuid,
  requested_by uuid,
  request_id text,
  attempts integer,
  max_attempts integer,
  fencing_token bigint
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
BEGIN
  IF worker_lease IS NULL OR claim_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid identity offboarding claim' USING ERRCODE='22023';
  END IF;

  UPDATE identity_offboarding_jobs AS exhausted
     SET state='FAILED_TERMINAL',lease_id=NULL,lease_expires_at=NULL,
         error_code=COALESCE(exhausted.error_code,'MAX_ATTEMPTS_EXHAUSTED'),
         safe_error=COALESCE(exhausted.safe_error,'Identity offboarding exhausted its retry limit.'),
         completed_at=now(),updated_at=now()
   WHERE exhausted.attempts>=exhausted.max_attempts
     AND (exhausted.state IN ('QUEUED','FAILED_RETRYABLE')
       OR (exhausted.state='RUNNING' AND exhausted.lease_expires_at<now()));

  RETURN QUERY
  UPDATE identity_offboarding_jobs AS job
     SET state='RUNNING',lease_id=worker_lease,lease_expires_at=now()+interval '60 seconds',
         fencing_token=job.fencing_token+1,attempts=job.attempts+1,
         error_code=NULL,safe_error=NULL,updated_at=now()
   WHERE job.id IN (
     SELECT candidate.id FROM identity_offboarding_jobs AS candidate
      WHERE candidate.attempts<candidate.max_attempts
        AND ((candidate.state IN ('QUEUED','FAILED_RETRYABLE') AND candidate.available_at<=now())
          OR (candidate.state='RUNNING' AND candidate.lease_expires_at<now()))
      ORDER BY candidate.available_at,candidate.created_at,candidate.id
      FOR UPDATE SKIP LOCKED LIMIT claim_limit
   )
   RETURNING job.id,job.tenant_id,job.subject,job.user_id,job.requested_by,job.request_id,
             job.attempts,job.max_attempts,job.fencing_token;
END;
$$;

CREATE OR REPLACE FUNCTION app.fail_identity_offboarding_job(
  task_id_value uuid,
  worker_lease uuid,
  expected_fencing_token bigint,
  retryable boolean,
  failure_code text,
  failure_message text,
  retry_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
DECLARE affected integer;
BEGIN
  IF failure_code IS NULL OR length(failure_code) NOT BETWEEN 1 AND 100
     OR failure_message IS NULL OR length(failure_message) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'identity offboarding failure is invalid' USING ERRCODE='22023';
  END IF;
  UPDATE identity_offboarding_jobs
     SET state=CASE WHEN retryable AND attempts<max_attempts THEN 'FAILED_RETRYABLE' ELSE 'FAILED_TERMINAL' END,
         available_at=CASE WHEN retryable AND attempts<max_attempts THEN COALESCE(retry_at,now()+interval '30 seconds') ELSE available_at END,
         lease_id=NULL,lease_expires_at=NULL,error_code=failure_code,safe_error=failure_message,
         completed_at=CASE WHEN retryable AND attempts<max_attempts THEN NULL ELSE now() END,updated_at=now()
   WHERE id=task_id_value AND state='RUNNING' AND lease_id=worker_lease
     AND fencing_token=expected_fencing_token AND lease_expires_at>=now();
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected=1;
END;
$$;

REVOKE ALL ON FUNCTION app.claim_identity_offboarding_jobs(uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.fail_identity_offboarding_job(uuid,uuid,bigint,boolean,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_identity_offboarding_jobs(uuid,integer) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.fail_identity_offboarding_job(uuid,uuid,bigint,boolean,text,text,timestamptz) TO wasalx_app;
