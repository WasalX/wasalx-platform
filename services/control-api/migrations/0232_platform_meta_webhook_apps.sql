-- Meta apps whose webhooks this installation accepts, besides the main app from
-- the server configuration. A row holds sidecar references only, never a secret.
-- An app without a row keeps its entry in the server's app file, if it has one.
CREATE TABLE public.platform_meta_webhook_apps (
  app_id text PRIMARY KEY CHECK (app_id ~ '^[0-9]{5,32}$'),
  secret_reference text NOT NULL CHECK (length(secret_reference)<=512 AND secret_reference ~ '^secret://[A-Za-z0-9][A-Za-z0-9._~:/-]*$'),
  verify_token_reference text NOT NULL CHECK (length(verify_token_reference)<=512 AND verify_token_reference ~ '^secret://[A-Za-z0-9][A-Za-z0-9._~:/-]*$'),
  enabled boolean NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (secret_reference<>verify_token_reference)
);
REVOKE ALL ON public.platform_meta_webhook_apps
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client;

CREATE FUNCTION app.resolve_meta_webhook_app(app_value text)
RETURNS TABLE(app_id text,secret_reference text,verify_token_reference text,enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT registered.app_id,registered.secret_reference,registered.verify_token_reference,registered.enabled
    FROM public.platform_meta_webhook_apps registered WHERE registered.app_id=app_value
$$;

CREATE FUNCTION app.operator_list_meta_webhook_apps() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT jsonb_build_object('items',COALESCE((SELECT jsonb_agg(jsonb_build_object('appId',app_id,
    'secretReference',secret_reference,'verifyTokenReference',verify_token_reference,
    'enabled',enabled,'version',version,'updatedAt',updated_at) ORDER BY app_id) FROM public.platform_meta_webhook_apps),'[]'::jsonb))
$$;

CREATE FUNCTION app.operator_save_meta_webhook_app(
  app_value text,secret_value text,verify_value text,enabled_value boolean,expected_version bigint,
  actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE previous public.platform_meta_webhook_apps;saved public.platform_meta_webhook_apps;
BEGIN
  IF expected_version IS NULL OR expected_version<0 THEN
    RAISE EXCEPTION 'invalid app version' USING ERRCODE='22023';
  END IF;
  -- One change at a time, so that two apps cannot take the same reference.
  LOCK TABLE public.platform_meta_webhook_apps IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO previous FROM public.platform_meta_webhook_apps WHERE app_id=app_value;
  IF previous.version=expected_version+1 AND previous.secret_reference=secret_value
     AND previous.verify_token_reference=verify_value AND previous.enabled=enabled_value THEN
    RETURN jsonb_build_object('appId',previous.app_id,'enabled',previous.enabled,'version',previous.version);
  END IF;
  IF COALESCE(previous.version,0)<>expected_version THEN
    RAISE EXCEPTION 'app version conflict' USING ERRCODE='40001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_meta_webhook_apps other WHERE other.app_id<>app_value
      AND (other.secret_reference IN (secret_value,verify_value) OR other.verify_token_reference IN (secret_value,verify_value))) THEN
    RAISE EXCEPTION 'app reference is in use' USING ERRCODE='23505';
  END IF;
  INSERT INTO public.platform_meta_webhook_apps(app_id,secret_reference,verify_token_reference,enabled)
  VALUES(app_value,secret_value,verify_value,enabled_value)
  ON CONFLICT(app_id) DO UPDATE SET secret_reference=EXCLUDED.secret_reference,
    verify_token_reference=EXCLUDED.verify_token_reference,enabled=EXCLUDED.enabled,
    version=platform_meta_webhook_apps.version+1,updated_at=now()
  RETURNING * INTO saved;
  -- Record which references changed, not where the secrets are kept.
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,CASE WHEN previous.app_id IS NULL THEN 'platform.meta_app_added' ELSE 'platform.meta_app_changed' END,
    'meta_app',app_value,jsonb_build_object('previous_enabled',previous.enabled,'enabled',saved.enabled,
      'secret_reference_changed',previous.secret_reference IS DISTINCT FROM saved.secret_reference,
      'verify_token_reference_changed',previous.verify_token_reference IS DISTINCT FROM saved.verify_token_reference,
      'version',saved.version),audit_request_id);
  RETURN jsonb_build_object('appId',saved.app_id,'enabled',saved.enabled,'version',saved.version);
END $$;

REVOKE ALL ON FUNCTION app.resolve_meta_webhook_app(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_meta_webhook_app(text) TO wasalx_app;
REVOKE ALL ON FUNCTION app.operator_list_meta_webhook_apps(),
  app.operator_save_meta_webhook_app(text,text,text,boolean,bigint,text,text) FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.operator_list_meta_webhook_apps(),
  app.operator_save_meta_webhook_app(text,text,text,boolean,bigint,text,text) TO wasalx_platform_operations_client;
