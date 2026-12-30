-- Goal 5.1: one validated, auditable configuration cascade for every policy family.
-- Version rows are append-only. A small head table selects the active immutable row.

CREATE TABLE public.policy_definitions (
  policy_key text PRIMARY KEY CHECK (policy_key ~ '^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$'),
  value_schema jsonb NOT NULL CHECK (jsonb_typeof(value_schema)='object'),
  default_value jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(default_value) IS NOT NULL)
);

CREATE TABLE public.policy_configuration_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_key text NOT NULL REFERENCES public.policy_definitions(policy_key),
  scope_type text NOT NULL CHECK (scope_type IN ('SYSTEM','PLAN','TENANT','TEAM','MAILBOX','USER')),
  scope_id uuid,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  version bigint NOT NULL CHECK (version > 0),
  value jsonb NOT NULL CHECK (jsonb_typeof(value) IS NOT NULL),
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 255),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope_type='SYSTEM' AND scope_id IS NULL AND tenant_id IS NULL)
      OR (scope_type='PLAN' AND scope_id IS NOT NULL AND tenant_id IS NULL)
      OR (scope_type='TENANT' AND scope_id=tenant_id AND tenant_id IS NOT NULL)
      OR (scope_type IN ('TEAM','MAILBOX','USER') AND scope_id IS NOT NULL AND tenant_id IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (policy_key,scope_type,scope_id,version)
);

CREATE TABLE public.policy_configuration_heads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_key text NOT NULL REFERENCES public.policy_definitions(policy_key),
  scope_type text NOT NULL CHECK (scope_type IN ('SYSTEM','PLAN','TENANT','TEAM','MAILBOX','USER')),
  scope_id uuid,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  version bigint NOT NULL CHECK (version > 0),
  version_id uuid NOT NULL REFERENCES public.policy_configuration_versions(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (policy_key,scope_type,scope_id),
  CHECK ((scope_type='SYSTEM' AND scope_id IS NULL AND tenant_id IS NULL)
      OR (scope_type='PLAN' AND scope_id IS NOT NULL AND tenant_id IS NULL)
      OR (scope_type='TENANT' AND scope_id=tenant_id AND tenant_id IS NOT NULL)
      OR (scope_type IN ('TEAM','MAILBOX','USER') AND scope_id IS NOT NULL AND tenant_id IS NOT NULL))
);

CREATE INDEX policy_configuration_versions_tenant_idx
  ON public.policy_configuration_versions (tenant_id,policy_key,scope_type,scope_id,version DESC);
CREATE INDEX policy_configuration_heads_tenant_idx
  ON public.policy_configuration_heads (tenant_id,policy_key,scope_type,scope_id);

ALTER TABLE public.policy_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_definitions FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_definitions_visible ON public.policy_definitions
  FOR SELECT USING (true);
ALTER TABLE public.policy_configuration_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_configuration_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_configuration_versions_visible ON public.policy_configuration_versions
  USING (tenant_id IS NULL OR tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id IS NULL OR tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
ALTER TABLE public.policy_configuration_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_configuration_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_configuration_heads_visible ON public.policy_configuration_heads
  USING (tenant_id IS NULL OR tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id IS NULL OR tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);

CREATE OR REPLACE FUNCTION app.validate_policy_value(policy_key_value text, value_value jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE definition record; property record; required_key text; actual text; expected text;
BEGIN
  SELECT * INTO definition FROM policy_definitions WHERE policy_key=policy_key_value;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown policy key: %', policy_key_value USING ERRCODE='22023'; END IF;
  IF definition.value_schema->>'type' IS NOT NULL
     AND definition.value_schema->>'type' <> jsonb_typeof(value_value)
     AND NOT (definition.value_schema->>'nullable'='true' AND value_value='null'::jsonb) THEN
    RAISE EXCEPTION 'Policy value for % has the wrong type', policy_key_value USING ERRCODE='22023';
  END IF;
  FOR required_key IN SELECT jsonb_array_elements_text(COALESCE(definition.value_schema->'required','[]'::jsonb)) LOOP
    IF NOT (value_value ? required_key) THEN
      RAISE EXCEPTION 'Policy value for % is missing %', policy_key_value, required_key USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF definition.value_schema->>'additionalProperties'='false' THEN
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(value_value) key
              WHERE NOT (definition.value_schema->'properties' ? key)) THEN
      RAISE EXCEPTION 'Policy value for % has an unknown property', policy_key_value USING ERRCODE='22023';
    END IF;
  END IF;
  FOR property IN SELECT key,value AS rule FROM jsonb_each(COALESCE(definition.value_schema->'properties','{}'::jsonb)) LOOP
    IF value_value ? property.key AND value_value->property.key <> 'null'::jsonb THEN
      expected := property.rule->>'type'; actual := jsonb_typeof(value_value->property.key);
      IF expected IS NOT NULL AND expected <> actual
         AND NOT (expected='integer' AND actual='number' AND (value_value->>property.key)::numeric % 1 = 0) THEN
        RAISE EXCEPTION 'Policy value for % has an invalid %', policy_key_value, property.key USING ERRCODE='22023';
      END IF;
      IF property.rule->>'nullable'='false' AND value_value->property.key='null'::jsonb THEN
        RAISE EXCEPTION 'Policy value for % has a null %', policy_key_value, property.key USING ERRCODE='22023';
      END IF;
    END IF;
  END LOOP;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION app.validate_policy_configuration_version()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
BEGIN
  PERFORM app.validate_policy_value(NEW.policy_key,NEW.value);
  RETURN NEW;
END $$;
CREATE TRIGGER policy_configuration_version_validate
  BEFORE INSERT ON public.policy_configuration_versions
  FOR EACH ROW EXECUTE FUNCTION app.validate_policy_configuration_version();

CREATE OR REPLACE FUNCTION app.reject_policy_version_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A direct DELETE runs at depth 1. Only the FK cascade from tenant deletion
  -- reaches this trigger at a deeper level and may remove tenant history.
  IF TG_OP='DELETE' AND pg_trigger_depth()>1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'policy configuration versions are append-only' USING ERRCODE='42501';
END $$;
CREATE TRIGGER policy_configuration_version_append_only
  BEFORE UPDATE OR DELETE ON public.policy_configuration_versions
  FOR EACH ROW EXECUTE FUNCTION app.reject_policy_version_mutation();

CREATE OR REPLACE FUNCTION app.jsonb_deep_merge(base_value jsonb, overlay_value jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,public AS $$
DECLARE result jsonb := base_value; item record; existing jsonb;
BEGIN
  IF jsonb_typeof(base_value) <> 'object' OR jsonb_typeof(overlay_value) <> 'object' THEN RETURN overlay_value; END IF;
  FOR item IN SELECT key,value FROM jsonb_each(overlay_value) LOOP
    existing := result->item.key;
    result := jsonb_set(result,ARRAY[item.key],CASE
      WHEN existing IS NOT NULL AND jsonb_typeof(existing)='object' AND jsonb_typeof(item.value)='object'
      THEN app.jsonb_deep_merge(existing,item.value) ELSE item.value END,true);
  END LOOP;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.resolve_policy_configuration(
  policy_key_value text, plan_id_value uuid, tenant_id_value uuid,
  team_id_value uuid, mailbox_id_value uuid, user_id_value uuid
)
RETURNS TABLE(value jsonb, source_scope_type text, source_scope_id uuid, version bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE definition_value jsonb; merged jsonb; row record; last_scope text; last_id uuid; last_version bigint;
BEGIN
  IF tenant_id_value IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'Tenant context does not match requested policy tenant' USING ERRCODE='42501';
  END IF;
  SELECT default_value INTO definition_value FROM policy_definitions WHERE policy_key=policy_key_value;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown policy key: %', policy_key_value USING ERRCODE='22023'; END IF;
  merged := definition_value;
  FOR row IN
    SELECT h.scope_type,h.scope_id,h.version,v.value
      FROM policy_configuration_heads h JOIN policy_configuration_versions v ON v.id=h.version_id
     WHERE h.policy_key=policy_key_value
       AND ((h.scope_type='SYSTEM' AND h.scope_id IS NULL)
         OR (h.scope_type='PLAN' AND h.scope_id=plan_id_value)
         OR (h.scope_type='TENANT' AND h.scope_id=tenant_id_value)
         OR (h.scope_type='TEAM' AND h.scope_id=team_id_value)
         OR (h.scope_type='MAILBOX' AND h.scope_id=mailbox_id_value)
         OR (h.scope_type='USER' AND h.scope_id=user_id_value))
     ORDER BY CASE h.scope_type WHEN 'SYSTEM' THEN 1 WHEN 'PLAN' THEN 2 WHEN 'TENANT' THEN 3 WHEN 'TEAM' THEN 4 WHEN 'MAILBOX' THEN 5 WHEN 'USER' THEN 6 END
  LOOP
    merged := app.jsonb_deep_merge(merged,row.value);
    last_scope := row.scope_type; last_id := row.scope_id; last_version := row.version;
  END LOOP;
  value := merged; source_scope_type := last_scope; source_scope_id := last_id; version := COALESCE(last_version,0); RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION app.save_policy_configuration(
  policy_key_value text, scope_type_value text, scope_id_value uuid, tenant_id_value uuid,
  value_value jsonb, expected_version_value bigint, actor_id_value text, request_id_value text
)
RETURNS TABLE(version bigint, value jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE current_version bigint := 0; new_id uuid := gen_random_uuid();
BEGIN
  IF scope_type_value NOT IN ('SYSTEM','PLAN','TENANT','TEAM','MAILBOX','USER') THEN
    RAISE EXCEPTION 'Invalid policy scope' USING ERRCODE='22023';
  END IF;
  IF expected_version_value < 0 OR actor_id_value IS NULL OR request_id_value IS NULL THEN
    RAISE EXCEPTION 'Invalid policy version input' USING ERRCODE='22023';
  END IF;
  IF scope_type_value='SYSTEM' AND (scope_id_value IS NOT NULL OR tenant_id_value IS NOT NULL) THEN RAISE EXCEPTION 'SYSTEM scope has no ID' USING ERRCODE='22023'; END IF;
  IF scope_type_value='PLAN' AND (scope_id_value IS NULL OR tenant_id_value IS NOT NULL) THEN RAISE EXCEPTION 'PLAN scope requires a global ID' USING ERRCODE='22023'; END IF;
  IF scope_type_value IN ('SYSTEM','PLAN')
     AND NOT pg_has_role(session_user,'wasalx_platform_operations_client','MEMBER') THEN
    RAISE EXCEPTION 'Global policy writes require platform authority' USING ERRCODE='42501';
  END IF;
  IF scope_type_value='TENANT' AND (scope_id_value IS NULL OR tenant_id_value IS NULL OR scope_id_value<>tenant_id_value) THEN RAISE EXCEPTION 'TENANT scope requires its tenant ID' USING ERRCODE='22023'; END IF;
  IF scope_type_value IN ('TEAM','MAILBOX','USER') AND (scope_id_value IS NULL OR tenant_id_value IS NULL) THEN RAISE EXCEPTION 'Tenant scope requires an ID' USING ERRCODE='22023'; END IF;
  IF scope_type_value IN ('TENANT','TEAM','MAILBOX','USER')
     AND tenant_id_value IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'Tenant context does not match requested policy tenant' USING ERRCODE='42501';
  END IF;
  PERFORM app.validate_policy_value(policy_key_value,value_value);
  PERFORM pg_advisory_xact_lock(hashtextextended(policy_key_value || ':' || scope_type_value || ':' || COALESCE(scope_id_value::text,''),0));
  SELECT h.version INTO current_version FROM policy_configuration_heads h
   WHERE h.policy_key=policy_key_value AND h.scope_type=scope_type_value AND h.scope_id IS NOT DISTINCT FROM scope_id_value FOR UPDATE;
  IF COALESCE(current_version,0)<>expected_version_value THEN RAISE EXCEPTION 'Policy configuration version conflict' USING ERRCODE='40001'; END IF;
  INSERT INTO policy_configuration_versions(id,policy_key,scope_type,scope_id,tenant_id,version,value,actor_id,request_id)
    VALUES(new_id,policy_key_value,scope_type_value,scope_id_value,tenant_id_value,expected_version_value+1,value_value,actor_id_value,request_id_value);
  INSERT INTO policy_configuration_heads(policy_key,scope_type,scope_id,tenant_id,version,version_id)
    VALUES(policy_key_value,scope_type_value,scope_id_value,tenant_id_value,expected_version_value+1,new_id)
    ON CONFLICT (policy_key,scope_type,scope_id) DO UPDATE SET tenant_id=EXCLUDED.tenant_id,version=EXCLUDED.version,version_id=EXCLUDED.version_id,updated_at=now();
  IF tenant_id_value IS NOT NULL THEN
    INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
      VALUES(tenant_id_value,CASE WHEN actor_id_value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN 'USER' ELSE 'SYSTEM' END,actor_id_value,'policy.configuration_updated','policy_configuration',policy_key_value,
             NULL,value_value,request_id_value);
  ELSE
    INSERT INTO platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
      VALUES(actor_id_value,'policy.configuration_updated','policy_configuration',policy_key_value,jsonb_build_object('scope_type',scope_type_value,'version',expected_version_value+1),request_id_value);
  END IF;
  version := expected_version_value+1; value := value_value; RETURN NEXT;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='wasalx_policy_writer') THEN
    CREATE ROLE wasalx_policy_writer NOLOGIN NOBYPASSRLS;
  ELSE
    ALTER ROLE wasalx_policy_writer NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

ALTER FUNCTION app.validate_policy_value(text,jsonb) OWNER TO wasalx_policy_writer;
ALTER FUNCTION app.validate_policy_configuration_version() OWNER TO wasalx_policy_writer;
ALTER FUNCTION app.jsonb_deep_merge(jsonb,jsonb) OWNER TO wasalx_policy_writer;
ALTER FUNCTION app.resolve_policy_configuration(text,uuid,uuid,uuid,uuid,uuid) OWNER TO wasalx_policy_writer;
ALTER FUNCTION app.save_policy_configuration(text,text,uuid,uuid,jsonb,bigint,text,text) OWNER TO wasalx_policy_writer;
REVOKE ALL ON FUNCTION app.validate_policy_value(text,jsonb) FROM PUBLIC,wasalx_app,wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.validate_policy_configuration_version() FROM PUBLIC,wasalx_app,wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.jsonb_deep_merge(jsonb,jsonb) FROM PUBLIC,wasalx_app,wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.reject_policy_version_mutation() FROM PUBLIC,wasalx_app,wasalx_tenant_admin_writer;
GRANT EXECUTE ON FUNCTION app.validate_policy_value(text,jsonb),app.validate_policy_configuration_version(),app.jsonb_deep_merge(jsonb,jsonb),app.reject_policy_version_mutation() TO wasalx_policy_writer;
REVOKE ALL ON FUNCTION app.resolve_policy_configuration(text,uuid,uuid,uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.save_policy_configuration(text,text,uuid,uuid,jsonb,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_policy_configuration(text,uuid,uuid,uuid,uuid,uuid) TO wasalx_app,wasalx_tenant_admin_writer;
GRANT EXECUTE ON FUNCTION app.save_policy_configuration(text,text,uuid,uuid,jsonb,bigint,text,text) TO wasalx_app,wasalx_tenant_admin_writer,wasalx_platform_operations_client;

REVOKE ALL ON public.policy_definitions,public.policy_configuration_versions,public.policy_configuration_heads
  FROM PUBLIC,wasalx_app,wasalx_tenant_admin_writer;
GRANT SELECT ON public.policy_definitions,public.policy_configuration_versions,public.policy_configuration_heads TO wasalx_app;
GRANT USAGE ON SCHEMA public,app TO wasalx_policy_writer;
GRANT SELECT ON public.policy_definitions TO wasalx_policy_writer;
GRANT SELECT,INSERT,UPDATE ON public.policy_configuration_versions,public.policy_configuration_heads TO wasalx_policy_writer;
GRANT INSERT ON public.audit_events,public.platform_operations_audit_events TO wasalx_policy_writer;

INSERT INTO policy_definitions(policy_key,value_schema,default_value) VALUES
 ('workspace.settings','{"type":"object","additionalProperties":false,"properties":{"accent_color":{"type":"string"},"default_theme":{"type":"string"},"group_disclosure_enabled":{"type":"boolean"},"group_disclosure_message":{"type":"string"},"mfa_required_roles":{"type":"array"},"session_timeout_minutes":{"type":"integer"},"privileged_reauth_minutes":{"type":"integer"},"support_access_requires_approval":{"type":"boolean"},"security_policy_state":{"type":"string"},"policy_verified_at":{"type":"string","nullable":true},"policy_verification_evidence_sha256":{"type":"string","nullable":true},"default_locale":{"type":"string","nullable":true},"time_zone":{"type":"string","nullable":true},"contact_email":{"type":"string","nullable":true}}}', '{}'),
 ('routing.policy','{"type":"object","additionalProperties":true}', '{}'),
 ('sla.policy','{"type":"object","additionalProperties":true}', '{}'),
 ('security.policy','{"type":"object","additionalProperties":true}', '{}')
ON CONFLICT (policy_key) DO NOTHING;

INSERT INTO policy_configuration_versions(policy_key,scope_type,scope_id,tenant_id,version,value,actor_id,request_id)
SELECT 'workspace.settings','TENANT',s.tenant_id,s.tenant_id,1,
  jsonb_build_object('accent_color',s.accent_color,'default_theme',s.default_theme,
    'group_disclosure_enabled',s.group_disclosure_enabled,'group_disclosure_message',s.group_disclosure_message,
    'mfa_required_roles',to_jsonb(s.mfa_required_roles),'session_timeout_minutes',s.session_timeout_minutes,
    'privileged_reauth_minutes',s.privileged_reauth_minutes,'support_access_requires_approval',s.support_access_requires_approval,
    'security_policy_state',s.security_policy_state,'policy_verified_at',s.policy_verified_at,
    'policy_verification_evidence_sha256',s.policy_verification_evidence_sha256,'default_locale',s.default_locale,
    'time_zone',s.time_zone,'contact_email',s.contact_email),
  COALESCE(s.updated_by::text,'SYSTEM'),'policy-compatibility-migration'
FROM tenant_settings s
ON CONFLICT DO NOTHING;
INSERT INTO policy_configuration_heads(policy_key,scope_type,scope_id,tenant_id,version,version_id)
SELECT v.policy_key,v.scope_type,v.scope_id,v.tenant_id,v.version,v.id
FROM policy_configuration_versions v WHERE v.request_id='policy-compatibility-migration'
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION app.sync_tenant_settings_policy()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE request_value text := COALESCE(NULLIF(current_setting('app.request_id',true),''),'tenant-settings-compatibility');
DECLARE saved_tenant text := current_setting('app.tenant_id',true);
BEGIN
  PERFORM set_config('app.tenant_id',NEW.tenant_id::text,true);
  PERFORM app.save_policy_configuration('workspace.settings','TENANT',NEW.tenant_id,NEW.tenant_id,
    jsonb_build_object('accent_color',NEW.accent_color,'default_theme',NEW.default_theme,
      'group_disclosure_enabled',NEW.group_disclosure_enabled,'group_disclosure_message',NEW.group_disclosure_message,
      'mfa_required_roles',to_jsonb(NEW.mfa_required_roles),'session_timeout_minutes',NEW.session_timeout_minutes,
      'privileged_reauth_minutes',NEW.privileged_reauth_minutes,'support_access_requires_approval',NEW.support_access_requires_approval,
      'security_policy_state',NEW.security_policy_state,'policy_verified_at',NEW.policy_verified_at,
      'policy_verification_evidence_sha256',NEW.policy_verification_evidence_sha256,'default_locale',NEW.default_locale,
      'time_zone',NEW.time_zone,'contact_email',NEW.contact_email),
    COALESCE((SELECT version FROM policy_configuration_heads WHERE policy_key='workspace.settings' AND scope_type='TENANT' AND scope_id=NEW.tenant_id),0),
    COALESCE(NEW.updated_by::text,'SYSTEM'),request_value);
  PERFORM set_config('app.tenant_id',COALESCE(saved_tenant,''),true);
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.tenant_id',COALESCE(saved_tenant,''),true);
  RAISE;
END $$;
ALTER FUNCTION app.sync_tenant_settings_policy() OWNER TO wasalx_policy_writer;
REVOKE ALL ON FUNCTION app.sync_tenant_settings_policy() FROM PUBLIC,wasalx_app,wasalx_tenant_admin_writer;
GRANT EXECUTE ON FUNCTION app.sync_tenant_settings_policy() TO wasalx_policy_writer;
CREATE TRIGGER tenant_settings_policy_sync AFTER INSERT OR UPDATE ON public.tenant_settings
FOR EACH ROW EXECUTE FUNCTION app.sync_tenant_settings_policy();

-- Revalidate the copied defaults through the same trust boundary used by writes.
DO $$ DECLARE row record; BEGIN
  FOR row IN SELECT policy_key,value FROM policy_configuration_versions LOOP
    PERFORM app.validate_policy_value(row.policy_key,row.value);
  END LOOP;
END $$;
