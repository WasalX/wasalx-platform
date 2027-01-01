-- Only a keyed digest links the attempt to its native mailbox and OAuth client.
-- Keep spent digests until expiry so retries cannot restore a verifier.
CREATE TABLE public.mailbox_oauth_attempts (
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    actor_id uuid NOT NULL,
    instance_id uuid NOT NULL,
    state_digest text NOT NULL CHECK (state_digest ~ '^[A-Za-z0-9_-]{43}$'),
    binding_digest bytea NOT NULL CHECK (octet_length(binding_digest) = 32),
    issued_at timestamptz (3) NOT NULL,
    expires_at timestamptz (3) NOT NULL,
    sealed_state text CHECK (octet_length(sealed_state) BETWEEN 1 AND 512),
    PRIMARY KEY (tenant_id, state_digest),
    FOREIGN KEY (tenant_id, actor_id) REFERENCES public.tenant_memberships (
        tenant_id, user_id
    ) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, instance_id) REFERENCES public.zammad_instances (
        tenant_id, id
    ) ON DELETE CASCADE,
    CHECK (
        isfinite(issued_at) AND expires_at = issued_at + interval '5 minutes'
    )
);

CREATE INDEX mailbox_oauth_expiry ON public.mailbox_oauth_attempts (
    tenant_id, expires_at, state_digest
);
CREATE INDEX mailbox_oauth_actor ON public.mailbox_oauth_attempts (
    tenant_id, actor_id
);
CREATE INDEX mailbox_oauth_instance ON public.mailbox_oauth_attempts (
    tenant_id, instance_id
);

ALTER TABLE public.mailbox_oauth_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mailbox_oauth_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.mailbox_oauth_attempts
USING (tenant_id = app.current_tenant_id()) WITH CHECK (
    tenant_id = app.current_tenant_id()
);
REVOKE ALL ON public.mailbox_oauth_attempts
FROM public, wasalx_provisioner, wasalx_app;
GRANT SELECT, INSERT, UPDATE (sealed_state)
ON public.mailbox_oauth_attempts TO wasalx_app;

-- RLS must reject foreign rows before the privileged membership lookup.
CREATE TRIGGER tenant_actor_membership_guard
AFTER INSERT ON public.mailbox_oauth_attempts
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership(
    'actor_id'
);

CREATE FUNCTION app.guard_mailbox_oauth_attempt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.sealed_state IS NULL OR NEW.issued_at > clock_timestamp()
       OR NEW.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'Invalid mailbox authorization window' USING ERRCODE='22023';
    END IF;
  ELSIF OLD.sealed_state IS NULL OR NEW.sealed_state IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid mailbox authorization transition' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.guard_mailbox_oauth_attempt() FROM public;
CREATE TRIGGER mailbox_oauth_single_use
BEFORE INSERT OR UPDATE OF sealed_state ON public.mailbox_oauth_attempts
FOR EACH ROW EXECUTE FUNCTION app.guard_mailbox_oauth_attempt();

-- Sweep on issue and on the hourly retention tick for idle mailboxes.
-- The retention worker needs no access to the encrypted material.
GRANT SELECT (tenant_id, state_digest, expires_at), DELETE,
UPDATE (sealed_state)
ON public.mailbox_oauth_attempts TO wasalx_tenant_admin_writer;
CREATE FUNCTION app.prune_mailbox_oauth_attempts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = off AS $$
BEGIN
  DELETE FROM public.mailbox_oauth_attempts a
  WHERE a.tenant_id = NEW.tenant_id AND a.state_digest IN (
    SELECT expired.state_digest FROM public.mailbox_oauth_attempts expired
    WHERE expired.tenant_id = NEW.tenant_id
      AND expired.expires_at <= statement_timestamp()
    ORDER BY expired.expires_at, expired.state_digest
    LIMIT 100 FOR UPDATE SKIP LOCKED
  );
  RETURN NULL;
END;
$$;
ALTER FUNCTION app.prune_mailbox_oauth_attempts()
OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.prune_mailbox_oauth_attempts() FROM public;
CREATE TRIGGER mailbox_oauth_issue_cleanup
AFTER INSERT ON public.mailbox_oauth_attempts
FOR EACH ROW EXECUTE FUNCTION app.prune_mailbox_oauth_attempts();
CREATE TRIGGER mailbox_oauth_expiry_cleanup
AFTER UPDATE OF next_sweep_at ON public.retention_policies
FOR EACH ROW WHEN (new.next_sweep_at IS DISTINCT FROM old.next_sweep_at)
EXECUTE FUNCTION app.prune_mailbox_oauth_attempts();
