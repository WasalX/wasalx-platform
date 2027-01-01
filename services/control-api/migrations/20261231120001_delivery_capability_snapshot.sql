-- Every outbound admission carries the capabilities that were authoritative
-- when it was queued. Existing WhatsApp rows remain valid when no neutral
-- connection projection exists yet.
ALTER TABLE public.delivery_outbox
  ADD COLUMN messaging_capability_snapshot jsonb;

CREATE OR REPLACE FUNCTION app.is_valid_channel_capabilities(value jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,public,app,pg_temp
AS $$
  SELECT value IS NULL OR (
    jsonb_typeof(value)='object'
    AND octet_length(value::text)<=16384
    AND CASE WHEN jsonb_typeof(value)='object'
         THEN (SELECT count(*) FROM jsonb_object_keys(value))=10
         ELSE false END
    AND jsonb_typeof(value->'text')='boolean'
    AND jsonb_typeof(value->'media')='boolean'
    AND jsonb_typeof(value->'location')='boolean'
    AND jsonb_typeof(value->'templates')='boolean'
    AND jsonb_typeof(value->'flows')='boolean'
    AND jsonb_typeof(value->'reactions')='boolean'
    AND jsonb_typeof(value->'groups')='boolean'
    AND jsonb_typeof(value->'direct')='boolean'
    AND jsonb_typeof(value->'choices')='string'
    AND value->>'choices' IN ('NONE','BUTTONS','NUMBERED_TEXT')
    AND (jsonb_typeof(value->'customerServiceWindowSeconds')='null'
      OR CASE WHEN jsonb_typeof(value->'customerServiceWindowSeconds')='number'
         THEN (value->>'customerServiceWindowSeconds')::numeric>=0
          AND (value->>'customerServiceWindowSeconds')::numeric<=9007199254740991
          AND (value->>'customerServiceWindowSeconds')::numeric=trunc((value->>'customerServiceWindowSeconds')::numeric)
         ELSE false END)
  );
$$;

ALTER TABLE public.delivery_outbox
  ADD CONSTRAINT delivery_outbox_messaging_capability_snapshot_check
  CHECK (app.is_valid_channel_capabilities(messaging_capability_snapshot));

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
  IF NEW.messaging_capability_snapshot IS NOT NULL
     AND NOT app.is_valid_channel_capabilities(NEW.messaging_capability_snapshot) THEN
    RAISE EXCEPTION 'delivery capability snapshot is invalid' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER delivery_outbox_capability_snapshot
BEFORE INSERT ON public.delivery_outbox
FOR EACH ROW EXECUTE FUNCTION app.snapshot_delivery_capabilities();

CREATE OR REPLACE FUNCTION app.preserve_delivery_capability_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF NEW.messaging_capability_snapshot IS DISTINCT FROM OLD.messaging_capability_snapshot THEN
    RAISE EXCEPTION 'delivery capability snapshots are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER delivery_outbox_capability_snapshot_immutable
BEFORE UPDATE OF messaging_capability_snapshot ON public.delivery_outbox
FOR EACH ROW EXECUTE FUNCTION app.preserve_delivery_capability_snapshot();

REVOKE ALL ON FUNCTION app.snapshot_delivery_capabilities() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.snapshot_delivery_capabilities() TO wasalx_connector_worker,wasalx_app;
REVOKE ALL ON FUNCTION app.is_valid_channel_capabilities(jsonb), app.preserve_delivery_capability_snapshot() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_valid_channel_capabilities(jsonb)
  TO wasalx_connector_worker,wasalx_app,wasalx_meta_transition_executor;
GRANT EXECUTE ON FUNCTION app.preserve_delivery_capability_snapshot()
  TO wasalx_connector_worker,wasalx_app;
