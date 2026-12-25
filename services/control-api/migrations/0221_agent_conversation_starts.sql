-- An agent can open a private official-number conversation with an approved
-- template. The row is the only evidence that lets a template leave before the
-- customer has written; it holds no message, number or name.
CREATE TABLE agent_conversation_starts (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 conversation_id uuid NOT NULL,
 connection_id uuid NOT NULL,
 provider_session_id uuid NOT NULL,
 app_id text NOT NULL CHECK(app_id ~ '^[0-9]{0,32}$'),
 runtime_binding jsonb NOT NULL CHECK(jsonb_typeof(runtime_binding)='object' AND octet_length(runtime_binding::text)<=1024),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,conversation_id),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES bot_conversations(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,connection_id,provider_session_id) REFERENCES provider_sessions(tenant_id,connection_id,id) ON DELETE CASCADE
);
CREATE INDEX agent_conversation_starts_session_idx ON agent_conversation_starts(tenant_id,connection_id,provider_session_id);
ALTER TABLE agent_conversation_starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_conversation_starts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_conversation_starts
 USING(tenant_id=app.current_tenant_id()) WITH CHECK(tenant_id=app.current_tenant_id());
GRANT SELECT,INSERT ON agent_conversation_starts TO wasalx_app;
GRANT SELECT ON agent_conversation_starts TO wasalx_connector_worker;
CREATE TRIGGER agent_conversation_starts_privacy_fence BEFORE INSERT ON agent_conversation_starts
 FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();

-- True until the first message arrives in the started conversation. From then on
-- the ordinary customer-window and primary-source rules apply unchanged.
CREATE FUNCTION app.agent_conversation_start_open(conversation_value uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.agent_conversation_starts started
  JOIN public.bot_conversations conversation ON conversation.tenant_id=started.tenant_id AND conversation.id=started.conversation_id
   AND conversation.connection_id=started.connection_id
  WHERE started.tenant_id=app.current_tenant_id() AND started.conversation_id=conversation_value
   AND conversation.state='HUMAN' AND conversation.last_external_message_id IS NULL);
$$;
REVOKE ALL ON FUNCTION app.agent_conversation_start_open(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.agent_conversation_start_open(uuid) TO wasalx_app,wasalx_connector_worker;

-- Keeps every asset, lifecycle, unresolved-action and negative-event check of the
-- standard guard. Only the missing customer message is excused, and only while no
-- thread ownership has ever been observed for this person. New templates must also
-- pass agent_conversation_start_open; one already queued still leaves when the
-- customer happens to write first.
CREATE FUNCTION app.agent_conversation_start_guard(conversation_value uuid,connection_value uuid,session_value uuid,phone_value text,account_value text,
 participant_value uuid,app_value text,runtime_value jsonb,expected_epoch bigint)
RETURNS TABLE(allowed boolean,epoch bigint,claim text) LANGUAGE sql STABLE SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT guard.allowed AND guard.epoch=0,guard.epoch,'AGENT_STARTED'::text
 FROM public.agent_conversation_starts started
 JOIN public.bot_conversations conversation ON conversation.tenant_id=started.tenant_id AND conversation.id=started.conversation_id
 CROSS JOIN LATERAL app.meta_direct_routing_guard(connection_value,session_value,phone_value,account_value,participant_value,
  app_value,runtime_value,expected_epoch,NULL::uuid[],NULL::uuid,false,true) guard
 WHERE started.tenant_id=app.current_tenant_id() AND started.conversation_id=conversation_value
  AND started.connection_id=connection_value AND started.provider_session_id=session_value
  AND started.app_id=app_value AND started.runtime_binding=runtime_value
  AND NOT EXISTS(SELECT 1 FROM public.meta_thread_ownership ownership
   JOIN public.participant_identities participant ON participant.tenant_id=ownership.tenant_id
    AND participant.connection_id=ownership.connection_id AND participant.id=ownership.participant_identity_id
   WHERE ownership.tenant_id=started.tenant_id AND ownership.connection_id=connection_value
    AND ownership.provider_session_id=session_value
    AND (participant.id=participant_value OR participant.external_participant_id=conversation.external_chat_id));
$$;
REVOKE ALL ON FUNCTION app.agent_conversation_start_guard(uuid,uuid,uuid,text,text,uuid,text,jsonb,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.agent_conversation_start_guard(uuid,uuid,uuid,text,text,uuid,text,jsonb,bigint) TO wasalx_app,wasalx_connector_worker;

-- Same trigger as 0207 with one added branch for a started conversation.
CREATE OR REPLACE FUNCTION app.snapshot_meta_routing_delivery() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE session_row provider_sessions%ROWTYPE;review_row meta_routing_reviews%ROWTYPE;participant_value uuid;guard_row record;started_row public.agent_conversation_starts%ROWTYPE;primary_row public.meta_primary_delivery_admissions%ROWTYPE;
BEGIN
 IF NEW.bot_conversation_id IS NULL OR NOT EXISTS(SELECT 1 FROM connections WHERE tenant_id=NEW.tenant_id AND id=NEW.connection_id AND provider='META') THEN
  IF NEW.meta_routing_epoch IS NOT NULL OR NEW.meta_routing_source_event_id IS NOT NULL THEN RAISE EXCEPTION 'routing snapshot on unsupported route' USING ERRCODE='23514';END IF;
  RETURN NEW;
 END IF;
 IF EXISTS(SELECT 1 FROM delivery_outbox delivery WHERE delivery.tenant_id=NEW.tenant_id AND delivery.idempotency_key=NEW.idempotency_key) THEN RETURN NEW;END IF;
 PERFORM 1 FROM connections WHERE tenant_id=NEW.tenant_id AND id=NEW.connection_id FOR UPDATE;
 SELECT * INTO session_row FROM provider_sessions WHERE tenant_id=NEW.tenant_id AND connection_id=NEW.connection_id AND ownership_state='ACTIVE';
 SELECT participant.id INTO participant_value FROM participant_identities participant WHERE participant.tenant_id=NEW.tenant_id
  AND participant.connection_id=NEW.connection_id AND participant.external_participant_id=NEW.external_chat_id;
 SELECT review.* INTO review_row FROM meta_routing_reviews review WHERE review.tenant_id=NEW.tenant_id AND review.connection_id=NEW.connection_id ORDER BY review.review_version DESC LIMIT 1;
 IF NEW.direct_origin='BOT' AND NEW.meta_routing_source_event_id IS NULL THEN RAISE EXCEPTION 'original routing source required' USING ERRCODE='23514';END IF;
 IF review_row.id IS NULL THEN
  SELECT admission.* INTO primary_row FROM public.meta_primary_delivery_admissions admission
   WHERE admission.tenant_id=NEW.tenant_id AND admission.connection_id=NEW.connection_id AND admission.provider_session_id=session_row.id
   AND admission.participant_identity_id=participant_value
   AND(NEW.meta_routing_source_event_id IS NULL OR admission.source_event_id=NEW.meta_routing_source_event_id)
   ORDER BY admission.observed_at DESC,admission.source_event_id DESC LIMIT 1;
  IF primary_row.source_event_id IS NOT NULL THEN
   NEW.meta_routing_source_event_id:=primary_row.source_event_id;
   IF NEW.created_at<primary_row.created_at THEN RAISE EXCEPTION 'routing effect predates primary delivery' USING ERRCODE='23514';END IF;
  END IF;
 END IF;
 SELECT * INTO guard_row FROM app.meta_direct_routing_guard(NEW.connection_id,session_row.id,session_row.opaque_session_id,
  session_row.provider_state_data->>'wabaId',participant_value,COALESCE(review_row.app_id,primary_row.app_id,''),COALESCE(review_row.runtime_binding,primary_row.runtime_binding),NEW.meta_routing_epoch,
  CASE WHEN NEW.meta_routing_source_event_id IS NULL THEN NULL ELSE ARRAY[NEW.meta_routing_source_event_id] END,NULL,true,
  NEW.direct_origin IS NOT DISTINCT FROM 'HUMAN' AND NEW.delivery_origin='TICKET'
   AND NEW.zammad_article_id IS NULL AND app.is_ticket_template(NEW.bot_content));
 IF guard_row.allowed IS DISTINCT FROM true AND NEW.meta_routing_source_event_id IS NULL
  AND NEW.direct_origin IS NOT DISTINCT FROM 'HUMAN' AND NEW.delivery_origin='TICKET'
  AND NEW.zammad_article_id IS NULL AND app.is_ticket_template(NEW.bot_content) THEN
  SELECT started.* INTO started_row FROM public.agent_conversation_starts started
   WHERE started.tenant_id=NEW.tenant_id AND started.conversation_id=NEW.bot_conversation_id
    AND app.agent_conversation_start_open(started.conversation_id);
  IF started_row.conversation_id IS NOT NULL THEN
   SELECT * INTO guard_row FROM app.agent_conversation_start_guard(NEW.bot_conversation_id,NEW.connection_id,session_row.id,session_row.opaque_session_id,
    session_row.provider_state_data->>'wabaId',participant_value,started_row.app_id,started_row.runtime_binding,NEW.meta_routing_epoch);
  END IF;
 END IF;
 IF guard_row.allowed IS DISTINCT FROM true THEN RAISE EXCEPTION 'routing effect held' USING ERRCODE='23514';END IF;
 NEW.meta_routing_epoch:=guard_row.epoch;RETURN NEW;
END;
$$;
