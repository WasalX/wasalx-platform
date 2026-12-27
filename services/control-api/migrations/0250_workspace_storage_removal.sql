-- The last step of closing a workspace: delete the stopped help desk's volumes,
-- database, files, search data, sign-in client and secrets. It starts only for
-- a workspace that was erased and turned off by its closing, and only when the
-- caller asks for it: without remove_storage a closing ends as it did before.

ALTER TABLE public.provisioning_operations
  DROP CONSTRAINT provisioning_operations_action_check,
  DROP CONSTRAINT provisioning_operations_status_check,
  DROP CONSTRAINT provisioning_operations_lease_check,
  DROP CONSTRAINT provisioning_operations_completion_check;
ALTER TABLE public.provisioning_operations
  ADD CONSTRAINT provisioning_operations_action_check
    CHECK (action IN ('PROVISION','SUSPEND','RESUME','REMOVE')),
  ADD CONSTRAINT provisioning_operations_status_check
    CHECK (status IN (
      'PENDING','RUNNING','FAILED_RETRYABLE','FAILED','COMPLETE',
      'SUSPEND_PENDING','SUSPENDING','SUSPENDED',
      'RESUME_PENDING','RESUMING',
      'REMOVE_PENDING','REMOVING','REMOVED'
    )),
  ADD CONSTRAINT provisioning_operations_lease_check
    CHECK (
      (status IN ('RUNNING','SUSPENDING','RESUMING','REMOVING') AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status NOT IN ('RUNNING','SUSPENDING','RESUMING','REMOVING') AND lease_id IS NULL AND lease_expires_at IS NULL)
    ),
  ADD CONSTRAINT provisioning_operations_completion_check
    CHECK (
      (status IN ('COMPLETE','SUSPENDED','REMOVED') AND completed_at IS NOT NULL)
      OR (status NOT IN ('COMPLETE','SUSPENDED','REMOVED') AND completed_at IS NULL)
    );
DROP INDEX public.provisioning_operations_claim_idx;
CREATE INDEX provisioning_operations_claim_idx
  ON public.provisioning_operations (available_at,updated_at,tenant_id)
  WHERE status IN (
    'PENDING','FAILED_RETRYABLE','RUNNING','SUSPEND_PENDING','SUSPENDING',
    'RESUME_PENDING','RESUMING','REMOVE_PENDING','REMOVING'
  );

DO $$
DECLARE check_name text;
BEGIN
  FOR check_name IN SELECT conname FROM pg_constraint
    WHERE conrelid='public.workspace_closures'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%STOPPING%'
  LOOP
    EXECUTE format('ALTER TABLE public.workspace_closures DROP CONSTRAINT %I',check_name);
  END LOOP;
END;
$$;
ALTER TABLE public.workspace_closures
  ADD CONSTRAINT workspace_closures_state_check CHECK (
    state IN ('EXPORTING','GRACE','DELETING','STOPPING','REMOVING','CLOSED','CANCELLED')),
  ADD CONSTRAINT workspace_closures_delete_after_check CHECK (
    state NOT IN ('GRACE','DELETING','STOPPING','REMOVING','CLOSED') OR delete_after IS NOT NULL),
  ADD CONSTRAINT workspace_closures_delete_request_check CHECK (
    state NOT IN ('DELETING','STOPPING','REMOVING','CLOSED') OR delete_request_id IS NOT NULL);

CREATE OR REPLACE FUNCTION app.guard_closed_workspace_resume()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.workspace_closures
    WHERE tenant_id=NEW.tenant_id AND state IN ('STOPPING','REMOVING','CLOSED')) THEN
    RAISE EXCEPTION 'a closed workspace cannot be reactivated' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.enforce_provisioning_operation_boundary()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status='COMPLETE' AND NEW.action='SUSPEND' AND NEW.status='SUSPEND_PENDING' THEN
    NEW.operation_id:=gen_random_uuid();
  ELSIF OLD.status='SUSPENDED' AND NEW.action='RESUME' AND NEW.status='RESUME_PENDING' THEN
    NEW.operation_id:=gen_random_uuid();
  ELSIF OLD.status='SUSPENDED' AND NEW.action='REMOVE' AND NEW.status='REMOVE_PENDING' THEN
    NEW.operation_id:=gen_random_uuid();
  END IF;
  IF NEW.fencing_token>OLD.fencing_token
     AND NEW.status IN ('RUNNING','SUSPENDING','RESUMING','REMOVING')
     AND NEW.lease_id IS NOT NULL THEN
    NEW.lease_expires_at:=GREATEST(
      COALESCE(NEW.lease_expires_at,now()),
      now()+interval '180 seconds'
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.claim_tenant_provisioning_tasks(
  worker_lease uuid,
  claim_limit integer DEFAULT 5
)
RETURNS SETOF jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
BEGIN
  IF worker_lease IS NULL OR claim_limit NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'invalid provisioning claim' USING ERRCODE = '22023';
  END IF;
  UPDATE provisioning_operations
     SET status='FAILED',lease_id=NULL,lease_expires_at=NULL,
         error_code=COALESCE(error_code,'MAX_ATTEMPTS_EXHAUSTED'),
         error_detail=COALESCE(error_detail,'Tenant provisioning exhausted its retry limit.'),
         updated_at=now()
   WHERE attempts >= max_attempts
     AND (status IN ('PENDING','FAILED_RETRYABLE','SUSPEND_PENDING','RESUME_PENDING','REMOVE_PENDING')
       OR (status IN ('RUNNING','SUSPENDING','RESUMING','REMOVING') AND lease_expires_at < now()));

  RETURN QUERY
  WITH candidates AS (
    SELECT p.tenant_id
      FROM provisioning_operations p
      JOIN tenants t ON t.id=p.tenant_id
     WHERE p.attempts < p.max_attempts
       AND p.available_at <= now()
       AND (
         p.status IN ('PENDING','FAILED_RETRYABLE','SUSPEND_PENDING','RESUME_PENDING','REMOVE_PENDING')
         OR (p.status IN ('RUNNING','SUSPENDING','RESUMING','REMOVING') AND p.lease_expires_at < now())
       )
       AND ((p.action='PROVISION' AND t.state='PROVISIONING')
         OR (p.action='SUSPEND' AND t.state='ACTIVE')
         OR (p.action='RESUME' AND p.current_step='resume_prepare' AND t.state='SUSPENDED')
         OR (p.action='REMOVE' AND t.state='DELETING')
         OR (p.action='RESUME' AND p.current_step='resume_publish' AND t.state='ACTIVE'))
     ORDER BY p.available_at,p.updated_at,p.tenant_id
     FOR UPDATE OF p SKIP LOCKED
     LIMIT claim_limit
  ), claimed AS (
    UPDATE provisioning_operations p
       SET status=CASE p.action
             WHEN 'SUSPEND' THEN 'SUSPENDING'
             WHEN 'RESUME' THEN 'RESUMING'
             WHEN 'REMOVE' THEN 'REMOVING'
             ELSE 'RUNNING'
           END,
           lease_id=worker_lease,lease_expires_at=now()+interval '120 seconds',
           fencing_token=p.fencing_token+1,attempts=p.attempts+1,
           error_code=NULL,error_detail=NULL,updated_at=now()
      FROM candidates c
     WHERE p.tenant_id=c.tenant_id
    RETURNING p.*
  )
  SELECT jsonb_build_object(
    'operationId',p.operation_id,'zammadInstanceId',p.zammad_instance_id,
    'tenantId',p.tenant_id,'action',p.action,
    'status',p.status,'completedSteps',p.completed_steps,
    'currentStep',p.current_step,'stepResults',p.step_results,'spec',p.spec,
    'attempts',p.attempts,'maxAttempts',p.max_attempts,'fencingToken',p.fencing_token
  ) FROM claimed p;
END;
$$;

CREATE OR REPLACE FUNCTION app.operator_retry_tenant_provisioning(
  tenant_value uuid,
  request_key text,
  request_hash text,
  actor_subject text,
  audit_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE
  inserted_request uuid;
  existing_request provisioning_operator_requests%ROWTYPE;
  operation_value provisioning_operations%ROWTYPE;
  response_value jsonb;
BEGIN
  INSERT INTO provisioning_operator_requests
    (idempotency_key,request_sha256,action,tenant_id,actor_subject)
  VALUES (request_key,request_hash,'RETRY',tenant_value,actor_subject)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO inserted_request;
  IF inserted_request IS NULL THEN
    SELECT * INTO existing_request FROM provisioning_operator_requests WHERE idempotency_key=request_key;
    IF existing_request.action <> 'RETRY'
       OR existing_request.request_sha256 <> request_hash
       OR existing_request.actor_subject <> actor_subject THEN
      RAISE EXCEPTION 'idempotency key was already used for a different request' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_set(existing_request.response,'{duplicate}','true'::jsonb,true);
  END IF;

  SELECT * INTO operation_value FROM provisioning_operations
   WHERE tenant_id=tenant_value FOR UPDATE;
  IF operation_value.tenant_id IS NULL THEN
    RAISE EXCEPTION 'tenant provisioning operation not found' USING ERRCODE = 'P0002';
  END IF;
  IF operation_value.status NOT IN ('FAILED','FAILED_RETRYABLE') THEN
    RAISE EXCEPTION 'only failed provisioning can be retried' USING ERRCODE = '55000';
  END IF;
  UPDATE provisioning_operations
     SET status = CASE action
           WHEN 'SUSPEND' THEN 'SUSPEND_PENDING'
           WHEN 'RESUME' THEN 'RESUME_PENDING'
           WHEN 'REMOVE' THEN 'REMOVE_PENDING'
           ELSE 'PENDING'
         END,
         attempts=0,available_at=now(),lease_id=NULL,lease_expires_at=NULL,
         error_code=NULL,error_detail=NULL,completed_at=NULL,updated_at=now()
   WHERE tenant_id=tenant_value
   RETURNING * INTO operation_value;
  response_value := jsonb_build_object(
    'tenant_id',tenant_value,'operation_id',operation_value.operation_id,
    'status',operation_value.status,'duplicate',false
  );
  UPDATE provisioning_operator_requests SET response=response_value WHERE id=inserted_request;
  INSERT INTO audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
  VALUES
    (tenant_value,'PLATFORM_OPERATOR',actor_subject,'tenant.provisioning_retry_requested',
     'tenant',tenant_value::text,response_value,audit_request_id);
  RETURN response_value;
END;
$$;

CREATE OR REPLACE FUNCTION app.fail_tenant_provisioning_task(
  tenant_value uuid,
  worker_lease uuid,
  expected_fencing_token bigint,
  retryable boolean,
  failure_code text,
  failure_detail text,
  retry_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE affected integer;
BEGIN
  IF failure_code IS NULL OR length(failure_code) NOT BETWEEN 1 AND 100
     OR failure_detail IS NULL OR length(failure_detail) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid provisioning failure' USING ERRCODE = '22023';
  END IF;
  UPDATE provisioning_operations
     SET status=CASE WHEN retryable AND attempts<max_attempts THEN 'FAILED_RETRYABLE' ELSE 'FAILED' END,
         lease_id=NULL,lease_expires_at=NULL,error_code=failure_code,error_detail=failure_detail,
         available_at=CASE WHEN retryable AND attempts<max_attempts
           THEN COALESCE(retry_at,now()+interval '30 seconds') ELSE available_at END,
         updated_at=now()
   WHERE tenant_id=tenant_value AND status IN ('RUNNING','SUSPENDING','RESUMING','REMOVING')
     AND lease_id=worker_lease AND fencing_token=expected_fencing_token
     AND lease_expires_at>=now();
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected=1;
END;
$$;

CREATE FUNCTION app.complete_tenant_removal(
  tenant_value uuid,worker_lease uuid,expected_fencing_token bigint,result_value jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE removed_at timestamptz;
BEGIN
  IF jsonb_typeof(result_value) IS DISTINCT FROM 'object'
     OR result_value->'removed' IS DISTINCT FROM 'true'::jsonb
     OR result_value->'volumes_removed' IS DISTINCT FROM 'true'::jsonb
     OR result_value - ARRAY['removed','volumes_removed','removed_at']::text[] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'invalid removal result' USING ERRCODE='22023';
  END IF;
  BEGIN
    removed_at:=(result_value->>'removed_at')::timestamptz;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'invalid removal evidence timestamp' USING ERRCODE='22023';
  END;
  IF removed_at IS NULL OR removed_at<now()-interval '5 minutes' OR removed_at>now()+interval '1 minute' THEN
    RAISE EXCEPTION 'removal evidence is stale' USING ERRCODE='22023';
  END IF;
  UPDATE public.provisioning_operations
     SET status='REMOVED',current_step=NULL,step_results=jsonb_set(step_results,ARRAY['remove'],result_value,true),
         lease_id=NULL,lease_expires_at=NULL,error_code=NULL,error_detail=NULL,completed_at=now(),updated_at=now()
   WHERE tenant_id=tenant_value AND action='REMOVE' AND status='REMOVING'
     AND lease_id=worker_lease AND fencing_token=expected_fencing_token AND lease_expires_at>=now();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.zammad_instances SET state='REMOVED' WHERE tenant_id=tenant_value;
  RETURN true;
END;
$$;
ALTER FUNCTION app.complete_tenant_removal(uuid,uuid,bigint,jsonb) OWNER TO wasalx_provisioning_executor;
REVOKE ALL ON FUNCTION app.complete_tenant_removal(uuid,uuid,bigint,jsonb)
  FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.complete_tenant_removal(uuid,uuid,bigint,jsonb) TO wasalx_provisioning_client;

CREATE OR REPLACE FUNCTION app.workspace_closure_status(closure_value uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
  SELECT jsonb_build_object(
    'id',closure.id,'tenant_id',closure.tenant_id,'state',closure.state,'grace_days',closure.grace_days,
    'reason',closure.reason,'delete_after',closure.delete_after,'version',closure.version,
    'created_at',closure.created_at,'closed_at',closure.closed_at,
    'export_state',export.state,'export_ready_until',artifact.expires_at,
    'export_parts',COALESCE(parts.total,1),
    -- Downloaded means every part was.
    'export_downloaded_at',COALESCE(parts.downloaded_at,CASE WHEN parts.total IS NULL THEN artifact.downloaded_at END),'deletion_state',deletion.state,
    'attention',CASE
      WHEN closure.state IN ('CLOSED','CANCELLED') THEN NULL
      WHEN closure.state='EXPORTING' AND export.state='FAILED_TERMINAL' THEN
        CASE WHEN export.error_code IN ('EXPORT_SCOPE_TOO_LARGE','EXPORT_SIZE_INVALID')
          THEN 'EXPORT_TOO_LARGE' ELSE 'EXPORT_FAILED' END
      WHEN closure.state='DELETING' AND deletion.state='BLOCKED_LEGAL_HOLD' THEN 'LEGAL_HOLD'
      WHEN closure.state='DELETING' AND deletion.state='FAILED_TERMINAL' THEN 'DELETION_FAILED'
      WHEN closure.state='STOPPING' AND operation.status='FAILED' THEN 'STOP_FAILED'
      WHEN closure.state='REMOVING' AND operation.status='FAILED' THEN 'REMOVE_FAILED'
      WHEN ((closure.state='GRACE' AND closure.delete_after<=now())
        OR (closure.state='DELETING' AND deletion.state='SUCCEEDED')) AND EXISTS (
        SELECT 1 FROM public.privacy_legal_holds hold WHERE hold.tenant_id=closure.tenant_id
          AND hold.state='ACTIVE' AND (hold.expires_at IS NULL OR hold.expires_at>now())) THEN 'LEGAL_HOLD'
      WHEN closure.state IN ('EXPORTING','GRACE','DELETING') AND tenant.state<>'ACTIVE' THEN 'WORKSPACE_PAUSED'
    END,
    'storage_removal',COALESCE(operation.action='REMOVE',false),
    'can_cancel',closure.state IN ('EXPORTING','GRACE'),
    'can_retry',(closure.state='EXPORTING' AND export.state='FAILED_TERMINAL')
      OR (closure.state='DELETING' AND deletion.state IN ('FAILED_TERMINAL','BLOCKED_LEGAL_HOLD'))
  )
  FROM public.workspace_closures closure
  JOIN public.tenants tenant ON tenant.id=closure.tenant_id
  LEFT JOIN public.privacy_requests export
    ON export.tenant_id=closure.tenant_id AND export.id=closure.export_request_id
  LEFT JOIN public.privacy_export_artifacts artifact
    ON artifact.tenant_id=closure.tenant_id AND artifact.request_id=closure.export_request_id
  LEFT JOIN LATERAL (
    SELECT count(*) AS total,
      CASE WHEN bool_and(file.downloaded_at IS NOT NULL) THEN max(file.downloaded_at) END AS downloaded_at
      FROM public.privacy_export_parts latest
      JOIN public.privacy_export_parts part
        ON part.tenant_id=latest.tenant_id AND part.export_id=latest.export_id
      LEFT JOIN public.privacy_export_artifacts file
        ON file.tenant_id=part.tenant_id AND file.request_id=part.request_id
     WHERE latest.tenant_id=closure.tenant_id AND latest.request_id=closure.export_request_id
    HAVING count(*)>0
  ) parts ON true
  LEFT JOIN public.privacy_requests deletion
    ON deletion.tenant_id=closure.tenant_id AND deletion.id=closure.delete_request_id
  LEFT JOIN public.provisioning_operations operation ON operation.tenant_id=closure.tenant_id
  WHERE closure.id=closure_value;
$$;

CREATE FUNCTION app.advance_workspace_closures(batch_limit integer,remove_storage boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE
  candidate uuid;
  closure public.workspace_closures%ROWTYPE;
  previous_state text;
  tenant_state text;
  request_state text;
  suspend_key text;
  request_label text;
  advanced integer:=0;
  failed integer:=0;
  error_code text;
BEGIN
  IF batch_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid workspace closing batch' USING ERRCODE='22023';
  END IF;
  FOR candidate IN SELECT id FROM public.workspace_closures
    WHERE state NOT IN ('CLOSED','CANCELLED') AND (state<>'GRACE' OR delete_after<=now())
    ORDER BY updated_at LIMIT batch_limit
  LOOP
    BEGIN
      -- Same lock order as an operator's request: workspace, then its closing.
      SELECT tenant.state INTO tenant_state FROM public.tenants tenant
        JOIN public.workspace_closures current_closure ON current_closure.tenant_id=tenant.id
       WHERE current_closure.id=candidate FOR UPDATE OF tenant SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
      SELECT * INTO closure FROM public.workspace_closures WHERE id=candidate FOR UPDATE SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
      previous_state:=closure.state;
      request_label:='workspace-closure:'||closure.id::text;

      IF closure.state='EXPORTING' THEN
        SELECT state INTO request_state FROM public.privacy_requests
         WHERE tenant_id=closure.tenant_id AND id=closure.export_request_id;
        IF request_state='SUCCEEDED' THEN
          UPDATE public.privacy_export_artifacts SET expires_at=now()+make_interval(days=>closure.grace_days)
           WHERE tenant_id=closure.tenant_id AND request_id=closure.export_request_id AND expires_at>now();
          IF FOUND THEN
            UPDATE public.workspace_closures SET state='GRACE',version=version+1,updated_at=now(),
              delete_after=now()+make_interval(days=>closure.grace_days)
             WHERE id=closure.id RETURNING * INTO closure;
            PERFORM app.audit_workspace_closure(closure,'workspace.grace_period_started',NULL,request_label);
          ELSE
            -- The file expired before the grace period began, so make a new one.
            UPDATE public.workspace_closures SET version=version+1,updated_at=now(),
              export_request_id=app.queue_workspace_closure_privacy(closure,'EXPORT',
                request_label||':export:'||closure.version::text)
             WHERE id=closure.id RETURNING * INTO closure;
          END IF;
        END IF;

      ELSIF closure.state='GRACE' AND closure.delete_after<=now() AND tenant_state='ACTIVE'
        AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_holds hold
          WHERE hold.tenant_id=closure.tenant_id AND hold.state='ACTIVE'
            AND (hold.expires_at IS NULL OR hold.expires_at>now())) THEN
        UPDATE public.workspace_closures SET state='DELETING',version=version+1,updated_at=now(),
          delete_request_id=app.queue_workspace_closure_privacy(closure,'DELETE',
            request_label||':delete:'||closure.version::text)
         WHERE id=closure.id RETURNING * INTO closure;
        PERFORM app.audit_workspace_closure(closure,'workspace.deletion_started',NULL,request_label);

      ELSIF closure.state='DELETING' AND tenant_state='ACTIVE' THEN
        SELECT state INTO request_state FROM public.privacy_requests
         WHERE tenant_id=closure.tenant_id AND id=closure.delete_request_id;
        IF request_state='SUCCEEDED' THEN
          IF EXISTS (SELECT 1 FROM public.delivery_outbox delivery
            JOIN public.privacy_requests deletion ON deletion.tenant_id=delivery.tenant_id
             AND deletion.id=closure.delete_request_id
            WHERE delivery.tenant_id=closure.tenant_id AND delivery.created_at>deletion.created_at
              AND delivery.content_redacted_at IS NULL) THEN
            -- Staff wrote while the erasure ran: erase once more before turning it off.
            UPDATE public.workspace_closures SET version=version+1,updated_at=now(),
              delete_request_id=app.queue_workspace_closure_privacy(closure,'DELETE',
                request_label||':delete:'||closure.version::text)
             WHERE id=closure.id RETURNING * INTO closure;
          ELSIF NOT EXISTS (SELECT 1 FROM public.privacy_legal_holds hold
            WHERE hold.tenant_id=closure.tenant_id AND hold.state='ACTIVE'
              AND (hold.expires_at IS NULL OR hold.expires_at>now())) THEN
            -- Past this point nobody can sign in to lift a hold, so wait for it here.
            suspend_key:=request_label||':suspend';
            PERFORM app.operator_suspend_tenant(closure.tenant_id,suspend_key,
              encode(sha256(convert_to(suspend_key,'UTF8')),'hex'),closure.requested_by,
              'Workspace closed',request_label);
            UPDATE public.workspace_closures SET state='STOPPING',version=version+1,updated_at=now()
             WHERE id=closure.id RETURNING * INTO closure;
            PERFORM app.audit_workspace_closure(closure,'workspace.data_deleted',NULL,request_label);
          END IF;
        END IF;

      ELSIF closure.state='STOPPING' AND tenant_state='SUSPENDED' AND NOT remove_storage THEN
        -- DELETING ends metering and refuses reactivation; no staff can sign in.
        UPDATE public.tenants SET state='DELETING',updated_at=now() WHERE id=closure.tenant_id;
        UPDATE public.workspace_closures SET state='CLOSED',version=version+1,updated_at=now(),closed_at=now()
         WHERE id=closure.id RETURNING * INTO closure;
        PERFORM app.audit_workspace_closure(closure,'workspace.closed',NULL,request_label);

      ELSIF closure.state='STOPPING' AND tenant_state='SUSPENDED' THEN
        UPDATE public.tenants SET state='DELETING',updated_at=now() WHERE id=closure.tenant_id;
        UPDATE public.provisioning_operations
           SET action='REMOVE',status='REMOVE_PENDING',current_step=NULL,attempts=0,available_at=now(),
             error_code=NULL,error_detail=NULL,completed_at=NULL,updated_at=now()
         WHERE tenant_id=closure.tenant_id AND action='SUSPEND' AND status='SUSPENDED';
        IF NOT FOUND THEN
          RAISE EXCEPTION 'workspace was not turned off' USING ERRCODE='55000';
        END IF;
        UPDATE public.workspace_closures SET state='REMOVING',version=version+1,updated_at=now()
         WHERE id=closure.id RETURNING * INTO closure;
        PERFORM app.audit_workspace_closure(closure,'workspace.turned_off',NULL,request_label);

      ELSIF closure.state='REMOVING' AND EXISTS (SELECT 1 FROM public.provisioning_operations
        WHERE tenant_id=closure.tenant_id AND action='REMOVE' AND status='REMOVED') THEN
        UPDATE public.workspace_closures SET state='CLOSED',version=version+1,updated_at=now(),closed_at=now()
         WHERE id=closure.id RETURNING * INTO closure;
        PERFORM app.audit_workspace_closure(closure,'workspace.closed',NULL,request_label);
      END IF;

      IF closure.state<>previous_state THEN
        advanced:=advanced+1;
      ELSE
        -- Waiting closings go to the back, so they never starve the others.
        UPDATE public.workspace_closures SET updated_at=now() WHERE id=closure.id;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      failed:=failed+1;
      error_code:=SQLSTATE;
      UPDATE public.workspace_closures SET updated_at=now() WHERE id=candidate;
    END;
  END LOOP;
  RETURN jsonb_build_object('advanced',advanced,'failed',failed,'error_code',error_code);
END;
$$;

-- An API from before this migration calls this one, and removes nothing.
CREATE OR REPLACE FUNCTION app.advance_workspace_closures(batch_limit integer DEFAULT 20)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$ SELECT app.advance_workspace_closures(batch_limit,false); $$;
REVOKE ALL ON FUNCTION app.advance_workspace_closures(integer,boolean)
  FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.advance_workspace_closures(integer,boolean) TO wasalx_platform_operations_client;
