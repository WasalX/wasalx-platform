-- Keep legacy fingerprint selection inside each existing operator database role.
CREATE FUNCTION app.provisioning_request_digest(
  action_value text, target_value uuid, key_value text, canonical text, legacy text, actor_value text
) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT CASE WHEN canonical<>legacy AND EXISTS (
    SELECT 1 FROM public.provisioning_operator_requests r
    WHERE r.idempotency_key=key_value AND r.actor_subject=actor_value
      AND r.action=action_value AND r.tenant_id=target_value AND r.request_sha256=legacy
  ) THEN legacy ELSE canonical END
$$;
CREATE FUNCTION app.support_request_digest(
  action_value text, target_value uuid, key_value text, canonical text, legacy text, actor_value text
) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT CASE WHEN canonical<>legacy AND EXISTS (
    SELECT 1 FROM public.platform_support_operator_requests r
    WHERE r.idempotency_key=key_value AND r.operator_subject=actor_value AND r.action=action_value
      AND CASE action_value WHEN 'REQUEST' THEN r.tenant_id=target_value
                           WHEN 'CANCEL' THEN r.support_request_id=target_value ELSE false END
      AND r.request_sha256=legacy
  ) THEN legacy ELSE canonical END
$$;
CREATE FUNCTION app.platform_request_digest(
  tenant_value uuid, connection_value uuid, key_value text, canonical text, legacy text, actor_value text
) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT CASE WHEN canonical<>legacy AND (
    CASE WHEN connection_value IS NULL THEN EXISTS (
      SELECT 1 FROM public.platform_metering_operator_requests r
      WHERE r.idempotency_key=key_value AND r.operator_subject=actor_value
        AND r.action='SET_QUOTA' AND r.tenant_id=tenant_value AND r.request_sha256=legacy
    ) ELSE EXISTS (
      SELECT 1 FROM public.meta_routing_reviews r
      WHERE r.idempotency_key=key_value AND r.operator_subject=actor_value
        AND r.tenant_id=tenant_value AND r.connection_id=connection_value AND r.request_sha256=legacy
    ) END
  ) THEN legacy ELSE canonical END
$$;

GRANT CREATE ON SCHEMA app TO wasalx_provisioning_executor,wasalx_support_executor;
ALTER FUNCTION app.provisioning_request_digest(text,uuid,text,text,text,text) OWNER TO wasalx_provisioning_executor;
ALTER FUNCTION app.support_request_digest(text,uuid,text,text,text,text) OWNER TO wasalx_support_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_provisioning_executor,wasalx_support_executor;

REVOKE ALL ON FUNCTION app.provisioning_request_digest(text,uuid,text,text,text,text),
  app.support_request_digest(text,uuid,text,text,text,text),
  app.platform_request_digest(uuid,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.provisioning_request_digest(text,uuid,text,text,text,text) TO wasalx_provisioning_client;
GRANT EXECUTE ON FUNCTION app.support_request_digest(text,uuid,text,text,text,text) TO wasalx_support_client;
GRANT EXECUTE ON FUNCTION app.platform_request_digest(uuid,uuid,text,text,text,text) TO wasalx_platform_operations_client;