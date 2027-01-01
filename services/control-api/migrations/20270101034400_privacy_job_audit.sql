-- The claim function also finalizes expired last attempts without a worker callback.
-- Preserve its grants and claim semantics. Historical audit entries stay append-only.
CREATE OR REPLACE FUNCTION app.claim_privacy_jobs(
  worker_lease uuid,
  claim_limit integer DEFAULT 10
)
RETURNS SETOF privacy_jobs
LANGUAGE plpgsql
AS $$
DECLARE
  exhausted record;
  correlation_id text;
  exhaustion_code CONSTANT text := 'PRIVACY_ATTEMPTS_EXHAUSTED';
BEGIN
  IF worker_lease IS NULL OR claim_limit NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'invalid privacy claim' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('privacy:'||app.current_tenant_id()::text,0));

  FOR exhausted IN
    UPDATE privacy_jobs job
       SET state='FAILED_TERMINAL',lease_id=NULL,lease_expires_at=NULL,
           error_code=exhaustion_code,
           safe_error='Privacy processing exhausted its retry limit.',
           completed_at=now(),updated_at=now()
     WHERE job.tenant_id=app.current_tenant_id() AND job.attempts>=job.max_attempts
       AND (
         job.state IN ('QUEUED','FAILED_RETRYABLE')
         OR (job.state='RUNNING' AND job.lease_expires_at<now())
       )
    RETURNING job.id,job.request_id
  LOOP
    IF exhausted.request_id IS NOT NULL THEN
      UPDATE privacy_requests SET state='FAILED_TERMINAL',
             error_code=exhaustion_code,
             safe_error='Privacy processing exhausted its retry limit.',
             completed_at=now(),updated_at=now()
       WHERE tenant_id=app.current_tenant_id() AND id=exhausted.request_id;
    END IF;
    correlation_id:='privacy:'||exhausted.id::text||':exhausted';
    INSERT INTO audit_events
      (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id,
       trace_id,outcome,failure_code,event_source)
    VALUES (app.current_tenant_id(),'SYSTEM','privacy-worker','privacy.job_failed',
      'privacy_job',exhausted.id::text,
      jsonb_build_object('code',exhaustion_code,'retryable',false),
      correlation_id,correlation_id,'FAILED',exhaustion_code,'connector_worker');
  END LOOP;

  RETURN QUERY
  WITH candidates AS (
    SELECT job.id
      FROM privacy_jobs job
     WHERE job.tenant_id=app.current_tenant_id()
       AND job.attempts<job.max_attempts
       AND (
         (job.state IN ('QUEUED','FAILED_RETRYABLE') AND job.available_at<=now())
         OR (job.state='RUNNING' AND job.lease_expires_at<now())
       )
       AND NOT EXISTS (
         SELECT 1 FROM privacy_jobs active
          WHERE active.tenant_id=job.tenant_id AND active.id<>job.id
            AND active.state='RUNNING' AND active.lease_expires_at>=now()
       )
     ORDER BY job.available_at,job.created_at,job.id
     FOR UPDATE SKIP LOCKED
     LIMIT 1
  )
  UPDATE privacy_jobs job
     SET state='RUNNING',attempts=job.attempts+1,lease_id=worker_lease,
         lease_expires_at=now()+interval '15 minutes',fencing_token=job.fencing_token+1,
         error_code=NULL,safe_error=NULL,updated_at=now()
    FROM candidates
   WHERE job.id=candidates.id
  RETURNING job.*;
END;
$$;
