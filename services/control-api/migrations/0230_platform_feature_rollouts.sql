-- Which workspaces have which product feature. The feature keys are defined in
-- packages/core/src/product-features.ts. A key without a stored mode keeps the
-- default that the service passes in, so applying this migration changes nothing.
CREATE TABLE public.platform_feature_rollouts (
  feature_key text PRIMARY KEY CHECK (length(feature_key)<=128 AND feature_key ~ '^[a-z][a-z0-9]*([._-][a-z0-9]+)*$'),
  mode text NOT NULL CHECK (mode IN ('EVERYONE','SELECTED','NOBODY')),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.tenant_feature_overrides (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  feature_key text NOT NULL CHECK (length(feature_key)<=128 AND feature_key ~ '^[a-z][a-z0-9]*([._-][a-z0-9]+)*$'),
  enabled boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,feature_key)
);
CREATE INDEX tenant_feature_overrides_feature_idx ON public.tenant_feature_overrides(feature_key,tenant_id);
ALTER TABLE public.tenant_feature_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_feature_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenant_feature_overrides
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());

REVOKE ALL ON public.platform_feature_rollouts,public.tenant_feature_overrides
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client;

-- The one check for product features. It answers for the current workspace only:
-- off for everyone wins, then the workspace's own setting, then the platform mode
-- or, when nothing is stored, the caller's default. Without a current workspace it fails.
CREATE FUNCTION app.feature_enabled(feature_value text,default_value boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT CASE
    WHEN rollout.mode='NOBODY' THEN false
    ELSE COALESCE(override.enabled,
      CASE rollout.mode WHEN 'EVERYONE' THEN true WHEN 'SELECTED' THEN false END,
      default_value,false)
  END
  FROM (SELECT 1) present
  LEFT JOIN public.platform_feature_rollouts rollout ON rollout.feature_key=feature_value
  LEFT JOIN public.tenant_feature_overrides override
    ON override.tenant_id=app.current_tenant_id() AND override.feature_key=feature_value
$$;

CREATE FUNCTION app.operator_list_feature_rollouts() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object(
    'rollouts',COALESCE((SELECT jsonb_agg(jsonb_build_object('key',feature_key,'mode',mode,'version',version,'updatedAt',updated_at)
      ORDER BY feature_key) FROM public.platform_feature_rollouts),'[]'::jsonb),
    'overrides',COALESCE((SELECT jsonb_agg(jsonb_build_object('key',feature_key,'on',on_count,'off',off_count)
      ORDER BY feature_key) FROM (
        SELECT feature_key,count(*) FILTER (WHERE enabled) AS on_count,count(*) FILTER (WHERE NOT enabled) AS off_count
          FROM public.tenant_feature_overrides GROUP BY feature_key) counted),'[]'::jsonb))
$$;

CREATE FUNCTION app.operator_list_feature_workspaces(
  feature_value text,query_value text,cursor_value uuid,limit_value integer,actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid workspace list' USING ERRCODE='22023';
  END IF;
  WITH page AS (
    SELECT tenant.id,tenant.name,override.enabled
      FROM public.tenants tenant
      LEFT JOIN public.tenant_feature_overrides override
        ON override.tenant_id=tenant.id AND override.feature_key=feature_value
     WHERE (cursor_value IS NULL OR tenant.id>cursor_value)
       -- Without a search, only the workspaces with their own setting.
       AND CASE WHEN query_value IS NULL THEN override.tenant_id IS NOT NULL
           ELSE strpos(lower(tenant.name),lower(query_value))>0 OR strpos(lower(tenant.slug),lower(query_value))>0 END
     ORDER BY tenant.id LIMIT limit_value+1
  ), shown AS (SELECT * FROM page ORDER BY id LIMIT limit_value)
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object('tenantId',id,'name',name,'override',enabled) ORDER BY id) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>limit_value THEN (SELECT id FROM shown ORDER BY id DESC LIMIT 1) END)
  INTO result;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'platform.feature_workspaces_inspected','tenant_collection','all',
    jsonb_build_object('feature',feature_value,'has_query',query_value IS NOT NULL,'limit',limit_value),audit_request_id);
  RETURN result;
END $$;

-- The change history is the operator audit log, newest first.
CREATE FUNCTION app.operator_list_feature_history(feature_value text,cursor_value uuid,limit_value integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid feature history' USING ERRCODE='22023';
  END IF;
  WITH page AS (
    SELECT event.id,event.created_at,event.action,event.operator_subject,event.safe_metadata,tenant.name AS tenant_name
      FROM public.platform_operations_audit_events event
      LEFT JOIN public.tenants tenant ON tenant.id=(event.safe_metadata->>'tenant_id')::uuid
     WHERE event.target_type='feature' AND event.target_id=feature_value
       AND (cursor_value IS NULL OR (event.created_at,event.id)<(
         SELECT previous.created_at,previous.id FROM public.platform_operations_audit_events previous
          WHERE previous.id=cursor_value AND previous.target_type='feature' AND previous.target_id=feature_value))
     ORDER BY event.created_at DESC,event.id DESC LIMIT limit_value+1
  ), shown AS (SELECT * FROM page ORDER BY created_at DESC,id DESC LIMIT limit_value)
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'at',created_at,'action',action,'operator',operator_subject,
      'tenantId',safe_metadata->>'tenant_id','workspace',tenant_name,
      'previous',safe_metadata->'previous','value',safe_metadata->'value') ORDER BY created_at DESC,id DESC) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>limit_value
      THEN (SELECT id FROM shown ORDER BY created_at,id LIMIT 1) END)
  INTO result;
  RETURN result;
END $$;

CREATE FUNCTION app.operator_set_feature_mode(
  feature_value text,mode_value text,expected_version bigint,actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE previous_mode text;saved public.platform_feature_rollouts;
BEGIN
  IF expected_version IS NULL OR expected_version<0 THEN
    RAISE EXCEPTION 'invalid feature version' USING ERRCODE='22023';
  END IF;
  SELECT * INTO saved FROM public.platform_feature_rollouts WHERE feature_key=feature_value FOR UPDATE;
  previous_mode:=saved.mode;
  -- A repeated request after a lost response returns the saved result.
  IF saved.mode=mode_value AND saved.version=expected_version+1 THEN
    RETURN jsonb_build_object('key',feature_value,'mode',saved.mode,'version',saved.version);
  END IF;
  IF COALESCE(saved.version,0)<>expected_version THEN
    RAISE EXCEPTION 'feature version conflict' USING ERRCODE='40001';
  END IF;
  INSERT INTO public.platform_feature_rollouts(feature_key,mode) VALUES(feature_value,mode_value)
  ON CONFLICT(feature_key) DO UPDATE SET mode=EXCLUDED.mode,version=platform_feature_rollouts.version+1,updated_at=now()
    WHERE platform_feature_rollouts.version=expected_version
  RETURNING * INTO saved;
  IF saved.feature_key IS NULL THEN RAISE EXCEPTION 'feature version conflict' USING ERRCODE='40001'; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'platform.feature_rollout_changed','feature',feature_value,
    jsonb_build_object('previous',previous_mode,'value',mode_value,'version',saved.version),audit_request_id);
  RETURN jsonb_build_object('key',feature_value,'mode',saved.mode,'version',saved.version);
END $$;

-- NULL removes the workspace's own setting. Setting the same value again changes nothing.
CREATE FUNCTION app.operator_set_tenant_feature(
  feature_value text,tenant_value uuid,enabled_value boolean,actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE previous boolean;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
  SELECT enabled INTO previous FROM public.tenant_feature_overrides
   WHERE tenant_id=tenant_value AND feature_key=feature_value;
  IF previous IS DISTINCT FROM enabled_value THEN
    IF enabled_value IS NULL THEN
      DELETE FROM public.tenant_feature_overrides WHERE tenant_id=tenant_value AND feature_key=feature_value;
    ELSE
      INSERT INTO public.tenant_feature_overrides(tenant_id,feature_key,enabled) VALUES(tenant_value,feature_value,enabled_value)
      ON CONFLICT(tenant_id,feature_key) DO UPDATE SET enabled=EXCLUDED.enabled,updated_at=now();
    END IF;
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.feature_access_changed','feature',feature_value,
      jsonb_build_object('tenant_id',tenant_value,'previous',previous,'value',enabled_value),audit_request_id);
    INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
    VALUES(tenant_value,'PLATFORM_OPERATOR',actor_subject,'platform.feature_access_changed','feature',feature_value,
      jsonb_build_object('enabled',previous),jsonb_build_object('enabled',enabled_value),audit_request_id);
  END IF;
  RETURN jsonb_build_object('tenantId',tenant_value,'override',enabled_value);
END $$;

REVOKE ALL ON FUNCTION app.feature_enabled(text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.feature_enabled(text,boolean) TO wasalx_app,wasalx_connector_worker;
REVOKE ALL ON FUNCTION app.operator_list_feature_rollouts(),
  app.operator_list_feature_workspaces(text,text,uuid,integer,text,text),
  app.operator_list_feature_history(text,uuid,integer),
  app.operator_set_feature_mode(text,text,bigint,text,text),
  app.operator_set_tenant_feature(text,uuid,boolean,text,text) FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.operator_list_feature_rollouts(),
  app.operator_list_feature_workspaces(text,text,uuid,integer,text,text),
  app.operator_list_feature_history(text,uuid,integer),
  app.operator_set_feature_mode(text,text,bigint,text,text),
  app.operator_set_tenant_feature(text,uuid,boolean,text,text) TO wasalx_platform_operations_client;
