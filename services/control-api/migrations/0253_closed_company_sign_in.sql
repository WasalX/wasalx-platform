-- A closed workspace keeps its row, so its company sign-in has to be removed by
-- name: the provider in the identity provider first, then these records. That
-- also lets another workspace use the company's email domains.
GRANT DELETE ON tenant_sign_in_providers,tenant_sign_in_domains TO wasalx_tenant_admin_writer;

CREATE FUNCTION app.closed_company_sign_ins()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
  SELECT closure.tenant_id FROM workspace_closures closure
   WHERE closure.state='CLOSED' AND (
     EXISTS (SELECT 1 FROM tenant_sign_in_providers provider WHERE provider.tenant_id=closure.tenant_id)
     OR EXISTS (SELECT 1 FROM tenant_sign_in_domains entry WHERE entry.tenant_id=closure.tenant_id))
$$;

CREATE FUNCTION app.forget_closed_company_sign_in(tenant_value uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM workspace_closures closure
    WHERE closure.tenant_id=tenant_value AND closure.state='CLOSED') THEN
    RAISE EXCEPTION 'the workspace is not closed' USING ERRCODE='55000';
  END IF;
  DELETE FROM tenant_sign_in_domains WHERE tenant_id=tenant_value;
  DELETE FROM tenant_sign_in_providers WHERE tenant_id=tenant_value;
  -- Two replicas can arrive here together. Only the one that removed it records it.
  IF FOUND THEN
    INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
    VALUES (tenant_value,'SYSTEM','workspace-closure','settings.company_sign_in_removed',
      'tenant',tenant_value::text,'workspace-closure');
  END IF;
END;
$$;

ALTER FUNCTION app.closed_company_sign_ins() OWNER TO wasalx_tenant_admin_writer;
ALTER FUNCTION app.forget_closed_company_sign_in(uuid) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.closed_company_sign_ins() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.forget_closed_company_sign_in(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.closed_company_sign_ins() TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.forget_closed_company_sign_in(uuid) TO wasalx_app;
