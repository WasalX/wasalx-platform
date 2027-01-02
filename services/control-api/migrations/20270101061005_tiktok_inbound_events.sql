-- Only the canonical INSERT can allocate a receipt. Even an inbox-only
-- event consumes its provider ID. Never attach a replay to a new source.
CREATE TABLE public.tiktok_inbound_events (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  replay_key bytea NOT NULL CHECK (octet_length(replay_key)=32),
  replay_until timestamptz NOT NULL CHECK (isfinite(replay_until)),
  id uuid,
  inserted_in xid8,
  proof bytea CHECK (octet_length(proof)=32),
  origin text CHECK (origin IN ('APP','WEB')),
  verified_at timestamptz,
  expires_at timestamptz,
  PRIMARY KEY (tenant_id,replay_key),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES public.messaging_messages(tenant_id,id) ON DELETE SET NULL (id),
  CHECK (num_nonnulls(proof,origin,verified_at,expires_at)=0 OR
    (num_nonnulls(id,proof,origin,verified_at,expires_at)=5 AND inserted_in IS NULL
      AND verified_at<expires_at AND expires_at<=replay_until))
);
CREATE INDEX tiktok_replay_expiry ON public.tiktok_inbound_events(tenant_id,replay_until);
ALTER TABLE public.tiktok_inbound_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tiktok_inbound_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tiktok_inbound_events
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.tiktok_inbound_events FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT ON public.tiktok_inbound_events TO wasalx_connector_worker;

-- Scope the replay key to the verified app/business installation, including
-- across disconnect/reconnect. Never copy the external ID or the peer.
CREATE FUNCTION app.allocate_tiktok_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
BEGIN
  IF NULLIF(current_setting('app.tenant_id',true),'') IS NULL THEN RETURN NEW; END IF;
  INSERT INTO public.tiktok_inbound_events(tenant_id,replay_key,replay_until,id,inserted_in)
    SELECT NEW.tenant_id,
      sha256(uuid_send(NEW.tenant_id)||decode(i.identity_digest,'hex')||convert_to(NEW.external_message_id,'UTF8')),
      NEW.sent_at+make_interval(secs=>(r.capability_snapshot->>'customerServiceWindowSeconds')::int),
      NEW.id,pg_current_xact_id()
    FROM public.messaging_conversations v
    JOIN public.messaging_provider_identities i ON i.tenant_id=v.tenant_id AND i.id=v.connection_id
      AND i.provider='tiktok' AND i.action='BIND' AND i.confirmed
    JOIN public.messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id
    JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.id=c.active_revision_id
      AND r.connection_id=c.id AND r.state='ACTIVE'
    WHERE v.tenant_id=NEW.tenant_id AND v.id=NEW.conversation_id
      AND v.tenant_id=app.current_tenant_id();
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'TikTok inbound identity conflict' USING ERRCODE='23505';
END $$;
CREATE TRIGGER tiktok_allocate_event AFTER INSERT ON public.messaging_messages
  FOR EACH ROW WHEN (NEW.direction='INBOUND' AND NEW.legacy_normalized_message_id IS NULL AND NEW.redacted_at IS NULL)
  EXECUTE FUNCTION app.allocate_tiktok_event();

CREATE FUNCTION app.lock_tiktok_installation(connection_value uuid,version_value bigint,identity_value text)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  SELECT true FROM public.messaging_provider_identities
    WHERE tenant_id=app.current_tenant_id() AND id=connection_value AND provider='tiktok'
      AND action='BIND' AND confirmed AND identity_digest=identity_value AND connection_version<=version_value
    FOR SHARE
$$;

-- No direct INSERT or UPDATE grant. A later UPDATE of the canonical source
-- cannot renew its insertion transaction, even after a transaction-ID wrap.
CREATE FUNCTION app.seal_tiktok_event(source_value uuid,proof_value bytea,origin_value text,
  verified_value timestamptz,expires_value timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
BEGIN
  UPDATE public.tiktok_inbound_events SET inserted_in=NULL,proof=proof_value,
    origin=origin_value,verified_at=verified_value,expires_at=expires_value
    WHERE tenant_id=app.current_tenant_id() AND id=source_value AND inserted_in=pg_current_xact_id()
      AND verified_value<=clock_timestamp() AND expires_value>clock_timestamp();
  RETURN FOUND;
END $$;
CREATE TRIGGER tiktok_event_audit AFTER UPDATE OF proof ON public.tiktok_inbound_events
  FOR EACH ROW WHEN (NEW.proof IS NOT NULL) EXECUTE FUNCTION app.audit_messaging_change();

-- A redaction or cascading delete keeps only an expiring anti-replay key.
CREATE FUNCTION app.erase_tiktok_proof() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.inserted_in=NULL;
  NEW.proof=NULL;
  NEW.origin=NULL;
  NEW.verified_at=NULL;
  NEW.expires_at=NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER tiktok_event_unlink BEFORE UPDATE OF id ON public.tiktok_inbound_events
  FOR EACH ROW WHEN (NEW.id IS NULL) EXECUTE FUNCTION app.erase_tiktok_proof();
CREATE FUNCTION app.redact_tiktok_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
BEGIN
  UPDATE public.tiktok_inbound_events SET id=NULL WHERE tenant_id=NEW.tenant_id AND id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER tiktok_event_redaction AFTER UPDATE OF redacted_at ON public.messaging_messages
  FOR EACH ROW WHEN (OLD.redacted_at IS NULL AND NEW.redacted_at IS NOT NULL)
  EXECUTE FUNCTION app.redact_tiktok_event();

CREATE FUNCTION app.purge_tiktok_events() RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  DELETE FROM public.tiktok_inbound_events WHERE tenant_id=app.current_tenant_id() AND replay_until<=statement_timestamp()
    AND (id IS NULL OR NOT app.messaging_privacy_hold_active(tenant_id,'MESSAGING_MESSAGE',id))
$$;
REVOKE ALL ON FUNCTION app.allocate_tiktok_event(),app.erase_tiktok_proof(),app.redact_tiktok_event(),
  app.lock_tiktok_installation(uuid,bigint,text),app.purge_tiktok_events(),
  app.seal_tiktok_event(uuid,bytea,text,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_tiktok_installation(uuid,bigint,text),app.purge_tiktok_events(),
  app.seal_tiktok_event(uuid,bytea,text,timestamptz,timestamptz) TO wasalx_connector_worker;
