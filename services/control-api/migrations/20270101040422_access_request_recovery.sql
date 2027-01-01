-- Save only the non-personal choices. The owner and organization are already
-- immutable on the request. Keep both the key and snapshot off the list API.
ALTER TABLE public.access_requests
  ADD COLUMN approval_spec jsonb,
  ADD COLUMN approval_actor text;
CREATE UNIQUE INDEX access_request_active_approval_key ON public.access_requests(decision_key)
  WHERE state='APPROVING' AND approval_spec IS NOT NULL;

-- Retention must wait for reconciliation. The next sweep after completion
-- or reset applies the same deadlines, without starving other expired rows.
CREATE OR REPLACE FUNCTION app.purge_access_requests() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  DELETE FROM public.access_requests WHERE id IN (
    SELECT id FROM public.access_requests WHERE state<>'APPROVING'
      AND (closed_at < clock_timestamp() - interval '90 days' OR received_at < clock_timestamp() - interval '365 days')
    ORDER BY received_at LIMIT 500 FOR UPDATE SKIP LOCKED
  );
$$;

-- Only a version- and actor-checked resume can read the saved key.
CREATE OR REPLACE FUNCTION app.operator_get_access_request(
  request_value uuid, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  SELECT jsonb_build_object(
    'id',id,'full_name',full_name,'email',email,'organization',organization,
    'team_size',team_size,'message',message,'locale',locale,'state',state,
    'version',version,'received_at',received_at,'tenant_id',tenant_id
  ) INTO result FROM public.access_requests WHERE id=request_value;
  IF result IS NULL THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.viewed','access_request',request_value::text,'{}'::jsonb,audit_request_id);
  RETURN result;
END;
$$;

-- Both old and new CREATE and reset take advisory lock 8724591307. A reset
-- that wins must also fence old workers still outside the DB. Retain only a
-- key digest, independent of the request's subsequent deletion or decisions.
CREATE TABLE public.cancelled_access_approvals (key_hash bytea PRIMARY KEY);
ALTER TABLE public.cancelled_access_approvals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cancelled_access_approvals FROM PUBLIC,wasalx_app,wasalx_connector_worker,
  wasalx_platform_operations_client,wasalx_provisioning_client;
CREATE FUNCTION app.reject_cancelled_access_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.cancelled_access_approvals
             WHERE key_hash=sha256(convert_to(NEW.idempotency_key,'UTF8'))) THEN
    RAISE EXCEPTION 'Approval cancelled' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.reject_cancelled_access_approval() FROM PUBLIC;
CREATE TRIGGER reject_cancelled_access_approval BEFORE INSERT ON public.provisioning_operator_requests
  FOR EACH ROW WHEN (NEW.action='CREATE') EXECUTE FUNCTION app.reject_cancelled_access_approval();

CREATE FUNCTION app.clear_access_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  INSERT INTO public.cancelled_access_approvals VALUES (sha256(convert_to(OLD.decision_key,'UTF8')))
    ON CONFLICT DO NOTHING;
  NEW.approval_spec := NULL;
  NEW.approval_actor := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.clear_access_approval() FROM PUBLIC;
CREATE TRIGGER access_approval_reset BEFORE UPDATE OF state ON public.access_requests
  FOR EACH ROW WHEN (OLD.state='APPROVING' AND NEW.state='PENDING')
  EXECUTE FUNCTION app.clear_access_approval();

-- Older decisions have no snapshot. Their original operator is recorded by
-- 0296 at the exact version that entered APPROVING.
CREATE FUNCTION app.access_approval_actor(item public.access_requests) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, app, pg_temp AS $$
  SELECT coalesce((item).approval_actor, (
    SELECT operator_subject FROM public.platform_operations_audit_events
    WHERE target_type='access_request' AND target_id=(item).id::text
      AND action='access_request.approval_started'
      AND safe_metadata->>'version' = ((item).version - ((item).state='ACCEPTED')::int)::text
  ))
$$;
REVOKE ALL ON FUNCTION app.access_approval_actor(public.access_requests) FROM PUBLIC;

CREATE FUNCTION app.operator_begin_access_request_approval(
  request_value uuid, expected_version bigint, decision_key_value text, decision_sha256_value text,
  actor_subject text, audit_request_id text, spec_value jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb; item public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO item FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF item.state IN ('APPROVING','ACCEPTED') AND app.access_approval_actor(item) IS DISTINCT FROM actor_subject THEN
    RAISE EXCEPTION 'Approval belongs to another operator' USING ERRCODE='WX403';
  END IF;
  IF item.state IN ('PENDING','CONTACTED') AND (
    EXISTS (SELECT 1 FROM public.provisioning_operator_requests WHERE idempotency_key=decision_key_value)
    OR EXISTS (SELECT 1 FROM public.cancelled_access_approvals
               WHERE key_hash=sha256(convert_to(decision_key_value,'UTF8')))
  ) THEN
    RAISE EXCEPTION 'Provisioning key already used' USING ERRCODE='40001';
  END IF;
  result := app.operator_begin_access_request_approval(
    request_value,expected_version,decision_key_value,decision_sha256_value,actor_subject,audit_request_id);
  IF result->>'state'='APPROVING' AND (item.state<>'APPROVING' OR item.approval_spec IS NULL) THEN
    UPDATE public.access_requests SET approval_spec=spec_value, approval_actor=actor_subject WHERE id=request_value;
  END IF;
  RETURN result;
END;
$$;

CREATE FUNCTION app.operator_resume_access_request_approval(
  request_value uuid, expected_version bigint, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE item public.access_requests%ROWTYPE; choices jsonb; legacy_tenant uuid;
BEGIN
  SELECT * INTO item FROM public.access_requests WHERE id=request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE='P0002'; END IF;
  IF item.state<>'APPROVING' OR item.version IS DISTINCT FROM expected_version
     OR item.decision_key IS NULL OR item.decision_sha256 IS NULL THEN
    RAISE EXCEPTION 'Approval changed' USING ERRCODE='40001';
  END IF;
  IF app.access_approval_actor(item) IS DISTINCT FROM actor_subject OR actor_subject IS NULL THEN
    RAISE EXCEPTION 'Approval belongs to another operator' USING ERRCODE='WX403';
  END IF;
  choices := item.approval_spec;
  IF choices IS NULL THEN
    -- For an interrupted 0296 approval, recover only the original choices.
    -- The old digest used the original URL spelling of the UUID, which
    -- PostgreSQL no longer has. Require a replay of this exact CREATE.
    SELECT jsonb_build_object('slug',op.spec#>'{tenant,slug}',
      'retentionDays',op.spec#>'{tenant,retentionDays}',
      'deployment',(op.spec->'deployment')-'release'),receipt.tenant_id
    INTO choices,legacy_tenant FROM public.provisioning_operator_requests receipt
    JOIN public.provisioning_operations op ON op.tenant_id=receipt.tenant_id
    WHERE receipt.idempotency_key=item.decision_key AND receipt.action='CREATE'
      AND receipt.actor_subject=$3;
    IF NOT FOUND THEN
      -- With only a digest there is no safe way to infer pre-upgrade choices.
      -- The existing reset takes CREATE's lock and refuses any committed receipt.
      RETURN app.operator_reset_access_request_approval(
        request_value,expected_version,item.decision_key,actor_subject,audit_request_id);
    END IF;
  END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'access_request.approval_resumed','access_request',request_value::text,
    jsonb_build_object('version',expected_version),audit_request_id);
  RETURN jsonb_build_object('state',item.state,'version',item.version,'decision_key',item.decision_key,
    'decision_sha256',item.decision_sha256,'spec',choices,'legacy_tenant',legacy_tenant);
END;
$$;

-- A reset can win while another worker is reserving the identity. Take the
-- same row lock BEFORE the CREATE advisory lock and hold it through commit.
CREATE FUNCTION app.lock_access_request_create(
  request_value uuid, expected_version bigint, decision_key_value text, actor_subject text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  PERFORM 1 FROM public.access_requests WHERE id=request_value AND state='APPROVING'
    AND version=expected_version AND decision_key=decision_key_value AND approval_actor=actor_subject
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approval changed' USING ERRCODE='55000'; END IF;
  RETURN decision_key_value;
END;
$$;

CREATE OR REPLACE FUNCTION app.operator_delete_access_request(request_value uuid, actor_subject text, audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.access_requests WHERE id=request_value FOR UPDATE) THEN
    DELETE FROM public.access_requests WHERE id=request_value AND state<>'APPROVING';
    IF NOT FOUND THEN RAISE EXCEPTION 'Approval in progress' USING ERRCODE='40001'; END IF;
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES (actor_subject, 'access_request.deleted', 'access_request', request_value::text, '{}'::jsonb, audit_request_id);
  END IF;
  RETURN jsonb_build_object('id',request_value,'deleted',true);
END;
$$;

REVOKE ALL ON FUNCTION app.operator_begin_access_request_approval(uuid,bigint,text,text,text,text,jsonb),
  app.operator_resume_access_request_approval(uuid,bigint,text,text),
  app.lock_access_request_create(uuid,bigint,text,text)
  FROM PUBLIC,wasalx_app,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.operator_begin_access_request_approval(uuid,bigint,text,text,text,text,jsonb),
  app.operator_resume_access_request_approval(uuid,bigint,text,text)
  TO wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.lock_access_request_create(uuid,bigint,text,text) TO wasalx_provisioning_client;
