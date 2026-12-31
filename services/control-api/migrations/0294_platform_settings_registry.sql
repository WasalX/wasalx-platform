-- Typed platform settings, tenant upgrade state, and feature override CAS.
-- Every operator write below is append-only in history and audited.

CREATE FUNCTION app.platform_setting_is_valid(key_value text,value_value jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF jsonb_typeof(value_value)<>'object' THEN RETURN false; END IF;
  CASE key_value
    WHEN 'maintenance_mode' THEN
      RETURN COALESCE(value_value-'enabled'-'messageEn'-'messageAr'='{}'::jsonb
        AND jsonb_typeof(value_value->'enabled')='boolean'
        AND jsonb_typeof(value_value->'messageEn')='string'
        AND jsonb_typeof(value_value->'messageAr')='string'
        AND length(value_value->>'messageEn')<=160 AND length(value_value->>'messageAr')<=160
        AND value_value->>'messageEn' !~ '[[:cntrl:]]' AND value_value->>'messageAr' !~ '[[:cntrl:]]',false);
    WHEN 'retention' THEN
      RETURN COALESCE(value_value-'resolvedCaseDays'-'mediaDays'-'groupHistoryDays'='{}'::jsonb
        AND (value_value->>'resolvedCaseDays')::numeric BETWEEN 1 AND 3650
        AND (value_value->>'mediaDays')::numeric BETWEEN 1 AND 3650
        AND (value_value->>'groupHistoryDays')::numeric BETWEEN 1 AND 3650
        AND (value_value->>'resolvedCaseDays')::numeric=trunc((value_value->>'resolvedCaseDays')::numeric)
        AND (value_value->>'mediaDays')::numeric=trunc((value_value->>'mediaDays')::numeric)
        AND (value_value->>'groupHistoryDays')::numeric=trunc((value_value->>'groupHistoryDays')::numeric),false);
    WHEN 'provider_defaults' THEN
      RETURN COALESCE(value_value-'inbound'-'outbound'='{}'::jsonb
        AND value_value->>'inbound' IN ('WAHA','META') AND value_value->>'outbound' IN ('WAHA','META'),false);
    WHEN 'notification_defaults' THEN
      RETURN COALESCE(value_value-'inApp'-'email'='{}'::jsonb
        AND jsonb_typeof(value_value->'inApp')='boolean' AND jsonb_typeof(value_value->'email')='boolean',false);
    WHEN 'guardrails' THEN
      RETURN COALESCE(value_value-'maxOutboundPerMinute'-'maxAutomationDepth'-'requireApproval'='{}'::jsonb
        AND (value_value->>'maxOutboundPerMinute')::numeric BETWEEN 1 AND 100000
        AND (value_value->>'maxAutomationDepth')::numeric BETWEEN 1 AND 64
        AND (value_value->>'maxOutboundPerMinute')::numeric=trunc((value_value->>'maxOutboundPerMinute')::numeric)
        AND (value_value->>'maxAutomationDepth')::numeric=trunc((value_value->>'maxAutomationDepth')::numeric)
        AND jsonb_typeof(value_value->'requireApproval')='boolean',false);
    ELSE RETURN false;
  END CASE;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN false;
END $$;

CREATE TABLE public.platform_settings (
  setting_key text PRIMARY KEY CHECK (setting_key IN ('maintenance_mode','retention','provider_defaults','notification_defaults','guardrails')),
  value jsonb NOT NULL CHECK (app.platform_setting_is_valid(setting_key,value)),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL DEFAULT 'system' CHECK (length(updated_by) BETWEEN 1 AND 255 AND updated_by !~ '[[:cntrl:]]')
);

CREATE TABLE public.platform_setting_versions (
  setting_key text NOT NULL,
  version bigint NOT NULL CHECK (version>0),
  value jsonb NOT NULL CHECK (app.platform_setting_is_valid(setting_key,value)),
  changed_by text NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 255 AND changed_by !~ '[[:cntrl:]]'),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 255 AND request_id !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (setting_key,version)
);

CREATE FUNCTION app.reject_platform_setting_history_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'platform setting history is immutable' USING ERRCODE='55000'; END $$;
CREATE TRIGGER platform_setting_history_immutable
  BEFORE UPDATE OR DELETE ON public.platform_setting_versions
  FOR EACH ROW EXECUTE FUNCTION app.reject_platform_setting_history_mutation();

INSERT INTO public.platform_settings(setting_key,value) VALUES
  ('maintenance_mode','{"enabled":false,"messageEn":"","messageAr":""}'::jsonb),
  ('retention','{"resolvedCaseDays":90,"mediaDays":30,"groupHistoryDays":90}'::jsonb),
  ('provider_defaults','{"inbound":"WAHA","outbound":"WAHA"}'::jsonb),
  ('notification_defaults','{"inApp":true,"email":false}'::jsonb),
  ('guardrails','{"maxOutboundPerMinute":60,"maxAutomationDepth":8,"requireApproval":false}'::jsonb);
INSERT INTO public.platform_setting_versions(setting_key,version,value,changed_by,request_id)
  SELECT setting_key,version,value,'system','migration:0279' FROM public.platform_settings;

-- A state row exists only for a tenant that materializes a platform setting.
-- Missing rows therefore never produce upgrade banners for unaffected tenants.
CREATE TABLE public.tenant_platform_setting_states (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  setting_key text NOT NULL CHECK (setting_key IN ('maintenance_mode','retention','provider_defaults','notification_defaults','guardrails')),
  applied_version bigint NOT NULL DEFAULT 0 CHECK (applied_version>=0),
  draft_version bigint CHECK (draft_version IS NULL OR draft_version>=0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,setting_key)
);
ALTER TABLE public.tenant_platform_setting_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_platform_setting_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenant_platform_setting_states
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());

REVOKE ALL ON public.platform_settings,public.platform_setting_versions,public.tenant_platform_setting_states
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_platform_operations_client;
GRANT SELECT,INSERT,UPDATE ON public.tenant_platform_setting_states TO wasalx_app;

CREATE FUNCTION app.operator_list_platform_settings() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object('items',COALESCE(jsonb_agg(jsonb_build_object(
    'key',setting_key,'value',value,'version',version,'updatedAt',updated_at
  ) ORDER BY setting_key),'[]'::jsonb)) FROM public.platform_settings
$$;

CREATE FUNCTION app.evaluate_platform_setting_upgrade(key_value text,target_version bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE healed integer:=0;notices integer:=0;state_row record;notice_key constant text:='platform-setting:'||key_value;
BEGIN
  IF key_value IS NULL OR key_value NOT IN ('maintenance_mode','retention','provider_defaults','notification_defaults','guardrails')
    OR target_version IS NULL OR target_version<1 THEN
    RAISE EXCEPTION 'invalid platform setting upgrade' USING ERRCODE='22023';
  END IF;
  UPDATE public.tenant_platform_setting_states
     SET applied_version=target_version,updated_at=now()
   WHERE setting_key=key_value AND applied_version<target_version AND draft_version IS NULL;
  GET DIAGNOSTICS healed=ROW_COUNT;
  FOR state_row IN SELECT tenant_id,applied_version,draft_version
    FROM public.tenant_platform_setting_states WHERE setting_key=key_value LOOP
    IF state_row.applied_version<target_version
       OR (state_row.draft_version IS NOT NULL AND state_row.draft_version<target_version) THEN
      INSERT INTO public.notification_events(tenant_id,action,kind,dedupe_key,params)
      VALUES(state_row.tenant_id,'RAISE','workspace.upgrade_required',notice_key,
        jsonb_build_object('settingKey',key_value,'version',target_version));
      notices:=notices+1;
    ELSE
      INSERT INTO public.notification_events(tenant_id,action,kind,dedupe_key)
      VALUES(state_row.tenant_id,'RESOLVE','workspace.upgrade_required',notice_key);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('healed',healed,'notices',notices);
END $$;

CREATE FUNCTION app.operator_set_platform_setting(
  key_value text,value_value jsonb,expected_version bigint,actor_subject text,audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE current_row public.platform_settings;saved public.platform_settings;
BEGIN
  IF expected_version IS NULL OR expected_version<1 OR NOT app.platform_setting_is_valid(key_value,value_value) THEN
    RAISE EXCEPTION 'invalid platform setting' USING ERRCODE='22023';
  END IF;
  SELECT * INTO current_row FROM public.platform_settings WHERE setting_key=key_value FOR UPDATE;
  IF current_row.setting_key IS NULL THEN RAISE EXCEPTION 'platform setting not found' USING ERRCODE='P0002'; END IF;
  IF current_row.version=expected_version+1 AND current_row.value=value_value THEN
    RETURN jsonb_build_object('key',current_row.setting_key,'value',current_row.value,'version',current_row.version,'updatedAt',current_row.updated_at);
  END IF;
  IF current_row.version<>expected_version THEN RAISE EXCEPTION 'platform setting version conflict' USING ERRCODE='40001'; END IF;
  IF current_row.value IS NOT DISTINCT FROM value_value THEN
    RETURN jsonb_build_object('key',current_row.setting_key,'value',current_row.value,'version',current_row.version,'updatedAt',current_row.updated_at);
  END IF;
  UPDATE public.platform_settings SET value=value_value,version=version+1,updated_at=now(),updated_by=actor_subject
    WHERE setting_key=key_value RETURNING * INTO saved;
  INSERT INTO public.platform_setting_versions(setting_key,version,value,changed_by,request_id)
    VALUES(saved.setting_key,saved.version,saved.value,actor_subject,audit_request_id);
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.setting_changed','platform_setting',key_value,
      jsonb_build_object('version',saved.version),audit_request_id);
  PERFORM app.evaluate_platform_setting_upgrade(key_value,saved.version);
  RETURN jsonb_build_object('key',saved.setting_key,'value',saved.value,'version',saved.version,'updatedAt',saved.updated_at);
END $$;

-- Feature overrides inherit the same CAS semantics as platform settings.
ALTER TABLE public.tenant_feature_overrides ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version>0);
ALTER TABLE public.tenant_feature_overrides ALTER COLUMN enabled DROP NOT NULL;
CREATE OR REPLACE FUNCTION app.operator_list_feature_workspaces(
  feature_value text,query_value text,cursor_value uuid,limit_value integer,actor_subject text,audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid workspace list' USING ERRCODE='22023'; END IF;
  WITH page AS (
    SELECT tenant.id,tenant.name,override.enabled,COALESCE(override.version,0) AS version
      FROM public.tenants tenant LEFT JOIN public.tenant_feature_overrides override
        ON override.tenant_id=tenant.id AND override.feature_key=feature_value
     WHERE (cursor_value IS NULL OR tenant.id>cursor_value)
       AND (override.tenant_id IS NULL OR override.enabled IS NOT NULL)
       AND CASE WHEN query_value IS NULL THEN override.tenant_id IS NOT NULL
           ELSE strpos(lower(tenant.name),lower(query_value))>0 OR strpos(lower(tenant.slug),lower(query_value))>0 END
     ORDER BY tenant.id LIMIT limit_value+1
  ),shown AS (SELECT * FROM page ORDER BY id LIMIT limit_value)
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object('tenantId',id,'name',name,'override',enabled,'version',version) ORDER BY id) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>limit_value THEN (SELECT id FROM shown ORDER BY id DESC LIMIT 1) END)
    INTO result;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.feature_workspaces_inspected','tenant_collection','all',jsonb_build_object('feature',feature_value,'has_query',query_value IS NOT NULL,'limit',limit_value),audit_request_id);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.operator_set_tenant_feature(
  feature_value text,tenant_value uuid,enabled_value boolean,expected_version bigint,actor_subject text,audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE previous boolean;previous_version bigint;saved_version bigint;
BEGIN
  IF expected_version IS NULL OR expected_version<0 THEN RAISE EXCEPTION 'invalid feature version' USING ERRCODE='22023'; END IF;
  PERFORM 1 FROM public.tenants WHERE id=tenant_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
  SELECT enabled,version INTO previous,previous_version FROM public.tenant_feature_overrides
   WHERE tenant_id=tenant_value AND feature_key=feature_value FOR UPDATE;
  previous_version:=COALESCE(previous_version,0);
  IF previous IS NOT DISTINCT FROM enabled_value AND previous_version=expected_version THEN
    RETURN jsonb_build_object('tenantId',tenant_value,'override',enabled_value,'version',previous_version);
  END IF;
  IF previous_version<>expected_version THEN RAISE EXCEPTION 'feature override version conflict' USING ERRCODE='40001'; END IF;
  saved_version:=expected_version+1;
  IF enabled_value IS NULL THEN
    UPDATE public.tenant_feature_overrides SET enabled=NULL,version=saved_version,updated_at=now()
      WHERE tenant_id=tenant_value AND feature_key=feature_value;
  ELSE
    INSERT INTO public.tenant_feature_overrides(tenant_id,feature_key,enabled,version)
      VALUES(tenant_value,feature_value,enabled_value,saved_version)
      ON CONFLICT(tenant_id,feature_key) DO UPDATE SET enabled=EXCLUDED.enabled,version=EXCLUDED.version,updated_at=now();
  END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.feature_access_changed','feature',feature_value,
      jsonb_build_object('tenant_id',tenant_value,'previous',previous,'value',enabled_value,'version',saved_version),audit_request_id);
  INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
    VALUES(tenant_value,'PLATFORM_OPERATOR',actor_subject,'platform.feature_access_changed','feature',feature_value,
      jsonb_build_object('enabled',previous,'version',previous_version),jsonb_build_object('enabled',enabled_value,'version',saved_version),audit_request_id);
  RETURN jsonb_build_object('tenantId',tenant_value,'override',enabled_value,'version',saved_version);
END $$;

REVOKE ALL ON FUNCTION app.platform_setting_is_valid(text,jsonb),app.operator_list_platform_settings(),
  app.evaluate_platform_setting_upgrade(text,bigint),app.operator_set_platform_setting(text,jsonb,bigint,text,text),
  app.operator_list_feature_workspaces(text,text,uuid,integer,text,text),
  app.operator_set_tenant_feature(text,uuid,boolean,bigint,text,text) FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.operator_list_platform_settings(),app.operator_set_platform_setting(text,jsonb,bigint,text,text),
  app.operator_list_feature_workspaces(text,text,uuid,integer,text,text),
  app.operator_set_tenant_feature(text,uuid,boolean,bigint,text,text)
  TO wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.evaluate_platform_setting_upgrade(text,bigint) TO wasalx_platform_operations_client;
REVOKE ALL ON FUNCTION app.operator_set_tenant_feature(text,uuid,boolean,text,text)
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_platform_operations_client;
