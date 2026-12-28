-- CREATE OR REPLACE keeps each function's owner and its grants.

-- The two pages below were not in waiting order, so workspaces that fail or refill could
-- hold every place. The longest waiting workspace now comes first.
CREATE OR REPLACE FUNCTION app.pending_native_membership_tenants()
 RETURNS SETOF uuid
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT tenant_id FROM native_membership_projections
   WHERE sync_state='PENDING' GROUP BY tenant_id ORDER BY min(updated_at),tenant_id LIMIT 25
$function$;

CREATE OR REPLACE FUNCTION app.pending_notification_tenants()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
AS $function$
  -- Steps through notification_events_tenant_idx: the first event of each workspace.
  WITH RECURSIVE queued AS (
    (SELECT event.tenant_id,event.created_at FROM public.notification_events event
      ORDER BY event.tenant_id,event.id LIMIT 1)
    UNION ALL
    SELECT following.tenant_id,following.created_at FROM queued
     CROSS JOIN LATERAL (SELECT event.tenant_id,event.created_at FROM public.notification_events event
       WHERE event.tenant_id>queued.tenant_id ORDER BY event.tenant_id,event.id LIMIT 1) following
  )
  SELECT pending.tenant_id FROM (
    SELECT queued.tenant_id,queued.created_at AS waiting_since FROM queued
    UNION ALL
    SELECT old.tenant_id,min(old.raised_at)+interval '90 days' FROM public.notifications old
     WHERE old.raised_at < now()-interval '90 days' GROUP BY old.tenant_id
  ) pending GROUP BY pending.tenant_id ORDER BY min(pending.waiting_since),pending.tenant_id LIMIT 100;
$function$;

-- The rest return the same rows as before, read through an index instead of every
-- member, session or event.
CREATE OR REPLACE FUNCTION app.waiting_invitation_teams()
 RETURNS TABLE(tenant_id uuid, invitation_id uuid, attempted_at timestamp with time zone)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT invitation.tenant_id,invitation.id,invitation.teams_attempted_at
    FROM tenant_invitations invitation
   WHERE invitation.state='ACCEPTED' AND invitation.teams_applied_at IS NULL AND invitation.teams<>'[]'
     AND invitation.accepted_at>now()-interval '30 days'
     AND (invitation.teams_attempted_at IS NULL OR invitation.teams_attempted_at<now()-interval '5 minutes')
     -- OFFSET 0 keeps both checks as one index lookup per waiting invitation. The
     -- planner overestimates how many wait and would read every member instead.
     AND EXISTS (SELECT 1 FROM native_membership_projections person
       WHERE person.tenant_id=invitation.tenant_id AND person.user_id=invitation.accepted_by
         AND person.sync_state='READY' AND person.member_state='ACTIVE' AND person.role IN ('supervisor','agent')
         AND person.native_user_id IS NOT NULL OFFSET 0)
     AND NOT EXISTS (SELECT 1 FROM tenant_invitations later
       WHERE later.tenant_id=invitation.tenant_id AND later.accepted_by=invitation.accepted_by
         AND later.accepted_at>invitation.accepted_at OFFSET 0)
$function$;

CREATE OR REPLACE FUNCTION app.resolve_meta_lifecycle_routes(target_waba_id text, expected_app_id text)
 RETURNS TABLE(tenant_id uuid, connection_id uuid, provider text, hmac_secret_reference text, route_state text, provider_session_id uuid, session_ownership_state text, phone_number_id text, waba_id text, display_phone_number text, app_id text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH ranked AS (
    SELECT route.tenant_id,route.connection_id,route.provider,route.hmac_secret_reference,
           route.state AS route_state,route.external_key,connection.state AS connection_state,
           session.id AS provider_session_id,session.ownership_state AS session_ownership_state,
           session.opaque_session_id AS phone_number_id,session.provider_state_data,
           proof.value->>'wabaId' AS waba_id,
           proof.value->>'displayPhoneNumber' AS display_phone_number,
           expected_app_id AS app_id,
           dense_rank() OVER (
             PARTITION BY route.tenant_id,route.connection_id
             ORDER BY CASE session.ownership_state WHEN 'ACTIVE' THEN 0 ELSE 1 END,
                      session.created_at DESC
           ) AS generation_rank
      FROM webhook_routes route
      JOIN connections connection
        ON connection.tenant_id=route.tenant_id AND connection.id=route.connection_id
      JOIN provider_sessions session
        ON session.tenant_id=connection.tenant_id AND session.connection_id=connection.id
      CROSS JOIN LATERAL (SELECT session.provider_state_data->'metaAccountProof' AS value) proof
     WHERE route.reservation_release_id IS NULL AND route.provider='META' AND connection.provider='META' AND connection.engine='CLOUD_API'
       AND route.state IN ('ACTIVE','PAUSED','REVOKED')
       AND session.ownership_state IN ('ACTIVE','RETIRED')
       -- The chosen session must name this account, so other connections cannot match.
       AND (route.tenant_id,route.connection_id) IN (
         SELECT named.tenant_id,named.connection_id FROM provider_sessions named
          WHERE named.provider_state_data->>'wabaId'=target_waba_id)
       AND (
         (connection.state NOT IN ('PAUSED','REVOKED') AND route.state='ACTIVE')
         OR (connection.state='PAUSED' AND route.state='PAUSED')
         OR (connection.state='REVOKED' AND route.state='REVOKED')
       )
  ), candidates AS (
    SELECT ranked.*,
           count(*) FILTER (WHERE ranked.generation_rank=1) OVER (
             PARTITION BY ranked.tenant_id,ranked.connection_id
           ) AS generation_peer_count
      FROM ranked
  )
  SELECT candidate.tenant_id,candidate.connection_id,candidate.provider,
         candidate.hmac_secret_reference,candidate.route_state,candidate.provider_session_id,
         candidate.session_ownership_state,candidate.phone_number_id,candidate.waba_id,
         candidate.display_phone_number,candidate.app_id
    FROM candidates candidate
   WHERE candidate.generation_rank=1
     AND candidate.generation_peer_count=1
     AND jsonb_typeof(candidate.provider_state_data->'metaAccountProof')='object'
     AND candidate.provider_state_data->'metaAccountProof'->>'claim'='PHONE_ACCOUNT_RELATION_VERIFIED'
     AND candidate.provider_state_data->'metaAccountProof'->>'tenantId'=candidate.tenant_id::text
     AND candidate.provider_state_data->'metaAccountProof'->>'connectionId'=candidate.connection_id::text
     AND candidate.provider_state_data->'metaAccountProof'->>'providerSessionId'=candidate.provider_session_id::text
     AND candidate.provider_state_data->'metaAccountProof'->>'phoneNumberId'=candidate.phone_number_id
     AND candidate.provider_state_data->'metaAccountProof'->>'wabaId'~'^[0-9]{5,32}$'
     AND candidate.provider_state_data->'metaAccountProof'->>'wabaId'=candidate.provider_state_data->>'wabaId'
     AND candidate.external_key=candidate.phone_number_id
     AND candidate.waba_id=target_waba_id
     AND (NOT (candidate.provider_state_data->'metaAccountProof' ? 'credentialMetadata')
          OR (
            jsonb_typeof(candidate.provider_state_data->'metaAccountProof'->'credentialMetadata')='object'
            AND candidate.provider_state_data->'metaAccountProof'->'credentialMetadata'->>'appId'=expected_app_id
          ))
   ORDER BY candidate.tenant_id,candidate.connection_id;
$function$;

CREATE OR REPLACE FUNCTION app.resolve_meta_routing_routes(account_value text, phone_value text, app_value text, secret_value text)
 RETURNS TABLE(tenant_id uuid, connection_id uuid, provider text, hmac_secret_reference text, provider_session_id uuid, phone_number_id text, account_id text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
 SET row_security TO 'off'
AS $function$
 SELECT connection.tenant_id,connection.id,'META'::text,route.hmac_secret_reference,session.id,session.opaque_session_id,session.provider_state_data->>'wabaId'
 FROM connections connection JOIN tenants tenant ON tenant.id=connection.tenant_id
 JOIN provider_sessions session ON session.tenant_id=connection.tenant_id AND session.connection_id=connection.id AND session.ownership_state='ACTIVE'
 JOIN webhook_routes route ON route.tenant_id=connection.tenant_id AND route.connection_id=connection.id AND route.provider='META'
 WHERE route.reservation_release_id IS NULL AND connection.provider='META' AND connection.engine='CLOUD_API' AND tenant.state='ACTIVE'
  -- Either the session names the account, or the phone's own session does not name one yet.
  AND session.id IN (
   SELECT named.id FROM provider_sessions named WHERE named.provider_state_data->>'wabaId'=account_value
   UNION ALL
   SELECT unnamed.id FROM webhook_routes keyed
   JOIN provider_sessions unnamed ON unnamed.tenant_id=keyed.tenant_id AND unnamed.connection_id=keyed.connection_id
    AND unnamed.ownership_state='ACTIVE'
   WHERE keyed.provider='META' AND keyed.external_key=phone_value AND keyed.reservation_release_id IS NULL
    AND unnamed.provider_state_data->>'wabaId' IS NULL)
  AND route.hmac_secret_reference=secret_value AND route.external_key=session.opaque_session_id
  AND(phone_value IS NULL OR session.opaque_session_id=phone_value)
  AND(session.provider_state_data->>'wabaId'=account_value OR(phone_value IS NOT NULL AND session.provider_state_data->>'wabaId' IS NULL))
  AND(session.provider_state_data#>>'{metaAccountProof,credentialMetadata,appId}'=app_value
   OR session.provider_state_data#>'{metaAccountProof,credentialMetadata}' IS NULL)
$function$;

CREATE OR REPLACE FUNCTION app.purge_expired_unmatched_events(retain_for interval, cutoff_at timestamp with time zone)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE affected bigint;
BEGIN
 IF retain_for<interval '1 hour' OR retain_for>interval '24 hours' OR cutoff_at IS NULL THEN RAISE EXCEPTION 'invalid unmatched diagnostic retention cutoff' USING ERRCODE='22023';END IF;
 IF EXISTS(SELECT 1 FROM privacy_legal_holds WHERE tenant_id=app.current_tenant_id() AND state='ACTIVE'
  AND(expires_at IS NULL OR expires_at>clock_timestamp()) AND scope_type='TENANT') THEN RETURN 0;END IF;
 DELETE FROM event_inbox inbox WHERE inbox.tenant_id=app.current_tenant_id() AND inbox.meta_direct_identity_change IS NULL AND inbox.meta_routing_evidence IS NULL
  AND NOT EXISTS(SELECT 1 FROM meta_direct_identity_aliases alias WHERE alias.tenant_id=inbox.tenant_id AND alias.source_event_id=inbox.id)
  AND inbox.status IN('UNMATCHED','IGNORED','DUPLICATE','REDACTED') AND CASE WHEN inbox.processed_at IS NULL THEN inbox.received_at ELSE inbox.processed_at END<=cutoff_at-retain_for
  AND NOT EXISTS(SELECT 1 FROM normalized_messages message WHERE message.tenant_id=inbox.tenant_id AND message.event_inbox_id=inbox.id);
 GET DIAGNOSTICS affected=ROW_COUNT;RETURN affected;
END $function$;
