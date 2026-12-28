-- Admits a group of new events for one connection under one set of locks.
-- The tenant comes first, then every event lock in key order, so two webhooks
-- that share events cannot deadlock. app.begin_webhook_admission then locks and
-- reads the connection, route and session once: those locks last until commit,
-- so its answer holds for every new event in the group. It keeps all the rules.
-- Returns one row per event already stored, by position, and one row without a
-- position for all the others. Runs as the caller, under row-level security.
CREATE FUNCTION app.begin_webhook_admission_batch(
  connection_value uuid, provider_value text, event_values text[],
  secret_value text, route_key_value text, session_key_value text,
  app_value text
) RETURNS TABLE (
  event_position integer,
  tenant_active boolean,
  duplicate_id uuid, duplicate_event_type text, duplicate_payload_sha256 text,
  connection_provider text, connection_engine text, connection_state text,
  heartbeat_due boolean,
  route_count integer, route_state text,
  session_count integer, session_id uuid, session_state text,
  opaque_session_id text, waba_id text
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path=pg_catalog,public,app,pg_temp
AS $$
DECLARE
  tenant_value uuid := app.current_tenant_id();
  event_lock bigint;
  new_event text;
BEGIN
  IF app.lock_current_active_tenant_for_event_admission() IS NOT TRUE THEN
    tenant_active := false; RETURN NEXT; RETURN;
  END IF;

  FOR event_lock IN
    SELECT DISTINCT hashtextextended('webhook-admission:'||
             app.webhook_event_id_sha256(tenant_value,connection_value,provider_value,event.value),0) AS lock_key
      FROM unnest(event_values) AS event(value)
     ORDER BY lock_key
  LOOP
    PERFORM pg_advisory_xact_lock(event_lock);
  END LOOP;

  -- A new snapshot: this sees events committed while the locks were awaited.
  RETURN QUERY
    SELECT event.position::integer,true,inbox.id,inbox.event_type,inbox.payload_sha256,
           NULL::text,NULL::text,NULL::text,NULL::boolean,NULL::integer,NULL::text,
           NULL::integer,NULL::uuid,NULL::text,NULL::text,NULL::text
      FROM unnest(event_values) WITH ORDINALITY AS event(value,position)
      JOIN public.event_inbox inbox
        ON inbox.tenant_id=tenant_value AND inbox.connection_id=connection_value AND inbox.provider=provider_value
       AND inbox.provider_event_id_sha256=
             app.webhook_event_id_sha256(tenant_value,connection_value,provider_value,event.value);

  -- Events that are all stored already are answered without the connection lock.
  SELECT event.value INTO new_event
    FROM unnest(event_values) WITH ORDINALITY AS event(value,position)
   WHERE NOT EXISTS (
     SELECT 1 FROM public.event_inbox inbox
      WHERE inbox.tenant_id=tenant_value AND inbox.connection_id=connection_value AND inbox.provider=provider_value
        AND inbox.provider_event_id_sha256=
              app.webhook_event_id_sha256(tenant_value,connection_value,provider_value,event.value)
   )
   ORDER BY event.position LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  RETURN QUERY
    SELECT NULL::integer,admission.*
      FROM app.begin_webhook_admission(connection_value,provider_value,new_event,
             secret_value,route_key_value,session_key_value,app_value,false) admission
     WHERE admission.duplicate_id IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION app.begin_webhook_admission_batch(uuid,text,text[],text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.begin_webhook_admission_batch(uuid,text,text[],text,text,text,text) TO wasalx_app;
