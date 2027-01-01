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
  WITH candidates AS (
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
     AND legacy.state='ACTIVE'
   WHERE route.route_token_hash=lower(token_hash_value)
     AND lower(adapter.provider_key)=lower(provider_value)
     AND route.state='ACTIVE'
     AND connection.state NOT IN ('REVOKED','FAILED')
     AND adapter.state='ACTIVE'
  )
  SELECT candidate.*
    FROM candidates candidate
   WHERE (SELECT count(*) FROM candidates)=1;
$$;

-- Neutral Meta ingress can be routed to an app-specific HMAC reference even
-- when the app is stored in the operator registry rather than the file.
CREATE OR REPLACE FUNCTION app.resolve_meta_webhook_app_by_secret_reference(reference_value text)
RETURNS TABLE(app_id text, secret_reference text, verify_token_reference text, enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
AS $$
  WITH matches AS (
    SELECT registered.app_id, registered.secret_reference,
           registered.verify_token_reference, registered.enabled
      FROM public.platform_meta_webhook_apps registered
     WHERE registered.secret_reference=reference_value
  )
  SELECT match.*
    FROM matches match
   WHERE (SELECT count(*) FROM matches)=1;
$$;

REVOKE ALL ON FUNCTION app.resolve_messaging_webhook_route(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_messaging_webhook_route(text,text) TO wasalx_app;
REVOKE ALL ON FUNCTION app.resolve_meta_webhook_app_by_secret_reference(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_meta_webhook_app_by_secret_reference(text) TO wasalx_app;
