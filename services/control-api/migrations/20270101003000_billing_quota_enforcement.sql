-- Tenant usage tracking, count limits,
-- idempotent 80% / 100% threshold alerts with auto-resolve, and dynamic
-- row-driven EN/AR limit labels.

-- 1. Dynamic localized labels on billing_limit_definitions.
ALTER TABLE public.billing_limit_definitions
  ADD COLUMN IF NOT EXISTS label_en text,
  ADD COLUMN IF NOT EXISTS label_ar text;

UPDATE public.billing_limit_definitions SET
  label_en = CASE limit_key
    WHEN 'NUMBERS' THEN 'Numbers' WHEN 'TEAM_MEMBERS' THEN 'People'
    WHEN 'ACTIVE_GROUPS' THEN 'Active groups' WHEN 'OUTBOUND_MESSAGES' THEN 'Messages sent'
    WHEN 'INBOUND_MESSAGES' THEN 'Messages received' WHEN 'MEDIA_BYTES' THEN 'Files'
    ELSE COALESCE(NULLIF(btrim(label_en),''),limit_key) END,
  label_ar = CASE limit_key
    WHEN 'NUMBERS' THEN 'الأرقام' WHEN 'TEAM_MEMBERS' THEN 'الأشخاص'
    WHEN 'ACTIVE_GROUPS' THEN 'المجموعات النشطة' WHEN 'OUTBOUND_MESSAGES' THEN 'الرسائل المرسلة'
    WHEN 'INBOUND_MESSAGES' THEN 'الرسائل المستلمة' WHEN 'MEDIA_BYTES' THEN 'الملفات'
    ELSE COALESCE(NULLIF(btrim(label_ar),''),limit_key) END
 WHERE label_en IS NULL OR label_ar IS NULL;

ALTER TABLE public.billing_limit_definitions
  ALTER COLUMN label_en SET NOT NULL,
  ALTER COLUMN label_ar SET NOT NULL,
  ADD CONSTRAINT billing_limit_definitions_label_en_check CHECK (length(btrim(label_en)) BETWEEN 1 AND 80 AND label_en !~ '[[:cntrl:]]'),
  ADD CONSTRAINT billing_limit_definitions_label_ar_check CHECK (length(btrim(label_ar)) BETWEEN 1 AND 80 AND label_ar !~ '[[:cntrl:]]');

-- 2. Widen enforcement modes to OBSERVE, WARN, BLOCK (legacy NOTIFY maps to WARN at runtime).
ALTER TABLE public.billing_plan_limits
  DROP CONSTRAINT billing_plan_limits_enforcement_check,
  ADD CONSTRAINT billing_plan_limits_enforcement_check CHECK (enforcement IN ('OBSERVE','WARN','BLOCK','NOTIFY'));

-- Keep the operator command's PERIOD guard. Also reject direct writes that
-- would bypass the command, and fail closed if an old catalog is inconsistent.
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.billing_plan_limits l JOIN public.billing_limit_definitions d USING (limit_key)
    WHERE l.enforcement='BLOCK' AND d.kind='PERIOD') THEN
    RAISE EXCEPTION 'usage limits cannot block' USING ERRCODE='22023';
  END IF;
END $$;
CREATE FUNCTION app.check_billing_block_kind() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.billing_limit_definitions WHERE limit_key=NEW.limit_key AND kind='COUNT') THEN
    RAISE EXCEPTION 'usage limits cannot block' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.check_billing_block_kind() FROM PUBLIC;
CREATE TRIGGER billing_block_kind BEFORE INSERT ON public.billing_plan_limits
  FOR EACH ROW WHEN (NEW.enforcement='BLOCK') EXECUTE FUNCTION app.check_billing_block_kind();

-- One bounded counter and set of open thresholds per tenant and dimension.
CREATE TABLE public.billing_quota_alert_states (
  tenant_id uuid NOT NULL REFERENCES public.tenant_subscriptions(tenant_id) ON DELETE CASCADE,
  limit_key text NOT NULL REFERENCES public.billing_limit_definitions(limit_key),
  period_start timestamptz NOT NULL,
  used numeric NOT NULL CHECK (used>=0),
  open_thresholds integer[] NOT NULL CHECK (open_thresholds <@ ARRAY[80,100]),
  PRIMARY KEY (tenant_id,limit_key)
);
ALTER TABLE public.billing_quota_alert_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_quota_alert_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.billing_quota_alert_states
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.billing_quota_alert_states
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client,wasalx_metering_ingest_client,wasalx_billing_gateway_client;

-- Bootstrap from captured hours plus source rows in the partial first hour
-- and the uncaptured tail. Subsequent reads use the transaction's counter.
CREATE OR REPLACE FUNCTION app.billing_usage(tenant_value uuid,key_value text,from_value timestamptz) RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE meter text; total numeric; checkpoint timestamptz; first_full timestamptz;
BEGIN
  CASE key_value
    WHEN 'NUMBERS' THEN RETURN (SELECT count(*) FROM public.connections WHERE tenant_id=tenant_value AND state<>'REVOKED');
    WHEN 'ACTIVE_GROUPS' THEN RETURN (SELECT count(*) FROM public.group_bindings WHERE tenant_id=tenant_value AND state='ACTIVE');
    WHEN 'TEAM_MEMBERS' THEN RETURN (SELECT count(*) FROM public.tenant_memberships WHERE tenant_id=tenant_value AND state='ACTIVE')
      +(SELECT count(*) FROM public.tenant_invitations WHERE tenant_id=tenant_value AND state='PENDING' AND expires_at>now());
    ELSE
      SELECT used INTO total FROM public.billing_quota_alert_states
       WHERE tenant_id=tenant_value AND limit_key=key_value AND period_start=from_value;
      IF FOUND THEN RETURN total; END IF;
  END CASE;
  SELECT meter_key INTO STRICT meter FROM public.billing_limit_definitions WHERE limit_key=key_value;
  SELECT next_period_start INTO STRICT checkpoint FROM public.metering_capture_state WHERE singleton;
  first_full:=date_trunc('hour',from_value,'UTC');
  IF first_full<from_value THEN first_full:=first_full+interval '1 hour'; END IF;
  SELECT COALESCE(sum(quantity),0) INTO total FROM public.usage_meter_events
   WHERE tenant_id=tenant_value AND meter_key=meter AND period_start>=from_value;
  RETURN total + CASE meter
    WHEN 'OUTBOUND_MESSAGES' THEN (SELECT count(*) FROM public.delivery_outbox
      WHERE tenant_id=tenant_value AND created_at>=from_value AND (created_at<first_full OR created_at>=checkpoint))
    WHEN 'INBOUND_MESSAGES' THEN (SELECT count(*) FROM public.normalized_messages
      WHERE tenant_id=tenant_value AND NOT from_api AND NOT from_me AND created_at>=from_value AND (created_at<first_full OR created_at>=checkpoint))
    WHEN 'MEDIA_BYTES' THEN (SELECT COALESCE(sum(byte_size),0) FROM public.media_objects
      WHERE tenant_id=tenant_value AND created_at>=from_value AND (created_at<first_full OR created_at>=checkpoint))
    ELSE 0 END;
END $$;

-- A subscription transition takes the same locks as a writer. The second
-- statement sees the previous writer's commit even after a last-slot race.
CREATE FUNCTION app.apply_billing_quota(tenant_value uuid,key_value text,delta numeric,observed timestamptz,admit boolean)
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
  IF quota.state<>'CANCELLED' AND quota.kind='COUNT' AND quota.mode='BLOCK' AND admit AND total>quota.cap THEN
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

-- Acceptance inserts the member first. Only an actual unexpired reservation
-- released in this transaction can pay for that same user's deferred join.
ALTER TABLE public.tenant_invitations ADD COLUMN quota_exchange_xid xid8;
CREATE FUNCTION app.record_quota_exchange() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.quota_exchange_xid:=CASE WHEN TG_OP='UPDATE' AND current_user='wasalx_tenant_admin_writer'
    AND OLD.state='PENDING'
    AND OLD.expires_at>now() AND NEW.state='ACCEPTED' AND OLD.tenant_id=NEW.tenant_id
    AND OLD.email=NEW.email AND OLD.role=NEW.role THEN pg_current_xact_id() END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.record_quota_exchange() FROM PUBLIC;
CREATE TRIGGER record_quota_exchange BEFORE INSERT OR UPDATE ON public.tenant_invitations
  FOR EACH ROW EXECUTE FUNCTION app.record_quota_exchange();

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
      units:=1;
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

CREATE TRIGGER billing_quota_subscription AFTER INSERT OR UPDATE OF plan_version_id,current_period_start,state
  ON public.tenant_subscriptions FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit();
CREATE TRIGGER billing_quota_meter AFTER INSERT ON public.usage_meter_events
  FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit();
CREATE TRIGGER billing_quota_outbound AFTER INSERT ON public.delivery_outbox
  FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit('OUTBOUND_MESSAGES');
CREATE TRIGGER billing_quota_inbound AFTER INSERT ON public.normalized_messages
  FOR EACH ROW WHEN (NOT NEW.from_api AND NOT NEW.from_me) EXECUTE FUNCTION app.enforce_billing_limit('INBOUND_MESSAGES');
CREATE TRIGGER billing_quota_media AFTER INSERT ON public.media_objects
  FOR EACH ROW WHEN (NEW.byte_size>0) EXECUTE FUNCTION app.enforce_billing_limit('MEDIA_BYTES');

CREATE OR REPLACE TRIGGER billing_limit_numbers_insert AFTER INSERT OR DELETE ON public.connections
  FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit('NUMBERS');
CREATE OR REPLACE TRIGGER billing_limit_numbers_update AFTER UPDATE OF state ON public.connections
  FOR EACH ROW WHEN ((OLD.state='REVOKED')<>(NEW.state='REVOKED')) EXECUTE FUNCTION app.enforce_billing_limit('NUMBERS');
CREATE OR REPLACE TRIGGER billing_limit_groups_insert AFTER INSERT OR DELETE ON public.group_bindings
  FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit('ACTIVE_GROUPS');
CREATE OR REPLACE TRIGGER billing_limit_groups_update AFTER UPDATE OF state ON public.group_bindings
  FOR EACH ROW WHEN ((OLD.state='ACTIVE')<>(NEW.state='ACTIVE')) EXECUTE FUNCTION app.enforce_billing_limit('ACTIVE_GROUPS');
CREATE OR REPLACE TRIGGER billing_limit_team_invite AFTER INSERT OR DELETE OR UPDATE OF state,expires_at ON public.tenant_invitations
  FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit('TEAM_MEMBERS');
CREATE OR REPLACE TRIGGER billing_limit_team_restore AFTER UPDATE OF state OR DELETE ON public.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_limit('TEAM_MEMBERS');
-- Acceptance inserts the membership before releasing its reserved invitation.
CREATE CONSTRAINT TRIGGER billing_limit_team_join AFTER INSERT ON public.tenant_memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state='ACTIVE') EXECUTE FUNCTION app.enforce_billing_limit('TEAM_MEMBERS');

DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT s.tenant_id,d.limit_key FROM public.tenant_subscriptions s
    CROSS JOIN public.billing_limit_definitions d WHERE s.state<>'CANCELLED' ORDER BY s.tenant_id,d.position LOOP
    PERFORM app.apply_billing_quota(item.tenant_id,item.limit_key,0,NULL,false);
  END LOOP;
END $$;

-- 7. Surface dynamic labelEn/labelAr, percentUsed, and thresholdState in JSON views.
CREATE OR REPLACE FUNCTION app.billing_version_json(version_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT jsonb_build_object('id',v.id,'planId',v.plan_id,'version',v.version,
    'nameEn',v.name_en,'nameAr',v.name_ar,'descriptionEn',v.description_en,'descriptionAr',v.description_ar,
    'currency',v.currency,'priceMinor',v.price_minor,'interval',v.billing_interval,'trialDays',v.trial_days,
    'limits',COALESCE((SELECT jsonb_agg(jsonb_build_object('key',l.limit_key,'value',l.limit_value,'enforcement',l.enforcement,'labelEn',d.label_en,'labelAr',d.label_ar) ORDER BY d.position)
      FROM public.billing_plan_limits l JOIN public.billing_limit_definitions d USING (limit_key) WHERE l.plan_version_id=v.id),'[]'::jsonb),
    'features',COALESCE((SELECT jsonb_agg(jsonb_build_object('key',f.feature_key,'included',f.included) ORDER BY f.feature_key)
      FROM public.billing_plan_features f WHERE f.plan_version_id=v.id),'[]'::jsonb))
  FROM public.billing_plan_versions v WHERE v.id=version_value
$$;

CREATE OR REPLACE FUNCTION app.billing_tenant_json(tenant_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object(
    'subscription',(SELECT jsonb_build_object('state',s.state,'lifecycleState',s.lifecycle_state,'plan',app.billing_version_json(s.plan_version_id),'nextPlan',app.billing_version_json(s.next_plan_version_id),'periodStart',s.current_period_start,'periodEnd',s.current_period_end,'cancelAtPeriodEnd',s.cancel_at_period_end,'graceDeadline',s.grace_deadline,'revision',s.revision) FROM public.tenant_subscriptions s WHERE s.tenant_id=tenant_value),
    'usage',(SELECT jsonb_agg(jsonb_build_object('key',u.limit_key,'kind',u.kind,'labelEn',u.label_en,'labelAr',u.label_ar,'used',u.used,'limit',u.limit_value,'enforcement',u.enforcement,
      'percentUsed',CASE WHEN u.limit_value IS NULL THEN NULL WHEN u.limit_value=0 THEN 100 ELSE floor((u.used*100)/u.limit_value) END,
      'thresholdState',CASE WHEN u.limit_value IS NULL THEN 'OK' WHEN u.used>=u.limit_value THEN CASE WHEN u.enforcement='BLOCK' THEN 'BLOCKED' ELSE 'REACHED' END WHEN u.limit_value>0 AND u.used*100>=u.limit_value*80 THEN 'WARNING' ELSE 'OK' END) ORDER BY u.position)
      FROM (SELECT d.limit_key,d.position,d.kind,d.label_en,d.label_ar,
        app.billing_usage(tenant_value,d.limit_key,COALESCE(s.current_period_start,date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')) AS used,
        l.limit_value,l.enforcement FROM public.billing_limit_definitions d
        LEFT JOIN public.tenant_subscriptions s ON s.tenant_id=tenant_value
        LEFT JOIN public.billing_plan_limits l ON l.plan_version_id=s.plan_version_id AND l.limit_key=d.limit_key) u),
    'profile',(SELECT jsonb_build_object('legalName',p.legal_name,'taxNumber',p.tax_number,'registrationNumber',p.registration_number,'address',p.address,'billingEmail',p.billing_email,'revision',p.revision) FROM public.tenant_billing_profiles p WHERE p.tenant_id=tenant_value),
    'balances',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'dueMinor',due) ORDER BY currency) FROM (SELECT currency,sum(total_minor-paid_minor) AS due FROM public.billing_invoices WHERE tenant_id=tenant_value AND state='OPEN' GROUP BY currency) open_balance),'[]'::jsonb),
    'overdue',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'dueMinor',due) ORDER BY currency) FROM (SELECT currency,sum(total_minor-paid_minor) AS due FROM public.billing_invoices WHERE tenant_id=tenant_value AND state='OPEN' AND due_at<=now() GROUP BY currency) overdue_balance),'[]'::jsonb)
  )
$$;

CREATE OR REPLACE FUNCTION app.operator_billing_catalog() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT (SELECT jsonb_build_object('settings',jsonb_build_object('sellerName',b.seller_name,'sellerTaxNumber',b.seller_tax_number,
    'sellerRegistrationNumber',b.seller_registration_number,'sarPerUsd',b.sar_per_usd,'sellerAddress',b.seller_address,
    'paymentInstructionsEn',b.payment_instructions_en,'paymentInstructionsAr',b.payment_instructions_ar,'taxBasisPoints',b.tax_basis_points,
    'abroadTaxTreatment',b.abroad_tax_treatment,'outOfScopeReasonEn',b.out_of_scope_reason_en,'outOfScopeReasonAr',b.out_of_scope_reason_ar,
    'paymentDueDays',b.payment_due_days,'invoicePrefix',b.invoice_prefix,'recordRetentionYears',b.record_retention_years,'paymentProvider',b.payment_provider,'version',b.version),
    'limitDefinitions',(SELECT jsonb_agg(jsonb_build_object('key',limit_key,'kind',kind,'labelEn',label_en,'labelAr',label_ar) ORDER BY position) FROM public.billing_limit_definitions),
    'plans',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'key',p.plan_key,'position',p.position,'state',p.state,'selfService',p.self_service,'revision',p.revision,'current',app.billing_version_json(v.id),'organizations',(SELECT count(*) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions sv ON sv.id=s.plan_version_id WHERE sv.plan_id=p.id AND s.state<>'CANCELLED')) ORDER BY p.position,p.plan_key) FROM public.billing_plans p JOIN LATERAL (SELECT id FROM public.billing_plan_versions WHERE plan_id=p.id ORDER BY version DESC LIMIT 1) v ON true),'[]'::jsonb),
    'addons',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'key',a.addon_key,'nameEn',a.name_en,'nameAr',a.name_ar,'unitPriceMinor',a.unit_price_minor,'currency',a.currency,'quota',a.quota,'term',a.term,'state',a.state) ORDER BY a.addon_key) FROM public.billing_addons a),'[]'::jsonb)) FROM public.billing_settings b WHERE b.singleton)
$$;
