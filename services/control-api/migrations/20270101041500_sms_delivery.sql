-- The existing outbox is the send reservation and aggregate. Its source SMS
-- supplies both addresses. Never copy contacts, message content or wire bodies.
CREATE TABLE public.sms_submissions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL, -- outbox delivery
  attempt_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  source_id uuid NOT NULL,
  recipient_binding bytea NOT NULL CHECK (octet_length(recipient_binding)=32),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$'),
  outcome text NOT NULL CHECK (outcome IN ('ACCEPTED','PARTIAL','UNKNOWN','REJECTED')),
  error_codes text[] NOT NULL CHECK (array_to_string(error_codes,',') ~ '^([0-9]{1,5}(,[0-9]{1,5})*)?$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,attempt_id),
  UNIQUE (tenant_id,connection_id,id,attempt_id),
  FOREIGN KEY (tenant_id,attempt_id) REFERENCES public.delivery_attempts(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,id) REFERENCES public.delivery_outbox(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,connection_id) REFERENCES public.messaging_connections(tenant_id,id),
  FOREIGN KEY (tenant_id,revision_id) REFERENCES public.messaging_connection_revisions(tenant_id,id),
  FOREIGN KEY (tenant_id,source_id) REFERENCES public.messaging_messages(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX sms_submission_delivery ON public.sms_submissions (tenant_id,id);
CREATE INDEX sms_submission_source ON public.sms_submissions (tenant_id,source_id);

-- Match only within one random delivery ID, including on participant export
-- or erasure if the canonical address has since changed.
CREATE FUNCTION app.sms_recipient_binding(delivery_value uuid,recipient_value text)
RETURNS bytea LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT sha256(uuid_send(delivery_value)||convert_to(recipient_value,'UTF8'))
$$;
REVOKE ALL ON FUNCTION app.sms_recipient_binding(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sms_recipient_binding(uuid,text) TO wasalx_connector_worker;

CREATE TABLE public.sms_delivery_parts (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  position integer NOT NULL CHECK (position>0),
  external_id text NOT NULL CHECK (external_id COLLATE "C" ~ '^[A-Za-z0-9-]{1,128}$'),
  status text CHECK (status IN ('SENT','DELIVERED','FAILED')),
  received_at timestamptz CHECK (isfinite(received_at)),
  CHECK ((status IS NULL)=(received_at IS NULL)),
  PRIMARY KEY (tenant_id,connection_id,external_id),
  UNIQUE (tenant_id,attempt_id,position),
  FOREIGN KEY (tenant_id,connection_id,delivery_id,attempt_id)
    REFERENCES public.sms_submissions(tenant_id,connection_id,id,attempt_id) ON DELETE CASCADE
);

-- Independent of revision changes and of any personal data being erased.
CREATE TABLE public.sms_webhook_nonces (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  nonce_digest bytea NOT NULL CHECK (octet_length(nonce_digest)=32),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  PRIMARY KEY (tenant_id,connection_id,nonce_digest),
  FOREIGN KEY (tenant_id,connection_id) REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX sms_nonce_expiry ON public.sms_webhook_nonces(tenant_id,expires_at);

ALTER TABLE public.sms_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sms_submissions
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
ALTER TABLE public.sms_delivery_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_delivery_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sms_delivery_parts
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
ALTER TABLE public.sms_webhook_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_webhook_nonces FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sms_webhook_nonces
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());

REVOKE ALL ON public.sms_submissions,public.sms_delivery_parts,public.sms_webhook_nonces
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT SELECT,INSERT,DELETE ON public.sms_submissions TO wasalx_connector_worker;
GRANT SELECT,INSERT,UPDATE(status,received_at) ON public.sms_delivery_parts TO wasalx_connector_worker;
-- The worker may sweep expired digests but cannot unclaim a live nonce.
CREATE FUNCTION app.claim_sms_nonce(tenant_value uuid,connection_value uuid,nonce_value text,until_value timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
BEGIN
  IF tenant_value IS DISTINCT FROM app.current_tenant_id() OR NOT isfinite(until_value)
    OR until_value<date_trunc('milliseconds',clock_timestamp()) OR nonce_value COLLATE "C" !~ '^[a-zA-Z0-9_-]{1,128}$' THEN
    RAISE EXCEPTION 'Invalid SMS replay window' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.sms_webhook_nonces (tenant_id,connection_id,nonce_digest,expires_at)
    VALUES (tenant_value,connection_value,sha256(convert_to(nonce_value,'UTF8')),until_value)
    ON CONFLICT (tenant_id,connection_id,nonce_digest) DO UPDATE SET expires_at=excluded.expires_at
      WHERE sms_webhook_nonces.expires_at<date_trunc('milliseconds',statement_timestamp());
  IF until_value<date_trunc('milliseconds',clock_timestamp()) THEN
    RAISE EXCEPTION 'SMS replay window expired' USING ERRCODE='23514';
  END IF;
  RETURN FOUND;
END $$;
CREATE FUNCTION app.purge_expired_sms_nonces() RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
  DELETE FROM public.sms_webhook_nonces WHERE tenant_id=app.current_tenant_id() AND expires_at<date_trunc('milliseconds',statement_timestamp())
$$;
REVOKE ALL ON FUNCTION app.claim_sms_nonce(uuid,uuid,text,timestamptz),app.purge_expired_sms_nonces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_sms_nonce(uuid,uuid,text,timestamptz),app.purge_expired_sms_nonces()
  TO wasalx_connector_worker;

CREATE TRIGGER sms_submission_privacy BEFORE INSERT OR DELETE ON public.sms_submissions
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER sms_part_privacy BEFORE INSERT OR UPDATE ON public.sms_delivery_parts
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER sms_submission_audit AFTER INSERT OR DELETE ON public.sms_submissions
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();
CREATE TRIGGER sms_part_audit AFTER INSERT OR UPDATE OR DELETE ON public.sms_delivery_parts
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

-- Lock the catalog without giving the worker UPDATE access to it.
CREATE FUNCTION app.lock_sms_binding(connection_value uuid,revision_value uuid,
  version_value bigint,provider_value text)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
  SELECT true FROM public.messaging_connections c
  JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
    AND r.id=c.active_revision_id AND r.state='ACTIVE'
  JOIN public.messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
    AND t.channel_key='SMS' AND t.state='ACTIVE'
  JOIN public.messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
    AND a.channel_type_id=t.id AND a.state='ACTIVE'
  WHERE c.tenant_id=app.current_tenant_id() AND c.id=connection_value
    AND c.version=version_value AND c.state='WORKING' AND c.legacy_connection_id IS NULL
    AND r.id=revision_value AND a.provider_key=provider_value
    AND app.lock_current_active_tenant_for_event_admission()
  FOR SHARE OF c,r,t,a
$$;
REVOKE ALL ON FUNCTION app.lock_sms_binding(uuid,uuid,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_sms_binding(uuid,uuid,bigint,text) TO wasalx_connector_worker;
