-- Enable period blocking only with the corresponding deferred inbox workers.
DROP TRIGGER billing_block_kind ON public.billing_plan_limits;
DROP FUNCTION app.check_billing_block_kind();

-- Remove only the obsolete PERIOD guard in 0233. Preserve the full operator
-- command (including payment, audit and idempotency logic) and its grants.
DO $migration$
DECLARE
  command text:=pg_get_functiondef('app.operator_billing_command(text,uuid,jsonb,text,text,text,text)'::regprocedure);
  guard constant text:=$guard$    IF EXISTS (SELECT 1 FROM jsonb_array_elements(input->'limits') l JOIN public.billing_limit_definitions d ON d.limit_key=l->>'key'
       WHERE d.kind='PERIOD' AND l->>'enforcement'='BLOCK') THEN
      RAISE EXCEPTION 'usage limits cannot block' USING ERRCODE='22023';
    END IF;$guard$;
BEGIN
  IF cardinality(string_to_array(command,guard)) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Expected one legacy period limit guard';
  END IF;
  EXECUTE replace(command,guard,'');
END $migration$;

-- Replaying a blocked ticket workflow must see its original transition.
ALTER TABLE public.ticket_event_executions ADD COLUMN reference_previous_state text
  CHECK (reference_previous_state IN ('NONE','OPEN','RESOLVED'));

-- A quota refusal may roll back normalization. Keep just enough scope on
-- the original inbox row for privacy work until it is reclaimed or redacted.
ALTER TABLE public.event_inbox
  ADD COLUMN quota_participant_id text,
  ADD COLUMN quota_chat_id text,
  ADD COLUMN quota_customer_id bigint,
  ADD CONSTRAINT quota_deferred_scope CHECK (
    (quota_participant_id IS NULL AND quota_chat_id IS NULL AND quota_customer_id IS NULL)
    OR (status='FAILED_RETRYABLE' AND lease_id IS NULL AND lease_expires_at IS NULL
        AND safe_error IS NOT DISTINCT FROM 'PLAN_LIMIT_REACHED'
        AND NULLIF(quota_participant_id,'') IS NOT NULL AND NULLIF(quota_chat_id,'') IS NOT NULL));
GRANT SELECT (quota_participant_id,quota_chat_id,quota_customer_id),
  UPDATE (quota_participant_id,quota_chat_id,quota_customer_id) ON public.event_inbox TO wasalx_connector_worker;
CREATE FUNCTION app.clear_deferred_quota_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  NEW.quota_participant_id:=NULL;
  NEW.quota_chat_id:=NULL;
  NEW.quota_customer_id:=NULL;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.clear_deferred_quota_scope() FROM PUBLIC;
CREATE TRIGGER clear_deferred_quota_scope BEFORE UPDATE OF status ON public.event_inbox
  FOR EACH ROW WHEN (OLD.quota_participant_id IS NOT NULL AND NEW.status<>'FAILED_RETRYABLE')
  EXECUTE FUNCTION app.clear_deferred_quota_scope();

-- Freeze deferred payloads even during discovery. Filter before LIMIT so
-- they cannot starve ordinary pre-cutoff work that still has to drain.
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
        AND (quota_participant_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM privacy_jobs j WHERE j.tenant_id=app.current_tenant_id()
            AND j.job_type IN ('DELETE','RETENTION_SWEEP') AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE')
        ))
      ORDER BY available_at, received_at
      FOR UPDATE SKIP LOCKED
      LIMIT claim_limit
   )
  RETURNING *;
$$;

-- A subscription transition takes the same locks as a writer. The second
-- statement sees the previous writer's commit even after a last-slot race.
CREATE OR REPLACE FUNCTION app.apply_billing_quota(tenant_value uuid,key_value text,delta numeric,observed timestamptz,admit boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE
  prior public.billing_quota_alert_states; quota record; total numeric; active integer[]:='{}';
  edge record; kind_value text; params_value jsonb; dedupe text;
BEGIN
  -- There is no row to lock before first activation. Only an actual INSERT
  -- takes the exclusive side, never the UPDATE arm of an upsert.
  IF NOT EXISTS (SELECT FROM public.tenant_subscriptions WHERE tenant_id=tenant_value) THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('billing-start:'||tenant_value,0));
  END IF;
  SELECT s.current_period_start AS start_at,s.current_period_end AS end_at,s.state,
         l.limit_value AS cap,CASE l.enforcement WHEN 'NOTIFY' THEN 'WARN' ELSE l.enforcement END AS mode,
         d.kind,d.label_en,d.label_ar INTO quota
    FROM public.tenant_subscriptions s CROSS JOIN public.billing_limit_definitions d
    LEFT JOIN public.billing_plan_limits l ON l.plan_version_id=s.plan_version_id AND l.limit_key=d.limit_key
   WHERE s.tenant_id=tenant_value AND d.limit_key=key_value FOR SHARE OF s;
  IF NOT FOUND OR observed<quota.start_at OR observed>=quota.end_at THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-limit:'||tenant_value||':'||key_value,0));
  SELECT * INTO prior FROM public.billing_quota_alert_states
   WHERE tenant_id=tenant_value AND limit_key=key_value FOR UPDATE;
  IF quota.kind='PERIOD' AND prior.period_start=quota.start_at THEN
    total:=prior.used+delta;
  ELSE
    total:=app.billing_usage(tenant_value,key_value,quota.start_at);
  END IF;
  IF quota.state<>'CANCELLED' AND quota.mode='BLOCK' AND admit AND
     (total>quota.cap OR (quota.kind='PERIOD' AND delta=0 AND total>=quota.cap)) THEN
    RAISE EXCEPTION 'plan limit reached' USING ERRCODE='WX402',DETAIL=key_value;
  END IF;
  IF quota.state<>'CANCELLED' AND quota.mode IN ('WARN','BLOCK') THEN
    IF total>=quota.cap THEN
      active:=CASE WHEN quota.cap=0 THEN ARRAY[100] ELSE ARRAY[80,100] END;
    ELSIF total*100>=quota.cap*80 THEN active:=ARRAY[80]; END IF;
  END IF;
  INSERT INTO public.billing_quota_alert_states(tenant_id,limit_key,period_start,used,open_thresholds)
  VALUES(tenant_value,key_value,quota.start_at,total,active)
  ON CONFLICT (tenant_id,limit_key) DO UPDATE SET
    period_start=EXCLUDED.period_start,used=EXCLUDED.used,open_thresholds=EXCLUDED.open_thresholds;
  IF prior.period_start=quota.start_at AND prior.open_thresholds=active THEN RETURN; END IF;

  FOR edge IN
    SELECT 'RESOLVE' AS action,prior.period_start AS period,t FROM unnest(prior.open_thresholds) t
     WHERE prior.period_start<>quota.start_at OR NOT t=ANY(active)
    UNION ALL
    SELECT 'RAISE',quota.start_at,t FROM unnest(active) t
     WHERE prior.period_start IS DISTINCT FROM quota.start_at OR NOT t=ANY(prior.open_thresholds)
  LOOP
    kind_value:=CASE edge.t WHEN 80 THEN 'billing.quota_warning' ELSE 'billing.quota_reached' END;
    dedupe:=tenant_value||':'||key_value||':'||extract(epoch FROM edge.period)||':'||edge.t;
    params_value:=jsonb_build_object('limitKey',key_value,'threshold',edge.t,'used',total,'limit',quota.cap,
      'percent',CASE WHEN quota.cap=0 THEN 100 ELSE floor(total*100/quota.cap) END,'enforcement',quota.mode);
    INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key,params)
    VALUES (tenant_value,edge.action,kind_value,dedupe,params_value||jsonb_build_object('labelEn',quota.label_en,'labelAr',quota.label_ar));
    INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES (tenant_value,'SYSTEM','billing',CASE edge.action WHEN 'RAISE' THEN kind_value ELSE 'billing.quota_resolved' END,
      'billing_limit',key_value,params_value,'billing-quota');
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.apply_billing_quota(uuid,text,numeric,timestamptz,boolean) FROM PUBLIC,
  wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client,wasalx_metering_ingest_client,wasalx_billing_gateway_client;

-- AFTER INSERT fires only for an accepted row, including ON CONFLICT replays.
-- The reconciler reports the same activity to the ledger and daily rollups.
CREATE OR REPLACE FUNCTION app.enforce_billing_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE key_value text:=TG_ARGV[0]; units numeric:=0; observed timestamptz; admit boolean:=true;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'tenant_subscriptions' THEN
      IF TG_OP='INSERT' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('billing-start:'||NEW.tenant_id,0));
      END IF;
      FOR key_value IN SELECT limit_key FROM public.billing_limit_definitions ORDER BY position LOOP
        PERFORM app.apply_billing_quota(NEW.tenant_id,key_value,0,NULL,false);
      END LOOP;
      RETURN NULL;
    WHEN 'usage_meter_events' THEN
      IF NEW.source='control-api' AND NEW.source_subject='metering-reconciler'
         AND NEW.source_event_id='control-api:'||to_char(NEW.period_start AT TIME ZONE 'UTC','YYYYMMDDHH24')||':'||lower(NEW.meter_key)
         THEN RETURN NULL; END IF;
      SELECT limit_key INTO key_value FROM public.billing_limit_definitions WHERE meter_key=NEW.meter_key;
      IF NOT FOUND OR NEW.quantity=0 THEN RETURN NULL; END IF;
      observed:=NEW.period_start;
      units:=NEW.quantity;
    WHEN 'delivery_outbox' THEN
      IF TG_OP='INSERT' THEN units:=1; END IF;
    WHEN 'normalized_messages' THEN units:=1;
    WHEN 'media_objects' THEN units:=NEW.byte_size;
    ELSE
      IF TG_OP='DELETE' THEN
        PERFORM app.apply_billing_quota(OLD.tenant_id,key_value,0,NULL,false);
        RETURN NULL;
      END IF;
      IF TG_TABLE_NAME='tenant_invitations' THEN
        admit:=NEW.state='PENDING' AND NEW.expires_at>now()
          AND (TG_OP='INSERT' OR OLD.state<>'PENDING' OR OLD.expires_at<=now());
      ELSIF TG_TABLE_NAME='tenant_memberships' AND TG_OP='INSERT' THEN
        admit:=NOT EXISTS (SELECT FROM public.tenant_invitations i JOIN public.users u ON u.id=i.accepted_by
          WHERE i.tenant_id=NEW.tenant_id AND i.accepted_by=NEW.user_id AND i.state='ACCEPTED'
            AND i.role=NEW.role AND i.email=lower(u.email) AND i.quota_exchange_xid=pg_current_xact_id());
      ELSIF key_value='NUMBERS' THEN
        admit:=NEW.state<>'REVOKED';
      ELSE
        admit:=NEW.state='ACTIVE' AND (TG_OP='INSERT' OR OLD.state<>'ACTIVE');
      END IF;
  END CASE;
  PERFORM app.apply_billing_quota(NEW.tenant_id,key_value,units,observed,admit);
  RETURN NULL;
END $$;

CREATE TRIGGER billing_quota_retry AFTER UPDATE OF state ON public.delivery_outbox
  FOR EACH ROW WHEN (OLD.state IN ('FAILED_TERMINAL','FAILED_RETRYABLE','OUTCOME_UNKNOWN') AND NEW.state='QUEUED') EXECUTE FUNCTION app.enforce_billing_limit('OUTBOUND_MESSAGES');
