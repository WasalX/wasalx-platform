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
   WHERE version_row.id = NEW.version_id
   FOR SHARE;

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

-- A notice acknowledgement has its own tenant key, so the notice foreign key
-- cannot enforce the tenant relationship by itself. Global notices remain
-- acknowledgeable by every tenant, while tenant notices are tenant-bound.
CREATE OR REPLACE FUNCTION app.enforce_platform_notice_acknowledgement_notice_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE notice_tenant uuid;
BEGIN
  SELECT notice.tenant_id INTO notice_tenant
    FROM public.platform_notices notice
   WHERE notice.id = NEW.notice_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'platform notice does not exist'
      USING ERRCODE = '23514';
  END IF;
  IF notice_tenant IS NOT NULL AND notice_tenant IS DISTINCT FROM NEW.tenant_id THEN
    RAISE EXCEPTION 'platform notice acknowledgement tenant mismatch'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.enforce_platform_notice_tenant_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     AND EXISTS (
       SELECT 1
         FROM public.platform_notice_acknowledgements acknowledgement
        WHERE acknowledgement.notice_id = OLD.id
          AND acknowledgement.tenant_id IS DISTINCT FROM NEW.tenant_id
     ) THEN
    RAISE EXCEPTION 'platform notice tenant conflicts with existing acknowledgements'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION app.enforce_platform_notice_acknowledgement_notice_tenant() OWNER TO wasalx_policy_writer;
ALTER FUNCTION app.enforce_platform_notice_tenant_update() OWNER TO wasalx_policy_writer;
REVOKE ALL ON FUNCTION app.enforce_platform_notice_acknowledgement_notice_tenant() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.enforce_platform_notice_tenant_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.enforce_platform_notice_acknowledgement_notice_tenant() TO wasalx_policy_writer;
GRANT EXECUTE ON FUNCTION app.enforce_platform_notice_tenant_update() TO wasalx_policy_writer;
GRANT SELECT ON public.platform_notices,public.platform_notice_acknowledgements TO wasalx_policy_writer;
CREATE POLICY platform_notice_ack_guard_visible ON public.platform_notice_acknowledgements
  FOR SELECT TO wasalx_policy_writer USING (true);

CREATE TRIGGER platform_notice_acknowledgement_notice_tenant_guard
  BEFORE INSERT OR UPDATE
  ON public.platform_notice_acknowledgements
  FOR EACH ROW
  EXECUTE FUNCTION app.enforce_platform_notice_acknowledgement_notice_tenant();
CREATE TRIGGER platform_notice_tenant_update_guard
  BEFORE UPDATE
  ON public.platform_notices
  FOR EACH ROW
  EXECUTE FUNCTION app.enforce_platform_notice_tenant_update();
