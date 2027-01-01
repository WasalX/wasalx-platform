-- A proof is single-use for the whole connection, even across origins,
-- revisions, revocation, privacy erasure and bearer expiry. No visitor link.
-- The connector digest already includes tenant and connection. Avoid a cascade
-- from connection deletion that would release live claims.
CREATE TABLE public.web_chat_nonce_claims (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  nonce_hash text NOT NULL CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > claimed_at AND expires_at <= claimed_at + interval '5 minutes'),
  PRIMARY KEY (tenant_id,nonce_hash)
);
CREATE INDEX web_chat_nonce_expiry ON public.web_chat_nonce_claims (tenant_id,expires_at);

CREATE TABLE public.web_chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  connection_version bigint NOT NULL CHECK (connection_version > 0),
  origin_hash text NOT NULL CHECK (origin_hash ~ '^[a-f0-9]{64}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  visitor_address text NOT NULL CHECK (visitor_address ~ '^(anonymous|verified):[a-f0-9]{64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '24 hours'),
  UNIQUE (tenant_id,connection_id,token_hash),
  FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,revision_id)
    REFERENCES public.messaging_connection_revisions(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX web_chat_session_expiry ON public.web_chat_sessions (tenant_id,expires_at);
CREATE INDEX web_chat_session_subject ON public.web_chat_sessions (tenant_id,visitor_address,id);

ALTER TABLE public.web_chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_chat_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.web_chat_sessions
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());

ALTER TABLE public.web_chat_nonce_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_chat_nonce_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.web_chat_nonce_claims
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());

-- Keep the same tenant-only RLS policy as the rest of the control plane.
-- A compromised cleanup query still cannot restore a bearer or release a live proof.
CREATE FUNCTION app.reject_web_chat_reactivation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'web chat credential cannot be reactivated' USING ERRCODE='42501';
END;
$$;
REVOKE ALL ON FUNCTION app.reject_web_chat_reactivation() FROM PUBLIC;
CREATE TRIGGER web_chat_revoke_once BEFORE UPDATE OF revoked_at ON public.web_chat_sessions
  FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL)
  EXECUTE FUNCTION app.reject_web_chat_reactivation();
CREATE TRIGGER web_chat_preserve_proof BEFORE DELETE ON public.web_chat_nonce_claims
  FOR EACH ROW WHEN (OLD.expires_at > statement_timestamp())
  EXECUTE FUNCTION app.reject_web_chat_reactivation();

REVOKE ALL ON public.web_chat_sessions,public.web_chat_nonce_claims
  FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT,INSERT,UPDATE (revoked_at) ON public.web_chat_sessions TO wasalx_app;
GRANT INSERT (tenant_id,nonce_hash,expires_at) ON public.web_chat_nonce_claims TO wasalx_app;
GRANT SELECT (tenant_id,expires_at),DELETE ON public.web_chat_nonce_claims TO wasalx_connector_worker;
GRANT SELECT (tenant_id,id,connection_id,revision_id,visitor_address,issued_at,expires_at,revoked_at),
  DELETE ON public.web_chat_sessions TO wasalx_connector_worker;
