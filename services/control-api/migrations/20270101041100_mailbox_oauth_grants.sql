-- One slot per native mailbox, including across provider changes.
CREATE TABLE public.mailbox_oauth_grants (
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    instance_id uuid NOT NULL,
    mailbox_id text NOT NULL CHECK (mailbox_id ~ '^[1-9][0-9]{0,15}$'),
    actor_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    generation integer NOT NULL CHECK (generation > 0),
    binding_digest bytea NOT NULL CHECK (octet_length(binding_digest) = 32),
    sealed_grant text CHECK (octet_length(sealed_grant) BETWEEN 1 AND 196608),
    claim_digest bytea CHECK (octet_length(claim_digest) = 32),
    expires_at timestamptz (3) CHECK (isfinite(expires_at)),
    updated_at timestamptz (3) NOT NULL DEFAULT clock_timestamp(),
    retain_until timestamptz (3) NOT NULL CHECK (isfinite(retain_until)),
    PRIMARY KEY (tenant_id, instance_id, mailbox_id),
    UNIQUE (tenant_id, grant_id),
    FOREIGN KEY (tenant_id, instance_id) REFERENCES public.zammad_instances (
        tenant_id, id
    ) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, actor_id) REFERENCES public.tenant_memberships (
        tenant_id, user_id
    ) ON DELETE CASCADE,
    CHECK ((sealed_grant IS NULL) = (expires_at IS NULL)),
    CHECK (sealed_grant IS NULL OR claim_digest IS NULL)
);
CREATE INDEX mailbox_grant_actor ON public.mailbox_oauth_grants (
    tenant_id, actor_id
);
CREATE INDEX mailbox_grant_retention ON public.mailbox_oauth_grants (
    tenant_id, retain_until
);

ALTER TABLE public.mailbox_oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mailbox_oauth_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.mailbox_oauth_grants
USING (tenant_id = app.current_tenant_id()) WITH CHECK (
    tenant_id = app.current_tenant_id()
);
REVOKE ALL ON public.mailbox_oauth_grants
FROM public, wasalx_app, wasalx_provisioner, wasalx_connector_worker;
GRANT SELECT, INSERT, DELETE, UPDATE (
    sealed_grant, claim_digest, expires_at, generation, updated_at, retain_until
) ON public.mailbox_oauth_grants TO wasalx_app;
-- RLS must reject foreign inserts before the privileged membership lookup.
CREATE TRIGGER tenant_actor_membership_guard
AFTER INSERT ON public.mailbox_oauth_grants
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership(
    'actor_id'
);

-- The maintenance role never reads a credential or binding.
GRANT DELETE, SELECT (tenant_id, actor_id, retain_until, grant_id)
ON public.mailbox_oauth_grants TO wasalx_tenant_admin_writer;
CREATE FUNCTION app.purge_mailbox_oauth_grants() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = off AS $$
BEGIN
  IF TG_TABLE_NAME='tenants' THEN
    DELETE FROM public.mailbox_oauth_grants WHERE tenant_id=NEW.id;
    DELETE FROM public.mailbox_oauth_attempts WHERE tenant_id=NEW.id;
  ELSIF TG_TABLE_NAME='workspace_closures' THEN
    DELETE FROM public.mailbox_oauth_attempts WHERE tenant_id=NEW.tenant_id;
    DELETE FROM public.mailbox_oauth_grants WHERE tenant_id=NEW.tenant_id;
  ELSIF TG_TABLE_NAME='native_membership_projections' THEN
    DELETE FROM public.mailbox_oauth_grants
    WHERE tenant_id=NEW.tenant_id AND actor_id=NEW.user_id;
  ELSE
    DELETE FROM public.mailbox_oauth_grants g
    WHERE g.tenant_id=NEW.tenant_id AND g.retain_until<=statement_timestamp()
      AND g.grant_id IN (
        SELECT grant_id FROM public.mailbox_oauth_grants
        WHERE tenant_id=NEW.tenant_id AND retain_until<=statement_timestamp()
        ORDER BY retain_until LIMIT 100
      );
  END IF;
  RETURN NULL;
END;
$$;
ALTER FUNCTION app.purge_mailbox_oauth_grants()
OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.purge_mailbox_oauth_grants() FROM public;
-- A closed workspace may remain suspended without physical storage removal.
CREATE TRIGGER mailbox_grant_closure
AFTER UPDATE OF state ON public.workspace_closures
FOR EACH ROW WHEN (new.state = 'STOPPING')
EXECUTE FUNCTION app.purge_mailbox_oauth_grants();
CREATE TRIGGER mailbox_grant_deleting
AFTER UPDATE OF state ON public.tenants
FOR EACH ROW WHEN (new.state = 'DELETING')
EXECUTE FUNCTION app.purge_mailbox_oauth_grants();
CREATE TRIGGER mailbox_grant_membership_change
AFTER UPDATE ON public.native_membership_projections
FOR EACH ROW WHEN (
    new.revision IS DISTINCT FROM old.revision
    OR new.member_state <> 'ACTIVE'
    OR new.native_user_id IS DISTINCT FROM old.native_user_id
    OR new.zammad_instance_id IS DISTINCT FROM old.zammad_instance_id
)
EXECUTE FUNCTION app.purge_mailbox_oauth_grants();
CREATE TRIGGER mailbox_grant_retention_cleanup
AFTER UPDATE OF next_sweep_at ON public.retention_policies
FOR EACH ROW WHEN (new.next_sweep_at IS DISTINCT FROM old.next_sweep_at)
EXECUTE FUNCTION app.purge_mailbox_oauth_grants();
