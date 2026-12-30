-- Tenant lifecycle admission and fail-closed workspace removal.
-- Access requests are platform-scoped and never expose tenant rows directly.
ALTER TABLE public.access_requests
  DROP CONSTRAINT access_requests_state_check,
  ADD CONSTRAINT access_requests_state_check CHECK (state IN ('PENDING','CONTACTED','APPROVING','ACCEPTED','DECLINED'));
ALTER TABLE public.access_requests ALTER COLUMN state SET DEFAULT 'PENDING';
UPDATE public.access_requests SET state='PENDING' WHERE state='NEW';
ALTER TABLE public.access_requests
  ADD COLUMN tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  ADD COLUMN decision_key text,
  ADD COLUMN decision_sha256 text;
ALTER TABLE public.access_requests
  ADD CONSTRAINT access_requests_decision_key_check CHECK (decision_key IS NULL OR (length(decision_key) BETWEEN 1 AND 255 AND decision_key !~ '[[:cntrl:]]')),
  ADD CONSTRAINT access_requests_decision_sha_check CHECK (decision_sha256 IS NULL OR decision_sha256 ~ '^[0-9a-f]{64}$');
CREATE UNIQUE INDEX access_requests_tenant_unique ON public.access_requests(tenant_id) WHERE tenant_id IS NOT NULL;

CREATE OR REPLACE FUNCTION app.operator_get_access_request(
  request_value uuid, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  SELECT jsonb_build_object(
    'id',id,'full_name',full_name,'email',email,'organization',organization,
    'team_size',team_size,'message',message,'locale',locale,'state',state,
    'version',version,'received_at',received_at,'tenant_id',tenant_id,
    'decision_key',decision_key
  ) INTO result FROM public.access_requests WHERE id=request_value;
  IF result IS NULL THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.viewed','access_request',request_value::text,'{}'::jsonb,audit_request_id);
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION app.operator_begin_access_request_approval(
  request_value uuid, expected_version bigint, decision_key_value text, decision_sha256_value text,
  actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE current public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO current FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  IF current.state='ACCEPTED' AND current.decision_key=decision_key_value AND current.decision_sha256=decision_sha256_value THEN
    RETURN jsonb_build_object('id',current.id,'state',current.state,'version',current.version,'tenant_id',current.tenant_id,'duplicate',true);
  END IF;
  IF current.state='APPROVING' AND current.decision_key=decision_key_value AND current.decision_sha256=decision_sha256_value THEN
    RETURN jsonb_build_object('id',current.id,'state',current.state,'version',current.version,'tenant_id',current.tenant_id,'duplicate',true);
  END IF;
  IF current.state NOT IN ('PENDING','CONTACTED') OR current.version<>expected_version THEN
    RAISE EXCEPTION 'Access request changed or is no longer pending' USING ERRCODE='40001';
  END IF;
  UPDATE public.access_requests SET state='APPROVING',version=version+1,decision_key=decision_key_value,decision_sha256=decision_sha256_value
   WHERE id=request_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.approval_started','access_request',request_value::text,
    jsonb_build_object('from',current.state,'to','APPROVING','version',expected_version+1),audit_request_id);
  RETURN jsonb_build_object('id',request_value,'state','APPROVING','version',expected_version+1,'tenant_id',NULL,'duplicate',false);
END;
$$;

CREATE OR REPLACE FUNCTION app.operator_complete_access_request_approval(
  request_value uuid, decision_key_value text, tenant_value uuid, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE current public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO current FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  IF current.state='ACCEPTED' AND current.decision_key=decision_key_value AND current.tenant_id=tenant_value THEN
    RETURN jsonb_build_object('id',current.id,'state',current.state,'version',current.version,'tenant_id',current.tenant_id,'duplicate',true);
  END IF;
  IF current.state<>'APPROVING' OR current.decision_key<>decision_key_value THEN
    RAISE EXCEPTION 'Access request approval is unavailable' USING ERRCODE='40001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id=tenant_value) THEN
    RAISE EXCEPTION 'Provisioned tenant is unavailable' USING ERRCODE='P0002';
  END IF;
  UPDATE public.access_requests SET state='ACCEPTED',version=version+1,tenant_id=tenant_value,closed_at=clock_timestamp()
   WHERE id=request_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.accepted','access_request',request_value::text,
    jsonb_build_object('from','APPROVING','to','ACCEPTED','tenant_id',tenant_value,'version',current.version+1),audit_request_id);
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'tenant.provisioning_linked','tenant',tenant_value::text,
    jsonb_build_object('access_request_id',request_value,'decision_key_sha256',encode(sha256(convert_to(decision_key_value,'UTF8')),'hex')),
    audit_request_id);
  RETURN jsonb_build_object('id',request_value,'state','ACCEPTED','version',current.version+1,'tenant_id',tenant_value,'duplicate',false);
END;
$$;

DROP FUNCTION IF EXISTS app.operator_reset_access_request_approval(uuid,text,text,text);
CREATE OR REPLACE FUNCTION app.operator_reset_access_request_approval(
  request_value uuid, expected_version bigint, decision_key_value text, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE current public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO current FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  IF current.state='PENDING' THEN RETURN jsonb_build_object('id',current.id,'state',current.state,'version',current.version); END IF;
  IF current.state<>'APPROVING' OR current.decision_key<>decision_key_value OR current.version<>expected_version THEN
    RAISE EXCEPTION 'Access request approval is unavailable' USING ERRCODE='40001';
  END IF;
  -- Match the CREATE transaction's advisory fence before inspecting its receipt.
  PERFORM pg_advisory_xact_lock(8724591307);
  -- A committed CREATE request is authoritative even when its response was lost.
  -- Never reset the access row after provisioning has linked a tenant to this key.
  IF EXISTS (
    SELECT 1 FROM public.provisioning_operator_requests
     WHERE idempotency_key=decision_key_value AND tenant_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Access request provisioning is already committed' USING ERRCODE='40001';
  END IF;
  UPDATE public.access_requests SET state='PENDING',version=version+1,decision_key=NULL,decision_sha256=NULL WHERE id=request_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.approval_reset','access_request',request_value::text,'{}'::jsonb,audit_request_id);
  RETURN jsonb_build_object('id',request_value,'state','PENDING','version',current.version+1);
END;
$$;

CREATE OR REPLACE FUNCTION app.operator_decline_access_request(
  request_value uuid, expected_version bigint, decision_key_value text, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE current public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO current FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  IF current.state='DECLINED' AND current.decision_key=decision_key_value THEN
    RETURN jsonb_build_object('id',current.id,'state',current.state,'version',current.version,'duplicate',true);
  END IF;
  IF current.state NOT IN ('PENDING','CONTACTED') OR current.version<>expected_version THEN
    RAISE EXCEPTION 'Access request changed or is no longer pending' USING ERRCODE='40001';
  END IF;
  UPDATE public.access_requests SET state='DECLINED',version=version+1,decision_key=decision_key_value,closed_at=clock_timestamp() WHERE id=request_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.declined','access_request',request_value::text,
    jsonb_build_object('from',current.state,'to','DECLINED','version',current.version+1),audit_request_id);
  RETURN jsonb_build_object('id',request_value,'state','DECLINED','version',current.version+1,'duplicate',false);
END;
$$;

REVOKE ALL ON FUNCTION app.operator_get_access_request(uuid,text,text),
  app.operator_begin_access_request_approval(uuid,bigint,text,text,text,text),
  app.operator_complete_access_request_approval(uuid,text,uuid,text,text),
  app.operator_reset_access_request_approval(uuid,bigint,text,text,text),
  app.operator_decline_access_request(uuid,bigint,text,text,text)
  FROM PUBLIC,wasalx_app,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.operator_get_access_request(uuid,text,text),
  app.operator_begin_access_request_approval(uuid,bigint,text,text,text,text),
  app.operator_complete_access_request_approval(uuid,text,uuid,text,text),
  app.operator_reset_access_request_approval(uuid,bigint,text,text,text),
  app.operator_decline_access_request(uuid,bigint,text,text,text)
  TO wasalx_platform_operations_client;

-- A workspace cannot be CLOSED until the provider has removed its external resources.
ALTER TABLE public.workspace_closures
  DROP CONSTRAINT workspace_closures_state_check,
  ADD CONSTRAINT workspace_closures_state_check CHECK (state IN ('EXPORTING','GRACE','DELETING','STOPPING','REMOVING','STORAGE_REMOVAL_BLOCKED','CLOSED','CANCELLED'));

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
      OR closure.state='STORAGE_REMOVAL_BLOCKED'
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

CREATE OR REPLACE FUNCTION app.advance_workspace_closures(batch_limit integer,remove_storage boolean)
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
        -- Production readiness is deliberately fail-closed. Provider resources remain until removal is enabled.
        UPDATE public.workspace_closures SET state='STORAGE_REMOVAL_BLOCKED',version=version+1,updated_at=now()
         WHERE id=closure.id RETURNING * INTO closure;
        PERFORM app.audit_workspace_closure(closure,'workspace.storage_removal_blocked',NULL,request_label);

      ELSIF closure.state IN ('STOPPING','STORAGE_REMOVAL_BLOCKED') AND tenant_state='SUSPENDED' AND remove_storage THEN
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

REVOKE ALL ON FUNCTION app.advance_workspace_closures(integer,boolean) FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.advance_workspace_closures(integer,boolean) TO wasalx_platform_operations_client;

-- Generic queue edits cannot bypass the lifecycle admission path.
CREATE OR REPLACE FUNCTION app.operator_set_access_request_state(
  request_value uuid, expected_version bigint, state_value text, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE current public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO current FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  IF state_value IN ('ACCEPTED','DECLINED') OR current.state='APPROVING' THEN
    RAISE EXCEPTION 'Use the explicit access request decision action' USING ERRCODE='55000';
  END IF;
  IF current.state=state_value AND current.version=expected_version+1 THEN
    RETURN jsonb_build_object('id',current.id,'state',current.state,'version',current.version);
  END IF;
  IF current.version<>expected_version OR current.closed_at IS NOT NULL OR current.state=state_value OR state_value NOT IN ('CONTACTED') THEN
    RAISE EXCEPTION 'Access request changed' USING ERRCODE='40001';
  END IF;
  UPDATE public.access_requests SET state=state_value,version=version+1,closed_at=CASE WHEN state_value IN ('ACCEPTED','DECLINED') THEN clock_timestamp() END WHERE id=request_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.state_changed','access_request',request_value::text,jsonb_build_object('from',current.state,'to',state_value,'version',expected_version+1),audit_request_id);
  RETURN jsonb_build_object('id',request_value,'state',state_value,'version',expected_version+1);
END;
$$;
REVOKE ALL ON FUNCTION app.operator_set_access_request_state(uuid,bigint,text,text,text) FROM PUBLIC,wasalx_app,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.operator_set_access_request_state(uuid,bigint,text,text,text) TO wasalx_platform_operations_client;
