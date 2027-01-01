-- Revision settings can be written by the connector. Only the control plane
-- may attest to a verified OAuth binding. Revocation advances the parent
-- version, and erasing a revision under its privacy guard erases this proof.
CREATE TABLE public.meta_social_grants (
  tenant_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  connection_id uuid NOT NULL,
  connection_version bigint NOT NULL CHECK (connection_version>2),
  channel_version bigint NOT NULL CHECK (channel_version>0),
  adapter_version bigint NOT NULL CHECK (adapter_version>0),
  provider text NOT NULL CHECK (provider IN ('instagram','messenger')),
  auth_mode text NOT NULL CHECK (auth_mode IN ('INSTAGRAM_LOGIN','PAGE_OAUTH')),
  app_id text NOT NULL CHECK (app_id ~ '^[1-9][0-9]{4,31}$'),
  account_id text NOT NULL CHECK (account_id ~ '^[1-9][0-9]{4,31}$'),
  page_id text CHECK (page_id ~ '^[1-9][0-9]{4,31}$'),
  graph_version text NOT NULL CHECK (graph_version ~ '^v[1-9][0-9]{0,2}[.][0-9]{1,3}$'),
  secret_reference text NOT NULL CHECK (secret_reference ~
    ('^secret://'||tenant_id::text||'/connections/'||connection_id::text||'/meta/rotations/[0-9a-f]{64}$')),
  issued_at bigint NOT NULL CHECK (issued_at>0),
  expires_at bigint CHECK (expires_at>issued_at AND expires_at<=253402300799),
  CHECK ((auth_mode='PAGE_OAUTH' AND page_id IS NOT NULL AND
          (provider='instagram' OR account_id=page_id)) OR
         (auth_mode='INSTAGRAM_LOGIN' AND provider='instagram' AND page_id IS NULL AND expires_at IS NOT NULL)),
  UNIQUE (tenant_id,connection_id,connection_version),
  FOREIGN KEY (tenant_id,id) REFERENCES public.messaging_connection_revisions(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,connection_id) REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE
);

ALTER TABLE public.meta_social_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_social_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.meta_social_grants
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.meta_social_grants FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT,INSERT ON public.meta_social_grants TO wasalx_app;
GRANT SELECT ON public.meta_social_grants TO wasalx_connector_worker;
GRANT SELECT (tenant_id,id,channel_key,state,version,default_capabilities)
  ON public.messaging_channel_types TO wasalx_connector_worker;
GRANT SELECT (tenant_id,id,channel_type_id,provider_key,state,version,capability_snapshot,configuration_schema)
  ON public.messaging_provider_adapters TO wasalx_connector_worker;

CREATE TRIGGER meta_social_grant_privacy BEFORE INSERT OR DELETE ON public.meta_social_grants
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER meta_social_grant_audit AFTER INSERT OR DELETE ON public.meta_social_grants
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();
