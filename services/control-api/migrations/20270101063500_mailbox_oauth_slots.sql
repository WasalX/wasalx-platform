-- An empty mailbox still has a version. Recreating an expired slot must never
-- revive an outstanding redirect, even when no grant exists on either leg.
CREATE TABLE public.mailbox_oauth_slots (
    tenant_id uuid NOT NULL,
    instance_id uuid NOT NULL,
    mailbox_id text NOT NULL CHECK (mailbox_id ~ '^[1-9][0-9]{0,15}$'),
    slot_version uuid NOT NULL DEFAULT gen_random_uuid(),
    retain_until timestamptz NOT NULL CHECK (isfinite(retain_until)),
    PRIMARY KEY (tenant_id, instance_id, mailbox_id),
    FOREIGN KEY (tenant_id, instance_id) REFERENCES public.zammad_instances (
        tenant_id, id
    ) ON DELETE CASCADE
);
CREATE INDEX mailbox_slot_retention ON public.mailbox_oauth_slots (
    tenant_id, retain_until
);

ALTER TABLE public.mailbox_oauth_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mailbox_oauth_slots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.mailbox_oauth_slots
USING (tenant_id = app.current_tenant_id()) WITH CHECK (
    tenant_id = app.current_tenant_id()
);
REVOKE ALL ON public.mailbox_oauth_slots
FROM public, wasalx_app, wasalx_provisioner, wasalx_connector_worker;
GRANT SELECT, INSERT (tenant_id, instance_id, mailbox_id, retain_until),
UPDATE (slot_version, retain_until)
ON public.mailbox_oauth_slots TO wasalx_app;
GRANT SELECT, DELETE, UPDATE (slot_version)
ON public.mailbox_oauth_slots TO wasalx_tenant_admin_writer;

-- Cover every grant removal, including cascading deletes and old writers
-- during upgrades. Never create metadata when erasing a workspace.
CREATE FUNCTION app.maintain_mailbox_oauth_slots() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = off AS $$
BEGIN
  IF TG_TABLE_NAME='mailbox_oauth_grants' THEN
    UPDATE public.mailbox_oauth_slots SET slot_version=DEFAULT
    WHERE tenant_id=OLD.tenant_id AND instance_id=OLD.instance_id AND mailbox_id=OLD.mailbox_id;
  ELSIF TG_TABLE_NAME='tenants' THEN
    DELETE FROM public.mailbox_oauth_slots WHERE tenant_id=NEW.id;
  ELSIF TG_TABLE_NAME='workspace_closures' THEN
    DELETE FROM public.mailbox_oauth_slots WHERE tenant_id=NEW.tenant_id;
  ELSE
    DELETE FROM public.mailbox_oauth_slots s
    WHERE s.tenant_id=NEW.tenant_id AND s.retain_until<=statement_timestamp()
      AND (s.instance_id,s.mailbox_id) IN (
        SELECT instance_id,mailbox_id FROM public.mailbox_oauth_slots
        WHERE tenant_id=NEW.tenant_id AND retain_until<=statement_timestamp()
        ORDER BY retain_until LIMIT 100
      );
  END IF;
  RETURN NULL;
END;
$$;
ALTER FUNCTION app.maintain_mailbox_oauth_slots()
OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.maintain_mailbox_oauth_slots() FROM public;

CREATE TRIGGER mailbox_slot_removal
AFTER DELETE ON public.mailbox_oauth_grants
FOR EACH ROW EXECUTE FUNCTION app.maintain_mailbox_oauth_slots();
CREATE TRIGGER mailbox_slot_closure
AFTER UPDATE OF state ON public.workspace_closures
FOR EACH ROW WHEN (new.state = 'STOPPING')
EXECUTE FUNCTION app.maintain_mailbox_oauth_slots();
CREATE TRIGGER mailbox_slot_deleting
AFTER UPDATE OF state ON public.tenants
FOR EACH ROW WHEN (new.state = 'DELETING')
EXECUTE FUNCTION app.maintain_mailbox_oauth_slots();
CREATE TRIGGER mailbox_slot_retention_cleanup
AFTER UPDATE OF next_sweep_at ON public.retention_policies
FOR EACH ROW WHEN (new.next_sweep_at IS DISTINCT FROM old.next_sweep_at)
EXECUTE FUNCTION app.maintain_mailbox_oauth_slots();
