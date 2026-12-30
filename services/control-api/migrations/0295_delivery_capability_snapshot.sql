-- Every outbound admission carries the capabilities that were authoritative
-- when it was queued. Existing WhatsApp rows remain valid when no neutral
-- connection projection exists yet.
ALTER TABLE public.delivery_outbox
  ADD COLUMN messaging_capability_snapshot jsonb;

CREATE OR REPLACE FUNCTION app.snapshot_delivery_capabilities()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF NEW.messaging_capability_snapshot IS NULL THEN
    SELECT revision.capability_snapshot
      INTO NEW.messaging_capability_snapshot
      FROM public.messaging_connections connection
      JOIN public.messaging_connection_revisions revision
        ON revision.tenant_id=connection.tenant_id
       AND revision.connection_id=connection.id
       AND revision.state='ACTIVE'
     WHERE connection.tenant_id=NEW.tenant_id
       AND connection.legacy_connection_id=NEW.connection_id
     ORDER BY revision.revision_no DESC
     LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER delivery_outbox_capability_snapshot
BEFORE INSERT ON public.delivery_outbox
FOR EACH ROW EXECUTE FUNCTION app.snapshot_delivery_capabilities();

REVOKE ALL ON FUNCTION app.snapshot_delivery_capabilities() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.snapshot_delivery_capabilities() TO wasalx_connector_worker,wasalx_app;
