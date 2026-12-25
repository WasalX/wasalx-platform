-- The operators' stop on sending covers every number, not only linked phones.
-- The connector worker asks this before each official WhatsApp API send; linked
-- phones already ask through app.authorize_waha_outbound_send.
CREATE FUNCTION app.platform_sending_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, app
AS $$
  SELECT enabled FROM app.waha_platform_outbound_control WHERE singleton=true;
$$;
REVOKE ALL ON FUNCTION app.platform_sending_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.platform_sending_enabled() TO wasalx_app,wasalx_connector_worker;
