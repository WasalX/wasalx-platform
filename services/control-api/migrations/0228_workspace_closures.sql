-- Closing a workspace: export its data, wait out a grace period that can be
-- cancelled, erase the data through the existing privacy deletion, then turn the
-- workspace off through the existing suspension. Nothing is erased before a
-- finished export has been available for the whole grace period.

CREATE TABLE public.workspace_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'EXPORTING' CHECK (
    state IN ('EXPORTING','GRACE','DELETING','STOPPING','CLOSED','CANCELLED')
  ),
  grace_days integer NOT NULL CHECK (grace_days BETWEEN 7 AND 90),
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
  idempotency_key text NOT NULL UNIQUE CHECK (
    length(idempotency_key) BETWEEN 1 AND 255 AND idempotency_key !~ '[[:cntrl:]]'
  ),
  requested_by text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 255),
  export_request_id uuid,
  delete_request_id uuid,
  delete_after timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (tenant_id,id),
  CHECK (state NOT IN ('GRACE','DELETING','STOPPING','CLOSED') OR delete_after IS NOT NULL),
  CHECK (state NOT IN ('DELETING','STOPPING','CLOSED') OR delete_request_id IS NOT NULL)
);
CREATE UNIQUE INDEX workspace_closures_current_idx
  ON public.workspace_closures (tenant_id) WHERE state<>'CANCELLED';
CREATE INDEX workspace_closures_progress_idx
  ON public.workspace_closures (updated_at) WHERE state NOT IN ('CLOSED','CANCELLED');

ALTER TABLE public.workspace_closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_closures FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.workspace_closures
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
REVOKE ALL ON public.workspace_closures FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT SELECT (tenant_id,state) ON public.workspace_closures TO wasalx_tenant_admin_writer;

-- An operator is not a workspace member, so their requests name them separately.
ALTER TABLE public.privacy_requests
  ALTER COLUMN requested_by DROP NOT NULL,
  ADD COLUMN requested_by_operator text CHECK (
    requested_by_operator IS NULL OR length(requested_by_operator) BETWEEN 1 AND 255
  ),
  ADD CONSTRAINT privacy_requests_requester_check
    CHECK (num_nonnulls(requested_by,requested_by_operator)=1) NOT VALID;
ALTER TABLE public.privacy_requests VALIDATE CONSTRAINT privacy_requests_requester_check;

-- Once erasure starts, no new messages are admitted. The check runs after the
-- tenant row lock, so an admission that waited for the switch sees it.
CREATE OR REPLACE FUNCTION app.lock_current_active_tenant_for_event_admission()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
BEGIN
  PERFORM 1 FROM public.tenants tenant
   WHERE tenant.id=app.current_tenant_id() AND tenant.state='ACTIVE'
   FOR SHARE OF tenant;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN NOT EXISTS (SELECT 1 FROM public.workspace_closures closure
    WHERE closure.tenant_id=app.current_tenant_id()
      AND closure.state IN ('DELETING','STOPPING','CLOSED'));
END;
$$;

CREATE FUNCTION app.guard_closed_workspace_resume()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.workspace_closures
    WHERE tenant_id=NEW.tenant_id AND state IN ('STOPPING','CLOSED')) THEN
    RAISE EXCEPTION 'a closed workspace cannot be reactivated' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.guard_closed_workspace_resume() FROM PUBLIC;
CREATE TRIGGER provisioning_operations_closed_workspace
BEFORE UPDATE OF action ON public.provisioning_operations
FOR EACH ROW WHEN (NEW.action='RESUME' AND OLD.action<>'RESUME')
EXECUTE FUNCTION app.guard_closed_workspace_resume();

CREATE FUNCTION app.audit_workspace_closure(
  closure public.workspace_closures,action_value text,operator_value text,request_value text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (COALESCE(operator_value,'system:workspace-closure'),action_value,'workspace',closure.tenant_id::text,
    jsonb_build_object('closure_id',closure.id,'state',closure.state,'grace_days',closure.grace_days,
      'delete_after',closure.delete_after),request_value);
  INSERT INTO public.audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
  VALUES (closure.tenant_id,CASE WHEN operator_value IS NULL THEN 'SYSTEM' ELSE 'PLATFORM_OPERATOR' END,
    COALESCE(operator_value,'workspace-closure'),action_value,'workspace',closure.tenant_id::text,
    jsonb_build_object('closure_id',closure.id,'state',closure.state,'grace_days',closure.grace_days,
      'delete_after',closure.delete_after),request_value);
$$;

CREATE FUNCTION app.queue_workspace_closure_privacy(
  closure public.workspace_closures,type_value text,key_value text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE request_value uuid; disposition_value text;
BEGIN
  disposition_value:=CASE type_value WHEN 'EXPORT' THEN 'EXPORT_ONLY' ELSE 'DELETE_TICKETS' END;
  PERFORM pg_advisory_xact_lock(hashtextextended('privacy:'||closure.tenant_id::text,0));
  INSERT INTO public.privacy_requests (tenant_id,request_type,scope_type,scope_value,scope_sha256,
    disposition,idempotency_key,request_sha256,requested_by_operator)
  VALUES (closure.tenant_id,type_value,'TENANT',closure.tenant_id::text,
    encode(sha256(convert_to('TENANT','UTF8')||'\x00'::bytea||convert_to(closure.tenant_id::text,'UTF8')),'hex'),
    disposition_value,key_value,encode(sha256(convert_to(key_value,'UTF8')),'hex'),closure.requested_by)
  RETURNING id INTO request_value;
  INSERT INTO public.privacy_jobs (tenant_id,request_id,job_type,scope_type,scope_value,disposition,idempotency_key)
  VALUES (closure.tenant_id,request_value,type_value,'TENANT',closure.tenant_id::text,
    disposition_value,'request:'||request_value::text);
  RETURN request_value;
END;
$$;

-- What the console shows. Error codes only: no message content, file or secret.
CREATE FUNCTION app.workspace_closure_status(closure_value uuid)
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
    'export_downloaded_at',artifact.downloaded_at,'deletion_state',deletion.state,
    'attention',CASE
      WHEN closure.state IN ('CLOSED','CANCELLED') THEN NULL
      WHEN closure.state='EXPORTING' AND export.state='FAILED_TERMINAL' THEN
        CASE WHEN export.error_code IN ('EXPORT_SCOPE_TOO_LARGE','EXPORT_SIZE_INVALID')
          THEN 'EXPORT_TOO_LARGE' ELSE 'EXPORT_FAILED' END
      WHEN closure.state='DELETING' AND deletion.state='BLOCKED_LEGAL_HOLD' THEN 'LEGAL_HOLD'
      WHEN closure.state='DELETING' AND deletion.state='FAILED_TERMINAL' THEN 'DELETION_FAILED'
      WHEN closure.state='STOPPING' AND operation.status='FAILED' THEN 'STOP_FAILED'
      WHEN closure.state='GRACE' AND closure.delete_after<=now() AND EXISTS (
        SELECT 1 FROM public.privacy_legal_holds hold WHERE hold.tenant_id=closure.tenant_id
          AND hold.state='ACTIVE' AND (hold.expires_at IS NULL OR hold.expires_at>now())) THEN 'LEGAL_HOLD'
      WHEN closure.state IN ('EXPORTING','GRACE','DELETING') AND tenant.state<>'ACTIVE' THEN 'WORKSPACE_PAUSED'
    END,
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
  LEFT JOIN public.privacy_requests deletion
    ON deletion.tenant_id=closure.tenant_id AND deletion.id=closure.delete_request_id
  LEFT JOIN public.provisioning_operations operation ON operation.tenant_id=closure.tenant_id
  WHERE closure.id=closure_value;
$$;

CREATE FUNCTION app.operator_workspace_closure(
  tenant_value uuid,actor_subject text,audit_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE closure_value uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id=tenant_value) THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE='P0002';
  END IF;
  SELECT id INTO closure_value FROM public.workspace_closures
   WHERE tenant_id=tenant_value AND state<>'CANCELLED';
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,request_id)
  VALUES (actor_subject,'workspace.closing_inspected','workspace',tenant_value::text,audit_request_id);
  RETURN jsonb_build_object('closure',
    CASE WHEN closure_value IS NULL THEN NULL ELSE app.workspace_closure_status(closure_value) END);
END;
$$;

CREATE FUNCTION app.operator_close_workspace(
  tenant_value uuid,confirmation_value text,grace_days_value integer,reason_value text,
  key_value text,actor_subject text,audit_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE tenant_row public.tenants%ROWTYPE; closure public.workspace_closures%ROWTYPE;
BEGIN
  SELECT * INTO tenant_row FROM public.tenants WHERE id=tenant_value FOR UPDATE;
  IF tenant_row.id IS NULL THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE='P0002';
  END IF;
  SELECT * INTO closure FROM public.workspace_closures WHERE idempotency_key=key_value;
  IF closure.id IS NOT NULL THEN
    IF closure.tenant_id<>tenant_value OR closure.requested_by<>actor_subject
       OR closure.grace_days<>grace_days_value OR closure.reason<>reason_value THEN
      RAISE EXCEPTION 'idempotency key was already used for a different request' USING ERRCODE='23505';
    END IF;
    RETURN jsonb_build_object('closure',app.workspace_closure_status(closure.id));
  END IF;
  IF confirmation_value IS DISTINCT FROM tenant_row.slug THEN
    RAISE EXCEPTION 'workspace confirmation does not match' USING ERRCODE='22023';
  END IF;
  -- The export and the erasure both need the running help desk.
  IF tenant_row.state<>'ACTIVE' OR NOT EXISTS (SELECT 1 FROM public.provisioning_operations
    WHERE tenant_id=tenant_value AND status='COMPLETE') THEN
    RAISE EXCEPTION 'only an active, completely provisioned workspace can be closed' USING ERRCODE='55000';
  END IF;
  -- The current-closure unique index refuses a second closing.
  INSERT INTO public.workspace_closures (tenant_id,grace_days,reason,idempotency_key,requested_by)
  VALUES (tenant_value,grace_days_value,reason_value,key_value,actor_subject)
  RETURNING * INTO closure;
  UPDATE public.workspace_closures SET export_request_id=app.queue_workspace_closure_privacy(
    closure,'EXPORT','workspace-closure:'||closure.id::text||':export')
   WHERE id=closure.id RETURNING * INTO closure;
  PERFORM app.audit_workspace_closure(closure,'workspace.closing_requested',actor_subject,audit_request_id);
  RETURN jsonb_build_object('closure',app.workspace_closure_status(closure.id));
END;
$$;

CREATE FUNCTION app.operator_change_workspace_closure(
  tenant_value uuid,action_value text,expected_version bigint,actor_subject text,audit_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE closure public.workspace_closures%ROWTYPE; request_value uuid;
BEGIN
  SELECT * INTO closure FROM public.workspace_closures
   WHERE tenant_id=tenant_value AND state<>'CANCELLED' FOR UPDATE;
  IF closure.id IS NULL THEN
    RAISE EXCEPTION 'workspace closing not found' USING ERRCODE='P0002';
  END IF;
  IF closure.version<>expected_version THEN
    RAISE EXCEPTION 'workspace closing version conflict' USING ERRCODE='40001';
  END IF;
  IF action_value='CANCEL' THEN
    IF closure.state NOT IN ('EXPORTING','GRACE') THEN
      RAISE EXCEPTION 'workspace data is already being deleted' USING ERRCODE='55000';
    END IF;
    UPDATE public.workspace_closures SET state='CANCELLED',version=version+1,updated_at=now()
     WHERE id=closure.id RETURNING * INTO closure;
    -- The export returns to the workspace's own lifetime.
    UPDATE public.privacy_export_artifacts artifact
       SET expires_at=LEAST(artifact.expires_at,now()+make_interval(hours=>policy.export_ttl_hours))
      FROM public.retention_policies policy
     WHERE policy.tenant_id=artifact.tenant_id AND artifact.tenant_id=closure.tenant_id
       AND artifact.request_id=closure.export_request_id;
    PERFORM app.audit_workspace_closure(closure,'workspace.closing_cancelled',actor_subject,audit_request_id);
  ELSIF action_value='RETRY' THEN
    request_value:=CASE closure.state WHEN 'EXPORTING' THEN closure.export_request_id
      WHEN 'DELETING' THEN closure.delete_request_id END;
    PERFORM pg_advisory_xact_lock(hashtextextended('privacy:'||tenant_value::text,0));
    UPDATE public.privacy_requests
       SET state='QUEUED',error_code=NULL,safe_error=NULL,completed_at=NULL,updated_at=now()
     WHERE tenant_id=tenant_value AND id=request_value AND state IN ('FAILED_TERMINAL','BLOCKED_LEGAL_HOLD');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'workspace closing has no failed step' USING ERRCODE='55000';
    END IF;
    UPDATE public.privacy_jobs
       SET state='QUEUED',available_at=now(),lease_id=NULL,lease_expires_at=NULL,error_code=NULL,
         safe_error=NULL,completed_at=NULL,attempts=0,updated_at=now()
     WHERE tenant_id=tenant_value AND request_id=request_value;
    UPDATE public.workspace_closures SET version=version+1,updated_at=now()
     WHERE id=closure.id RETURNING * INTO closure;
    PERFORM app.audit_workspace_closure(closure,'workspace.closing_retried',actor_subject,audit_request_id);
  ELSE
    RAISE EXCEPTION 'invalid workspace closing action' USING ERRCODE='22023';
  END IF;
  RETURN jsonb_build_object('closure',app.workspace_closure_status(closure.id));
END;
$$;

-- One pass over every closing in progress. Replicas may call it together: each
-- closing is locked, and a failure leaves only that closing where it was.
CREATE FUNCTION app.advance_workspace_closures(batch_limit integer DEFAULT 20)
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
          ELSE
            suspend_key:=request_label||':suspend';
            PERFORM app.operator_suspend_tenant(closure.tenant_id,suspend_key,
              encode(sha256(convert_to(suspend_key,'UTF8')),'hex'),closure.requested_by,
              'Workspace closed',request_label);
            UPDATE public.workspace_closures SET state='STOPPING',version=version+1,updated_at=now()
             WHERE id=closure.id RETURNING * INTO closure;
            PERFORM app.audit_workspace_closure(closure,'workspace.data_deleted',NULL,request_label);
          END IF;
        END IF;

      ELSIF closure.state='STOPPING' AND tenant_state='SUSPENDED' THEN
        -- DELETING ends metering and refuses reactivation; no staff can sign in.
        UPDATE public.tenants SET state='DELETING',updated_at=now() WHERE id=closure.tenant_id;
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

REVOKE ALL ON FUNCTION app.audit_workspace_closure(public.workspace_closures,text,text,text),
  app.queue_workspace_closure_privacy(public.workspace_closures,text,text),
  app.workspace_closure_status(uuid),
  app.operator_workspace_closure(uuid,text,text),
  app.operator_close_workspace(uuid,text,integer,text,text,text,text),
  app.operator_change_workspace_closure(uuid,text,bigint,text,text),
  app.advance_workspace_closures(integer)
  FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.operator_workspace_closure(uuid,text,text),
  app.operator_close_workspace(uuid,text,integer,text,text,text,text),
  app.operator_change_workspace_closure(uuid,text,bigint,text,text),
  app.advance_workspace_closures(integer)
  TO wasalx_platform_operations_client;
