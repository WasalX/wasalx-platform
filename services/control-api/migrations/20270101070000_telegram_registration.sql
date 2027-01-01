-- Telegram receives the route only after the bot credential has been stored.
-- The application retains no UPDATE privilege on the digest. Keep the
-- WRITING route_id trigger and the Twilio writer's authority unchanged.
-- An expired stage can disappear before reconciliation. Never let another
-- stage under the same pending claim authorize another provider call.
ALTER TABLE public.messaging_provider_identities ADD COLUMN telegram_registration_claim_id uuid;

CREATE FUNCTION app.assign_telegram_route_id() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF OLD.provider<>'telegram' OR OLD.state<>'READY' OR OLD.owner_id IS NULL
     OR OLD.route_id IS NOT NULL OR OLD.route_token_sha256 IS NOT NULL
     OR NEW.route_token_sha256 IS NULL OR OLD.expires_at<=clock_timestamp() THEN
    RAISE EXCEPTION 'messaging route unavailable' USING ERRCODE='40001';
  END IF;
  NEW.route_id := gen_random_uuid();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.assign_telegram_route_id() FROM PUBLIC;
CREATE TRIGGER telegram_registration_id BEFORE UPDATE OF route_token_sha256
  ON public.messaging_credential_stages FOR EACH ROW EXECUTE FUNCTION app.assign_telegram_route_id();
CREATE TRIGGER telegram_registration_audit AFTER UPDATE OF route_token_sha256
  ON public.messaging_credential_stages FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

GRANT SELECT (tenant_id,owner_id,connection_version,provider,binding_sha256,id,state,fields,
              route_token_sha256,route_id,expires_at), UPDATE (route_token_sha256)
  ON public.messaging_credential_stages TO wasalx_messaging_identity_executor;

-- The caller has already locked the reservation and matched the verified
-- identity through transition_messaging_identity. Pin that pending operation
-- again in the write. The digest survives a lost registration acknowledgement.
CREATE FUNCTION app.claim_telegram_registration(
  tenant_value uuid, connection_value uuid, version_value bigint, binding_value text,
  stage_value uuid, claim_value uuid, digest_value text
) RETURNS uuid LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  WITH issued AS (
    UPDATE public.messaging_credential_stages s SET route_token_sha256=digest_value
      FROM public.messaging_provider_identities i
     WHERE s.tenant_id=tenant_value AND s.tenant_id=app.current_tenant_id()
       AND s.owner_id=connection_value AND s.connection_version=version_value
       AND s.binding_sha256=binding_value AND s.provider='telegram' AND s.id=stage_value
       AND s.state='READY' AND s.fields=ARRAY['primary']
       AND s.route_token_sha256 IS NULL AND s.route_id IS NULL
       AND s.expires_at>clock_timestamp()+interval '1 minute'
       AND i.tenant_id=s.tenant_id AND i.id=s.owner_id AND i.connection_version=s.connection_version
       AND i.provider=s.provider AND i.action='BIND' AND NOT i.confirmed AND i.claim_id=claim_value
       AND i.telegram_registration_claim_id IS DISTINCT FROM claim_value
       AND digest_value ~ '^[0-9a-f]{64}$'
       AND NULLIF(current_setting('app.actor_id',true),'') IS NOT NULL
       AND NULLIF(current_setting('app.request_id',true),'') IS NOT NULL
     RETURNING s.route_id
  )
  UPDATE public.messaging_provider_identities i
     SET telegram_registration_claim_id=claim_value,updated_at=clock_timestamp()
    FROM issued
   WHERE i.tenant_id=tenant_value AND i.id=connection_value AND i.claim_id=claim_value
     AND i.telegram_registration_claim_id IS DISTINCT FROM claim_value
   RETURNING issued.route_id
$$;
ALTER FUNCTION app.claim_telegram_registration(uuid,uuid,bigint,text,uuid,uuid,text)
  OWNER TO wasalx_messaging_identity_executor;
REVOKE ALL ON FUNCTION app.claim_telegram_registration(uuid,uuid,bigint,text,uuid,uuid,text)
  FROM PUBLIC,wasalx_connector_worker,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.claim_telegram_registration(uuid,uuid,bigint,text,uuid,uuid,text)
  TO wasalx_app;
