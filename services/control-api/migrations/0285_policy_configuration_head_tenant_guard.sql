-- Keep a policy head bound to the tenant scope of its selected version.
-- SYSTEM and PLAN rows are global and therefore require a NULL tenant on both
-- sides. Tenant-scoped rows must reference a version from that same tenant.
CREATE OR REPLACE FUNCTION app.enforce_policy_configuration_head_version_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
AS $$
DECLARE version_tenant uuid;
BEGIN
  SELECT version_row.tenant_id INTO version_tenant
    FROM public.policy_configuration_versions version_row
   WHERE version_row.id = NEW.version_id;

  IF NOT FOUND OR version_tenant IS DISTINCT FROM NEW.tenant_id THEN
    RAISE EXCEPTION 'policy configuration head version tenant mismatch'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION app.enforce_policy_configuration_head_version_tenant() OWNER TO wasalx_policy_writer;
REVOKE ALL ON FUNCTION app.enforce_policy_configuration_head_version_tenant() FROM PUBLIC;
CREATE TRIGGER policy_configuration_head_version_tenant_guard
  BEFORE INSERT OR UPDATE OF version_id,tenant_id
  ON public.policy_configuration_heads
  FOR EACH ROW
  EXECUTE FUNCTION app.enforce_policy_configuration_head_version_tenant();
