-- RLS adds tenant_id as a security predicate. Keep that predicate in the
-- lookup index, and cover the duplicate projection, so nonexistent digests
-- never fall back to a heap scan when this table is small.
CREATE INDEX event_inbox_tenant_provider_event_digest_idx
  ON public.event_inbox (tenant_id,provider,connection_id,provider_event_id_sha256)
  INCLUDE (id,event_type,payload_sha256);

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
  event_digests text[];
  event_lock bigint;
  new_event text;
BEGIN
  IF app.lock_current_active_tenant_for_event_admission() IS NOT TRUE THEN
    tenant_active := false; RETURN NEXT; RETURN;
  END IF;

  SELECT array_agg(app.webhook_event_id_sha256(tenant_value,connection_value,provider_value,event.value) ORDER BY event.position)
    INTO event_digests FROM unnest(event_values) WITH ORDINALITY AS event(value,position);
  FOR event_lock IN
    SELECT DISTINCT hashtextextended('webhook-admission:'||event.digest,0) AS lock_key
      FROM unnest(event_digests) AS event(digest) ORDER BY lock_key
  LOOP
    PERFORM pg_advisory_xact_lock(event_lock);
  END LOOP;

  -- A new snapshot: this sees events committed while the locks were awaited.
  -- Comparing a computed digest, and LIMIT 1, make this one index lookup per
  -- event. Otherwise row-level security or the planner reads every stored event
  -- of the connection.
  RETURN QUERY
    SELECT event.position::integer,true,inbox.id,inbox.event_type,inbox.payload_sha256,
           NULL::text,NULL::text,NULL::text,NULL::boolean,NULL::integer,NULL::text,
           NULL::integer,NULL::uuid,NULL::text,NULL::text,NULL::text
      FROM unnest(event_digests) WITH ORDINALITY AS event(digest,position)
     CROSS JOIN LATERAL (
       SELECT stored.id,stored.event_type,stored.payload_sha256 FROM public.event_inbox stored
        WHERE stored.tenant_id=app.current_tenant_id() AND stored.connection_id=connection_value
          AND stored.provider=provider_value AND stored.provider_event_id_sha256=event.digest
        LIMIT 1
     ) inbox;

  -- Events that are all stored already are answered without the connection lock.
  SELECT event_values[event.position] INTO new_event
    FROM unnest(event_digests) WITH ORDINALITY AS event(digest,position)
    LEFT JOIN LATERAL (
      SELECT stored.id FROM public.event_inbox stored
       WHERE stored.tenant_id=app.current_tenant_id() AND stored.connection_id=connection_value
         AND stored.provider=provider_value AND stored.provider_event_id_sha256=event.digest
       LIMIT 1
    ) inbox ON true
   WHERE inbox.id IS NULL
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
