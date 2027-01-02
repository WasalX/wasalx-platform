-- Callers already hold the connection lock. Do not disclose the installation,
-- accept a newer claim, or grant either service SELECT on the identity table.
CREATE FUNCTION app.lock_confirmed_messaging_identity(
  tenant_value uuid, connection_value uuid, claim_version text,
  provider_value text, digest_value text, claim_value uuid
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  SELECT EXISTS (
    SELECT FROM public.messaging_provider_identities
     WHERE tenant_id=app.current_tenant_id() AND tenant_id=tenant_value AND id=connection_value
       AND connection_version::text=claim_version AND provider=provider_value
       AND identity_digest=digest_value AND claim_id=claim_value
       AND action='BIND' AND confirmed
     FOR SHARE
  )
$$;
ALTER FUNCTION app.lock_confirmed_messaging_identity(uuid,uuid,text,text,text,uuid)
  OWNER TO wasalx_messaging_identity_executor;
REVOKE ALL ON FUNCTION app.lock_confirmed_messaging_identity(uuid,uuid,text,text,text,uuid)
  FROM PUBLIC,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.lock_confirmed_messaging_identity(uuid,uuid,text,text,text,uuid)
  TO wasalx_app,wasalx_connector_worker;

-- A preissue belongs to one pending installation. Never carry it into
-- reconciliation under a replacement claim, unbind or a later installation.
ALTER TABLE public.messaging_provider_identities
  ADD COLUMN preissued_route_sha256 text CHECK (preissued_route_sha256 ~ '^[a-f0-9]{64}$');
CREATE FUNCTION app.clear_preissued_messaging_route() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.preissued_route_sha256 := NULL;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.clear_preissued_messaging_route() FROM PUBLIC;
CREATE TRIGGER messaging_identity_route_change BEFORE UPDATE OF claim_id
  ON public.messaging_provider_identities FOR EACH ROW
  WHEN (OLD.claim_id IS DISTINCT FROM NEW.claim_id)
  EXECUTE FUNCTION app.clear_preissued_messaging_route();

-- The application cannot read or modify the pending digest directly.
-- A confirmed claim can only consume its existing digest, never set one.
CREATE FUNCTION app.transition_preissued_messaging_route(
  tenant_value uuid, connection_value uuid, claim_version text, provider_value text,
  claim_value uuid, digest_value text, consume boolean
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  UPDATE public.messaging_provider_identities
     SET preissued_route_sha256=CASE WHEN NOT consume THEN digest_value END,
         updated_at=clock_timestamp()
   WHERE tenant_id=app.current_tenant_id() AND tenant_id=tenant_value AND id=connection_value
     AND connection_version::text=claim_version AND provider=provider_value
     AND action='BIND' AND claim_id=claim_value AND confirmed=consume
     AND app.lock_current_active_tenant_for_event_admission()
     AND digest_value ~ '^[a-f0-9]{64}$'
     AND NULLIF(current_setting('app.actor_id',true),'') IS NOT NULL
     AND NULLIF(current_setting('app.request_id',true),'') IS NOT NULL
     AND ((NOT consume AND preissued_route_sha256 IS NULL)
          OR (consume AND preissued_route_sha256=digest_value))
  RETURNING true
$$;
ALTER FUNCTION app.transition_preissued_messaging_route(uuid,uuid,text,text,uuid,text,boolean)
  OWNER TO wasalx_messaging_identity_executor;
REVOKE ALL ON FUNCTION app.transition_preissued_messaging_route(uuid,uuid,text,text,uuid,text,boolean)
  FROM PUBLIC,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.transition_preissued_messaging_route(uuid,uuid,text,text,uuid,text,boolean)
  TO wasalx_app;
