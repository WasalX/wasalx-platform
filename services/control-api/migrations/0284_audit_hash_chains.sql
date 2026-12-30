-- Chain every tenant and platform audit stream with a versioned SHA-256 digest.
ALTER TABLE public.audit_events
  ADD COLUMN chain_seq bigint,
  ADD COLUMN prev_hash char(64),
  ADD COLUMN entry_hash char(64);
ALTER TABLE public.platform_operations_audit_events
  ADD COLUMN chain_seq bigint,
  ADD COLUMN prev_hash char(64),
  ADD COLUMN entry_hash char(64);

-- Existing rows are assigned a deterministic chain before the append-only guards return.
DROP TRIGGER IF EXISTS audit_events_append_only ON public.audit_events;
DROP TRIGGER IF EXISTS platform_operations_audit_append_only ON public.platform_operations_audit_events;
DO $$
DECLARE event record; tenant uuid; seq bigint; prior char(64); entry_digest text;
BEGIN
  FOR tenant IN SELECT DISTINCT tenant_id FROM public.audit_events LOOP
    seq:=0; prior:=NULL;
    FOR event IN SELECT * FROM public.audit_events WHERE tenant_id=tenant ORDER BY created_at,id LOOP
      seq:=seq+1;
      entry_digest:=encode(digest(jsonb_build_array(event.id::text,event.tenant_id::text,seq,prior,event.actor_type,event.actor_id,event.action,
        event.target_type,event.target_id,event.previous_value,event.new_value,event.request_id,event.created_at,event.trace_id,event.client_ip,
        event.user_agent,event.outcome,event.failure_code,event.event_source,event.impersonator_subject)::text,'sha256'),'hex');
      UPDATE public.audit_events SET chain_seq=seq,prev_hash=prior,entry_hash=entry_digest WHERE id=event.id;
      prior:=entry_digest;
    END LOOP;
  END LOOP;
END;
$$;
DO $$
DECLARE event record; seq bigint:=0; prior char(64); entry_digest text;
BEGIN
  FOR event IN SELECT * FROM public.platform_operations_audit_events ORDER BY created_at,id LOOP
    seq:=seq+1;
    entry_digest:=encode(digest(jsonb_build_array(event.id::text,seq,prior,event.operator_subject,event.action,event.target_type,event.target_id,
      event.safe_metadata,event.request_id,event.created_at,event.trace_id,event.client_ip,event.user_agent,event.outcome,event.failure_code,
      event.event_source,event.impersonator_subject)::text,'sha256'),'hex');
    UPDATE public.platform_operations_audit_events SET chain_seq=seq,prev_hash=prior,entry_hash=entry_digest WHERE id=event.id;
    prior:=entry_digest;
  END LOOP;
END;
$$;

ALTER TABLE public.audit_events
  ALTER COLUMN chain_seq SET NOT NULL, ALTER COLUMN entry_hash SET NOT NULL,
  ADD CONSTRAINT audit_events_chain_seq_positive CHECK (chain_seq > 0),
  ADD CONSTRAINT audit_events_prev_hash_valid CHECK (prev_hash IS NULL OR prev_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT audit_events_entry_hash_valid CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT audit_events_chain_head_unique UNIQUE (tenant_id, chain_seq),
  ADD CONSTRAINT audit_events_entry_hash_unique UNIQUE (entry_hash);
ALTER TABLE public.platform_operations_audit_events
  ALTER COLUMN chain_seq SET NOT NULL, ALTER COLUMN entry_hash SET NOT NULL,
  ADD CONSTRAINT platform_audit_chain_seq_positive CHECK (chain_seq > 0),
  ADD CONSTRAINT platform_audit_prev_hash_valid CHECK (prev_hash IS NULL OR prev_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT platform_audit_entry_hash_valid CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT platform_audit_chain_seq_unique UNIQUE (chain_seq),
  ADD CONSTRAINT platform_audit_entry_hash_unique UNIQUE (entry_hash);

CREATE OR REPLACE FUNCTION app.chain_audit_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp AS $$
DECLARE previous char(64);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('audit-chain:' || NEW.tenant_id::text, 0));
  SELECT entry_hash INTO previous FROM public.audit_events WHERE tenant_id=NEW.tenant_id ORDER BY chain_seq DESC LIMIT 1;
  NEW.chain_seq := COALESCE((SELECT max(chain_seq) FROM public.audit_events WHERE tenant_id=NEW.tenant_id),0)+1;
  NEW.prev_hash := previous;
  NEW.entry_hash := encode(digest(jsonb_build_array(NEW.id::text,NEW.tenant_id::text,NEW.chain_seq,NEW.prev_hash,
    NEW.actor_type,NEW.actor_id,NEW.action,NEW.target_type,NEW.target_id,NEW.previous_value,NEW.new_value,NEW.request_id,
    NEW.created_at,NEW.trace_id,NEW.client_ip,NEW.user_agent,NEW.outcome,NEW.failure_code,NEW.event_source,NEW.impersonator_subject)::text,'sha256'),'hex');
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION app.chain_platform_audit_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp AS $$
DECLARE previous char(64);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('platform-audit-chain', 0));
  SELECT entry_hash INTO previous FROM public.platform_operations_audit_events ORDER BY chain_seq DESC LIMIT 1;
  NEW.chain_seq := COALESCE((SELECT max(chain_seq) FROM public.platform_operations_audit_events),0)+1;
  NEW.prev_hash := previous;
  NEW.entry_hash := encode(digest(jsonb_build_array(NEW.id::text,NEW.chain_seq,NEW.prev_hash,NEW.operator_subject,NEW.action,
    NEW.target_type,NEW.target_id,NEW.safe_metadata,NEW.request_id,NEW.created_at,NEW.trace_id,NEW.client_ip,NEW.user_agent,
    NEW.outcome,NEW.failure_code,NEW.event_source,NEW.impersonator_subject)::text,'sha256'),'hex');
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.chain_audit_event(),app.chain_platform_audit_event() FROM PUBLIC;
CREATE TRIGGER audit_events_chain BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION app.chain_audit_event();
CREATE TRIGGER platform_operations_audit_chain BEFORE INSERT ON public.platform_operations_audit_events FOR EACH ROW EXECUTE FUNCTION app.chain_platform_audit_event();
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON public.audit_events FOR EACH ROW EXECUTE FUNCTION app.reject_audit_mutation();
CREATE TRIGGER platform_operations_audit_append_only BEFORE UPDATE OR DELETE ON public.platform_operations_audit_events FOR EACH ROW EXECUTE FUNCTION app.reject_audit_mutation();

CREATE OR REPLACE FUNCTION app.verify_audit_chain(tenant_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE
  event record;
  expected bigint:=0;
  prior char(64);
  actual text;
  request_tenant text := NULLIF(current_setting('app.tenant_id', true), '');
BEGIN
  IF request_tenant IS NULL OR request_tenant !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    OR tenant_value IS NULL OR tenant_value::text <> lower(request_tenant) THEN
    RAISE EXCEPTION 'Audit chain verification requires the authenticated tenant context'
      USING ERRCODE = '42501';
  END IF;
  FOR event IN SELECT * FROM public.audit_events WHERE tenant_id=request_tenant::uuid ORDER BY chain_seq LOOP
    expected:=expected+1;
    actual:=encode(digest(jsonb_build_array(event.id::text,event.tenant_id::text,event.chain_seq,event.prev_hash,event.actor_type,event.actor_id,
      event.action,event.target_type,event.target_id,event.previous_value,event.new_value,event.request_id,event.created_at,event.trace_id,
      event.client_ip,event.user_agent,event.outcome,event.failure_code,event.event_source,event.impersonator_subject)::text,'sha256'),'hex');
    IF event.chain_seq<>expected OR event.prev_hash IS DISTINCT FROM prior OR event.entry_hash<>actual THEN
      RETURN jsonb_build_object('valid',false,'reason','AUDIT_CHAIN_TAMPERED','chain_seq',event.chain_seq,'entries',expected-1);
    END IF;
    prior:=event.entry_hash;
  END LOOP;
  RETURN jsonb_build_object('valid',true,'entries',expected,'head',prior);
END;
$$;
CREATE OR REPLACE FUNCTION app.verify_platform_audit_chain() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE event record; expected bigint:=0; prior char(64); actual text;
BEGIN
  FOR event IN SELECT * FROM public.platform_operations_audit_events ORDER BY chain_seq LOOP
    expected:=expected+1;
    actual:=encode(digest(jsonb_build_array(event.id::text,event.chain_seq,event.prev_hash,event.operator_subject,event.action,event.target_type,event.target_id,
      event.safe_metadata,event.request_id,event.created_at,event.trace_id,event.client_ip,event.user_agent,event.outcome,event.failure_code,
      event.event_source,event.impersonator_subject)::text,'sha256'),'hex');
    IF event.chain_seq<>expected OR event.prev_hash IS DISTINCT FROM prior OR event.entry_hash<>actual THEN
      RETURN jsonb_build_object('valid',false,'reason','AUDIT_CHAIN_TAMPERED','chain_seq',event.chain_seq,'entries',expected-1);
    END IF;
    prior:=event.entry_hash;
  END LOOP;
  RETURN jsonb_build_object('valid',true,'entries',expected,'head',prior);
END;
$$;
REVOKE ALL ON FUNCTION app.verify_audit_chain(uuid),app.verify_platform_audit_chain() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.verify_audit_chain(uuid) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.verify_platform_audit_chain() TO wasalx_platform_operations_client;

-- Public access requests are anonymous, so retain only a redacted state transition.
CREATE OR REPLACE FUNCTION app.submit_access_request(
  name_value text, email_value text, organization_value text, team_size_value text, message_value text, locale_value text,
  request_id_value text, trace_id_value text, outcome_value text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE budget public.access_request_budget%ROWTYPE; current_minute bigint; access_id uuid;
BEGIN
  SELECT * INTO STRICT budget FROM public.access_request_budget WHERE singleton FOR UPDATE;
  current_minute := greatest(floor(extract(epoch FROM clock_timestamp()) / 60)::bigint, budget.minute);
  IF budget.minute = current_minute AND budget.used >= 20 THEN RAISE EXCEPTION 'Access request limit reached' USING ERRCODE = '54000'; END IF;
  UPDATE public.access_request_budget SET used=CASE WHEN minute=current_minute THEN used+1 ELSE 1 END, minute=current_minute WHERE singleton;
  PERFORM app.purge_access_requests();
  INSERT INTO public.access_requests(full_name,email,organization,team_size,message,locale)
  VALUES(name_value,email_value,organization_value,team_size_value,message_value,locale_value)
  ON CONFLICT (email) WHERE closed_at IS NULL DO NOTHING RETURNING id INTO access_id;
  IF access_id IS NOT NULL THEN
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id,trace_id,outcome,event_source)
    VALUES('PUBLIC_ANONYMOUS','access_request.submitted','access_request',access_id::text,
      jsonb_build_object('before',null,'after',jsonb_build_object('state','PENDING')),
      request_id_value,trace_id_value,outcome_value,'public_api');
  END IF;
END;
$$;

-- Keep the six-argument public API as a compatibility shim. It delegates to the
-- audited implementation with synthetic request and trace IDs, so old clients
-- cannot submit an unaudited request or reach tenant-scoped data.
CREATE OR REPLACE FUNCTION app.submit_access_request(
  name_value text, email_value text, organization_value text, team_size_value text, message_value text, locale_value text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE compatibility_id text := 'legacy-access-request-' || gen_random_uuid()::text;
BEGIN
  PERFORM app.submit_access_request(
    name_value, email_value, organization_value, team_size_value, message_value, locale_value,
    compatibility_id, compatibility_id, 'SUCCESS'
  );
END;
$$;
REVOKE ALL ON FUNCTION app.submit_access_request(text,text,text,text,text,text,text,text,text) FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_platform_operations_client;
REVOKE ALL ON FUNCTION app.submit_access_request(text,text,text,text,text,text) FROM PUBLIC,wasalx_connector_worker,wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.submit_access_request(text,text,text,text,text,text,text,text,text), app.submit_access_request(text,text,text,text,text,text) TO wasalx_app;
