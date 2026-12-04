-- Hold the credential row through the secret write and completion in the caller's transaction.
CREATE FUNCTION app.lock_client_routing_credential(integration_id_value uuid, actor_id_value uuid)
RETURNS TABLE(state text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off
AS $$
  SELECT integration.state
  FROM public.client_routing_integrations integration
  WHERE integration.tenant_id=app.current_tenant_id()
    AND integration.id=integration_id_value
    AND integration.created_by=actor_id_value
    AND integration.provider IN ('ZOHO','HTTP_JSON')
  FOR UPDATE OF integration
$$;

-- Hold the referenced bindings through routing draft creation or activation.
CREATE FUNCTION app.lock_client_routing_integration_bindings(references_value text[])
RETURNS TABLE(secret_reference text, provider text, state text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off
AS $$
  SELECT integration.secret_reference,integration.provider,integration.state
  FROM public.client_routing_integrations integration
  WHERE integration.tenant_id=app.current_tenant_id()
    AND integration.secret_reference=ANY(references_value)
  FOR SHARE OF integration
$$;

REVOKE ALL ON FUNCTION app.lock_client_routing_credential(uuid,uuid),
  app.lock_client_routing_integration_bindings(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_client_routing_credential(uuid,uuid),
  app.lock_client_routing_integration_bindings(text[]) TO wasalx_app;
