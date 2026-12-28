-- One round trip for the ordered locks and lookups that admit a signed webhook.
-- Runs as the caller, so row-level security and its grants still apply. Each
-- statement takes a new snapshot: the duplicate lookup sees an event committed
-- while this call waited for the event lock.
CREATE FUNCTION app.begin_webhook_admission(
  connection_value uuid, provider_value text, event_value text,
  secret_value text, route_key_value text, session_key_value text,
  app_value text, allow_paused_route boolean
) RETURNS TABLE (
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
  event_digest text;
BEGIN
  tenant_active := app.lock_current_active_tenant_for_event_admission() IS TRUE;
  IF NOT tenant_active THEN RETURN NEXT; RETURN; END IF;

  event_digest := app.webhook_event_id_sha256(tenant_value,connection_value,provider_value,event_value);
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook-admission:'||event_digest,0));
  SELECT inbox.id,inbox.event_type,inbox.payload_sha256
    INTO duplicate_id,duplicate_event_type,duplicate_payload_sha256
    FROM public.event_inbox inbox
   WHERE inbox.tenant_id=tenant_value AND inbox.connection_id=connection_value
     AND inbox.provider=provider_value AND inbox.provider_event_id_sha256=event_digest;
  IF FOUND THEN RETURN NEXT; RETURN; END IF;

  -- Connection, route, then session: the order used by pause, revoke and rebind.
  SELECT connection.provider,connection.engine,connection.state,
         connection.last_provider_event_at IS NULL
           OR connection.last_provider_event_at<clock_timestamp()-interval '5 seconds'
    INTO connection_provider,connection_engine,connection_state,heartbeat_due
    FROM public.connections connection
   WHERE connection.tenant_id=tenant_value AND connection.id=connection_value
     FOR UPDATE;
  IF NOT FOUND THEN RETURN NEXT; RETURN; END IF;

  SELECT count(*)::integer,min(locked.state) INTO route_count,route_state FROM (
    SELECT route.state FROM public.webhook_routes route
     WHERE route.tenant_id=tenant_value AND route.connection_id=connection_value
       AND route.provider=provider_value AND route.hmac_secret_reference=secret_value
       AND route.reservation_release_id IS NULL
       AND (route.state='ACTIVE' OR (route.state='PAUSED' AND allow_paused_route))
       AND ((provider_value='WAHA' AND route.route_token_sha256=route_key_value)
         OR (provider_value='META' AND route.external_key=route_key_value))
       FOR SHARE
  ) locked;
  IF route_count<>1 THEN RETURN NEXT; RETURN; END IF;

  SELECT count(*)::integer,min(locked.id::text)::uuid,min(locked.state),
         min(locked.opaque_session_id),min(locked.waba_id)
    INTO session_count,session_id,session_state,opaque_session_id,waba_id FROM (
    SELECT session.id,session.state,session.opaque_session_id,
           session.provider_state_data->>'wabaId' AS waba_id
      FROM public.provider_sessions session
     WHERE session.tenant_id=tenant_value AND session.connection_id=connection_value
       AND session.opaque_session_id=session_key_value AND session.ownership_state='ACTIVE'
       AND (app_value IS NULL
         OR session.provider_state_data#>'{metaAccountProof,credentialMetadata}' IS NULL
         OR session.provider_state_data#>>'{metaAccountProof,credentialMetadata,appId}'=app_value)
       FOR SHARE
  ) locked;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION app.begin_webhook_admission(uuid,text,text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.begin_webhook_admission(uuid,text,text,text,text,text,text,boolean) TO wasalx_app;

-- Naming the queue states of event_inbox_pending_idx lets a claim read that index
-- in order and stop at its limit, instead of sorting the whole backlog.
CREATE OR REPLACE FUNCTION app.claim_inbound_events(worker_lease uuid, claim_limit integer DEFAULT 25)
RETURNS SETOF event_inbox LANGUAGE sql AS $$
  UPDATE event_inbox
     SET lease_id = worker_lease,
         lease_expires_at = now() + interval '60 seconds',
         status = 'PROCESSING',
         attempts = attempts + 1,
         updated_at = now()
   WHERE id IN (
     SELECT id FROM event_inbox
      WHERE tenant_id = app.current_tenant_id()
        AND status IN ('ACCEPTED','FAILED_RETRYABLE','PROCESSING')
        AND (
          (status IN ('ACCEPTED','FAILED_RETRYABLE') AND available_at <= now())
          OR (status = 'PROCESSING' AND lease_expires_at < now())
        )
        AND (lease_expires_at IS NULL OR lease_expires_at < now())
      ORDER BY available_at, received_at
      FOR UPDATE SKIP LOCKED
      LIMIT claim_limit
   )
  RETURNING *;
$$;
