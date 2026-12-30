-- Resolve provider-neutral webhook tokens without exposing tenant rows to the
-- public control-api role.  A route is usable only while its connection and
-- adapter are active and it must point at a legacy connection until the
-- neutral worker projection is complete.
CREATE OR REPLACE FUNCTION app.resolve_messaging_webhook_route(
  provider_value text,
  token_hash_value text
)
RETURNS TABLE (
  tenant_id uuid,
  connection_id uuid,
  legacy_connection_id uuid,
  provider text,
  provider_path text,
  hmac_secret_reference text,
  legacy_route_key text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
SET row_security=off
AS $$
  SELECT connection.tenant_id,
         COALESCE(connection.legacy_connection_id, connection.id),
         connection.legacy_connection_id,
         upper(adapter.provider_key),
         route.provider_path,
         legacy.hmac_secret_reference,
         CASE upper(adapter.provider_key)
           WHEN 'WAHA' THEN legacy.route_token_sha256
           ELSE legacy.external_key
         END
    FROM public.messaging_webhook_routes route
    JOIN public.messaging_connections connection
      ON connection.tenant_id=route.tenant_id
     AND connection.id=route.connection_id
    JOIN public.messaging_provider_adapters adapter
      ON adapter.tenant_id=connection.tenant_id
     AND adapter.id=connection.provider_adapter_id
    LEFT JOIN public.webhook_routes legacy
      ON legacy.tenant_id=connection.tenant_id
     AND legacy.connection_id=connection.legacy_connection_id
     AND legacy.provider=upper(adapter.provider_key)
     AND legacy.reservation_release_id IS NULL
     AND legacy.state IN ('ACTIVE','PAUSED')
   WHERE route.route_token_hash=lower(token_hash_value)
     AND lower(adapter.provider_key)=lower(provider_value)
     AND route.state='ACTIVE'
     AND connection.state NOT IN ('REVOKED','FAILED')
     AND adapter.state='ACTIVE'
   ORDER BY route.updated_at DESC, route.id
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION app.resolve_messaging_webhook_route(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_messaging_webhook_route(text,text) TO wasalx_app;
