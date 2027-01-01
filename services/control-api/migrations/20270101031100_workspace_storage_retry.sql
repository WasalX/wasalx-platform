-- The operator and the worker must see the same completed erasure and suspension.
-- Never infer readiness from a blocked closure or from a request body.
CREATE FUNCTION app.workspace_storage_removal_eligible(closure public.workspace_closures)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, app, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenants tenant
    JOIN public.provisioning_operations operation ON operation.tenant_id=tenant.id
    JOIN public.privacy_requests deletion ON deletion.tenant_id=tenant.id AND deletion.id=closure.delete_request_id
    WHERE tenant.id=closure.tenant_id AND tenant.state='SUSPENDED'
      AND operation.action='SUSPEND' AND operation.status='SUSPENDED'
      AND deletion.request_type='DELETE' AND deletion.scope_type='TENANT'
      AND deletion.scope_value=tenant.id::text AND deletion.state='SUCCEEDED'
  );
$$;

CREATE FUNCTION app.workspace_closure_status(closure_value uuid,remove_storage boolean)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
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
      WHEN closure.state='STORAGE_REMOVAL_BLOCKED' THEN 'STORAGE_REMOVAL_BLOCKED'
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
      OR (closure.state='STORAGE_REMOVAL_BLOCKED' AND remove_storage IS TRUE
          AND app.workspace_storage_removal_eligible(closure)),
    'storage_removal_ready',remove_storage IS TRUE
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

CREATE FUNCTION app.operator_workspace_closure(
  tenant_value uuid,actor_subject text,audit_request_id text,remove_storage boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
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
    CASE WHEN closure_value IS NULL THEN NULL ELSE app.workspace_closure_status(closure_value,remove_storage) END);
END;
$$;

-- Old API replicas and idempotent close responses have no readiness signal.
CREATE OR REPLACE FUNCTION app.workspace_closure_status(closure_value uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$ SELECT app.workspace_closure_status(closure_value,false); $$;

CREATE OR REPLACE FUNCTION app.operator_workspace_closure(
  tenant_value uuid,actor_subject text,audit_request_id text
)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$ SELECT app.operator_workspace_closure(tenant_value,actor_subject,audit_request_id,false); $$;

-- Both callers lock the tenant and then its closure. Only the provisioning
-- worker may provide removal evidence and only a later pass can close it.
CREATE FUNCTION app.queue_workspace_storage_removal(
  closure public.workspace_closures,remove_storage boolean,request_label text
)
RETURNS public.workspace_closures
LANGUAGE plpgsql
SET search_path = pg_catalog, public, app, pg_temp
AS $$
BEGIN
  IF remove_storage IS NOT TRUE OR closure.state NOT IN ('STOPPING','STORAGE_REMOVAL_BLOCKED')
     OR NOT app.workspace_storage_removal_eligible(closure) THEN
    RAISE EXCEPTION 'workspace storage removal is blocked' USING ERRCODE='55000';
  END IF;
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
  RETURN closure;
END;
$$;

CREATE FUNCTION app.operator_change_workspace_closure(
  tenant_value uuid,action_value text,expected_version bigint,actor_subject text,audit_request_id text,
  remove_storage boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$
DECLARE closure public.workspace_closures%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value FOR UPDATE;
  SELECT * INTO closure FROM public.workspace_closures
   WHERE tenant_id=tenant_value AND state<>'CANCELLED' FOR UPDATE;
  IF closure.id IS NULL THEN
    RAISE EXCEPTION 'workspace closing not found' USING ERRCODE='P0002';
  END IF;
  IF closure.version IS DISTINCT FROM expected_version THEN
    RAISE EXCEPTION 'workspace closing version conflict' USING ERRCODE='40001';
  END IF;
  IF action_value='RETRY' AND closure.state='STORAGE_REMOVAL_BLOCKED' THEN
    closure:=app.queue_workspace_storage_removal(closure,remove_storage,'workspace-closure:'||closure.id::text);
    PERFORM app.audit_workspace_closure(closure,'workspace.closing_retried',actor_subject,audit_request_id);
    RETURN jsonb_build_object('closure',app.workspace_closure_status(closure.id,remove_storage));
  END IF;
  -- Retain the existing privacy retry and cancellation contracts.
  RETURN app.operator_change_workspace_closure(tenant_value,action_value,expected_version,actor_subject,audit_request_id);
END;
$$;

REVOKE ALL ON FUNCTION app.workspace_storage_removal_eligible(public.workspace_closures),
  app.workspace_closure_status(uuid,boolean),
  app.queue_workspace_storage_removal(public.workspace_closures,boolean,text),
  app.operator_workspace_closure(uuid,text,text,boolean),
  app.operator_change_workspace_closure(uuid,text,bigint,text,text,boolean)
  FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.operator_workspace_closure(uuid,text,text,boolean),
  app.operator_change_workspace_closure(uuid,text,bigint,text,text,boolean)
  TO wasalx_platform_operations_client;

-- Keep the normal batch and proof checks, sharing only the enqueue transition.
CREATE OR REPLACE FUNCTION app.advance_workspace_closures(batch_limit integer,remove_storage boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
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
        -- Production readiness is deliberately fail-closed. Provider resources remain until removal is enabled.
        UPDATE public.workspace_closures SET state='STORAGE_REMOVAL_BLOCKED',version=version+1,updated_at=now()
         WHERE id=closure.id RETURNING * INTO closure;
        PERFORM app.audit_workspace_closure(closure,'workspace.storage_removal_blocked',NULL,request_label);

      ELSIF closure.state IN ('STOPPING','STORAGE_REMOVAL_BLOCKED') AND tenant_state='SUSPENDED' AND remove_storage THEN
        closure:=app.queue_workspace_storage_removal(closure,remove_storage,request_label);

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
