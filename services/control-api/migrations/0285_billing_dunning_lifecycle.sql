-- Hierarchical billing dunning policy and subscription lifecycle guards.
-- Resolution order is tenant -> plan -> system. The existing billing state remains
-- compatible with invoice/payment APIs while lifecycle_state gates workspace work.
CREATE TABLE public.billing_dunning_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('SYSTEM','PLAN','TENANT')),
  plan_id uuid REFERENCES public.billing_plans(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  trial_notice_days integer CHECK (trial_notice_days BETWEEN 0 AND 365),
  grace_period_days integer CHECK (grace_period_days BETWEEN 0 AND 365),
  read_only_days integer CHECK (read_only_days BETWEEN 0 AND 365),
  dunning_interval_days integer CHECK (dunning_interval_days BETWEEN 1 AND 30),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope='SYSTEM' AND plan_id IS NULL AND tenant_id IS NULL)
    OR (scope='PLAN' AND plan_id IS NOT NULL AND tenant_id IS NULL)
    OR (scope='TENANT' AND plan_id IS NULL AND tenant_id IS NOT NULL))
);
CREATE UNIQUE INDEX billing_dunning_system_idx ON public.billing_dunning_policies (scope) WHERE scope='SYSTEM';
CREATE UNIQUE INDEX billing_dunning_plan_idx ON public.billing_dunning_policies (plan_id) WHERE scope='PLAN';
CREATE UNIQUE INDEX billing_dunning_tenant_idx ON public.billing_dunning_policies (tenant_id) WHERE scope='TENANT';
INSERT INTO public.billing_dunning_policies (scope,trial_notice_days,grace_period_days,read_only_days,dunning_interval_days) VALUES ('SYSTEM',3,7,7,3);
ALTER TABLE public.billing_dunning_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_dunning_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.billing_dunning_policies USING (tenant_id = app.current_tenant_id()) WITH CHECK (tenant_id = app.current_tenant_id());
REVOKE ALL ON public.billing_dunning_policies FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;

ALTER TABLE public.tenant_subscriptions
  ADD COLUMN lifecycle_state text NOT NULL DEFAULT 'ACTIVE'
    CHECK (lifecycle_state IN ('TRIAL','ACTIVE','PAST_DUE','GRACE','READ_ONLY','SUSPENDED','RECOVERED')),
  ADD COLUMN grace_deadline timestamptz,
  ADD COLUMN lifecycle_revision bigint NOT NULL DEFAULT 1 CHECK (lifecycle_revision > 0),
  ADD COLUMN last_dunning_notified_at timestamptz;
UPDATE public.tenant_subscriptions SET lifecycle_state=CASE WHEN state='TRIALING' THEN 'TRIAL' WHEN state='CANCELLED' THEN 'SUSPENDED' ELSE 'ACTIVE' END;
CREATE INDEX tenant_subscriptions_lifecycle_idx ON public.tenant_subscriptions (lifecycle_state,current_period_end);

CREATE OR REPLACE FUNCTION app.billing_dunning_policy(tenant_value uuid)
RETURNS TABLE (trial_notice_days integer, grace_period_days integer, read_only_days integer, dunning_interval_days integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT COALESCE(tenant_policy.trial_notice_days,plan_policy.trial_notice_days,system_policy.trial_notice_days),
    COALESCE(tenant_policy.grace_period_days,plan_policy.grace_period_days,system_policy.grace_period_days),
    COALESCE(tenant_policy.read_only_days,plan_policy.read_only_days,system_policy.read_only_days),
    COALESCE(tenant_policy.dunning_interval_days,plan_policy.dunning_interval_days,system_policy.dunning_interval_days)
  FROM public.billing_dunning_policies system_policy
  LEFT JOIN public.tenant_subscriptions subscription ON subscription.tenant_id=tenant_value
  LEFT JOIN public.billing_plan_versions version ON version.id=subscription.plan_version_id
  LEFT JOIN public.billing_dunning_policies plan_policy ON plan_policy.scope='PLAN' AND plan_policy.plan_id=version.plan_id
  LEFT JOIN public.billing_dunning_policies tenant_policy ON tenant_policy.scope='TENANT' AND tenant_policy.tenant_id=tenant_value
  WHERE system_policy.scope='SYSTEM'
$$;

CREATE OR REPLACE FUNCTION app.raise_billing_notification(tenant_value uuid,kind_value text,key_value text,params_value jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key,params)
  VALUES (tenant_value,'RAISE',kind_value,key_value,params_value);
$$;

CREATE OR REPLACE FUNCTION app.billing_lifecycle_guard(tenant_value uuid,send_value boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE lifecycle text;deadline timestamptz;
BEGIN
  SELECT lifecycle_state,grace_deadline INTO lifecycle,deadline
    FROM public.tenant_subscriptions WHERE tenant_id=tenant_value;
  IF lifecycle IS NULL THEN RETURN true; END IF;
  IF lifecycle IN ('READ_ONLY','SUSPENDED') OR (deadline IS NOT NULL AND deadline<=now() AND lifecycle IN ('PAST_DUE','GRACE')) THEN
    RAISE EXCEPTION 'workspace billing lifecycle does not allow this operation' USING ERRCODE='55000',DETAIL=CASE WHEN send_value THEN 'outbound sending is disabled' ELSE 'workspace changes are disabled' END;
  END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION app.enforce_billing_lifecycle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  PERFORM app.billing_lifecycle_guard(NEW.tenant_id, TG_TABLE_NAME='delivery_outbox');
  RETURN NEW;
END;
$$;
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['connections','group_bindings','rule_sets','whatsapp_groups','tenant_memberships','delivery_outbox','tenant_invitations'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS billing_lifecycle_guard ON public.%I',table_name);
    EXECUTE format('CREATE TRIGGER billing_lifecycle_guard BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_lifecycle()',table_name);
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['group_bindings','rule_sets','whatsapp_groups'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS billing_lifecycle_update_guard ON public.%I',table_name);
    EXECUTE format('CREATE TRIGGER billing_lifecycle_update_guard BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_lifecycle()',table_name);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.enforce_billing_retry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  PERFORM app.billing_lifecycle_guard(NEW.tenant_id,true);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS billing_lifecycle_retry_guard ON public.delivery_outbox;
CREATE TRIGGER billing_lifecycle_retry_guard BEFORE UPDATE OF state ON public.delivery_outbox
  FOR EACH ROW WHEN (OLD.state='FAILED_TERMINAL' AND NEW.state='QUEUED') EXECUTE FUNCTION app.enforce_billing_retry();

CREATE OR REPLACE FUNCTION app.enforce_billing_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  PERFORM app.billing_lifecycle_guard(OLD.tenant_id,false);
  RETURN OLD;
END;
$$;
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['group_bindings','rule_sets','whatsapp_groups'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS billing_lifecycle_delete_guard ON public.%I',table_name);
    EXECUTE format('CREATE TRIGGER billing_lifecycle_delete_guard BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_delete()',table_name);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.refresh_billing_lifecycle(tenant_value uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE subscription public.tenant_subscriptions; policy record; next_state text; next_deadline timestamptz; has_overdue boolean; event_key text;
BEGIN
  SELECT * INTO subscription FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  IF subscription.tenant_id IS NULL THEN RETURN; END IF;
  SELECT * INTO policy FROM app.billing_dunning_policy(tenant_value);
  SELECT EXISTS (SELECT 1 FROM public.billing_invoices WHERE tenant_id=tenant_value AND state='OPEN' AND due_at<=now()) INTO has_overdue;
  next_state:=subscription.lifecycle_state;
  next_deadline:=subscription.grace_deadline;
  IF NOT has_overdue AND subscription.lifecycle_state IN ('PAST_DUE','GRACE','READ_ONLY','SUSPENDED') THEN
    next_state:='RECOVERED'; next_deadline:=NULL;
  ELSIF subscription.lifecycle_state='TRIAL' AND subscription.current_period_end<=now() THEN
    next_state:='ACTIVE'; next_deadline:=NULL;
  ELSIF has_overdue THEN
    IF subscription.lifecycle_state IN ('ACTIVE','RECOVERED') THEN
      next_state:='PAST_DUE'; next_deadline:=now()+make_interval(days=>policy.grace_period_days);
    ELSIF subscription.lifecycle_state='PAST_DUE' AND subscription.grace_deadline>now() THEN
      next_state:='GRACE';
    ELSIF subscription.lifecycle_state IN ('PAST_DUE','GRACE') AND subscription.grace_deadline<=now() THEN
      next_state:=CASE WHEN policy.read_only_days=0 THEN 'SUSPENDED' ELSE 'READ_ONLY' END;
    ELSIF subscription.lifecycle_state='READ_ONLY' AND subscription.grace_deadline+make_interval(days=>policy.read_only_days)<=now() THEN
      next_state:='SUSPENDED';
    END IF;
  END IF;
  IF next_state IS DISTINCT FROM subscription.lifecycle_state THEN
    UPDATE public.tenant_subscriptions SET lifecycle_state=next_state,grace_deadline=next_deadline,
      lifecycle_revision=lifecycle_revision+1,revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
    event_key:=tenant_value::text||':billing-dunning';
    IF next_state='RECOVERED' THEN
      INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key) VALUES (tenant_value,'RESOLVE','billing.dunning',event_key);
      UPDATE public.tenant_subscriptions SET last_dunning_notified_at=NULL WHERE tenant_id=tenant_value;
    ELSIF next_state IN ('PAST_DUE','GRACE','READ_ONLY','SUSPENDED') THEN
      PERFORM app.raise_billing_notification(tenant_value,'billing.dunning',event_key,jsonb_build_object('state',next_state));
      UPDATE public.tenant_subscriptions SET last_dunning_notified_at=now() WHERE tenant_id=tenant_value;
    END IF;
    INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
      VALUES (tenant_value,'SYSTEM','billing','billing.lifecycle_changed','tenant_subscription',tenant_value::text,
        jsonb_build_object('lifecycleState',subscription.lifecycle_state),jsonb_build_object('lifecycleState',next_state),'billing-lifecycle');
  ELSIF subscription.lifecycle_state='TRIAL' AND subscription.current_period_end<=now()+make_interval(days=>policy.trial_notice_days) THEN
    PERFORM app.raise_billing_notification(tenant_value,'billing.trial_expiring',tenant_value::text||':'||subscription.current_period_end::text,
      jsonb_build_object('date',to_char(subscription.current_period_end AT TIME ZONE 'UTC','YYYY-MM-DD')));
  ELSIF subscription.lifecycle_state IN ('PAST_DUE','GRACE','READ_ONLY','SUSPENDED')
    AND (subscription.last_dunning_notified_at IS NULL OR subscription.last_dunning_notified_at<=now()-make_interval(days=>policy.dunning_interval_days)) THEN
    PERFORM app.raise_billing_notification(tenant_value,'billing.dunning',tenant_value::text||':billing-dunning',jsonb_build_object('state',subscription.lifecycle_state));
    UPDATE public.tenant_subscriptions SET last_dunning_notified_at=now() WHERE tenant_id=tenant_value;
  ELSIF subscription.lifecycle_state='ACTIVE' AND subscription.current_period_end<=now()+make_interval(days=>policy.trial_notice_days) THEN
    PERFORM app.raise_billing_notification(tenant_value,'billing.renewal_upcoming',tenant_value::text||':'||subscription.current_period_end::text,
      jsonb_build_object('date',to_char(subscription.current_period_end AT TIME ZONE 'UTC','YYYY-MM-DD')));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION app.start_subscription(tenant_value uuid,version_value uuid,trial_days_value integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE start_value timestamptz:=now();end_value timestamptz;
BEGIN
  end_value:=start_value+CASE WHEN trial_days_value>0 THEN make_interval(days=>trial_days_value)
    ELSE app.billing_period_length((SELECT billing_interval FROM public.billing_plan_versions WHERE id=version_value)) END;
  INSERT INTO public.tenant_subscriptions AS s (tenant_id,plan_version_id,state,lifecycle_state,anchor_at,current_period_start,current_period_end)
  VALUES (tenant_value,version_value,CASE WHEN trial_days_value>0 THEN 'TRIALING' ELSE 'ACTIVE' END,
    CASE WHEN trial_days_value>0 THEN 'TRIAL' ELSE 'ACTIVE' END,start_value,start_value,end_value)
  ON CONFLICT (tenant_id) DO UPDATE SET plan_version_id=EXCLUDED.plan_version_id,next_plan_version_id=NULL,state=EXCLUDED.state,
    lifecycle_state=EXCLUDED.lifecycle_state,grace_deadline=NULL,anchor_at=EXCLUDED.anchor_at,period_index=0,current_period_start=EXCLUDED.current_period_start,
    current_period_end=EXCLUDED.current_period_end,cancel_at_period_end=false,revision=s.revision+1,lifecycle_revision=s.lifecycle_revision+1,updated_at=now();
  IF trial_days_value=0 THEN PERFORM app.issue_billing_invoice(tenant_value,version_value,start_value,end_value); END IF;
END $$;

CREATE OR REPLACE FUNCTION app.refresh_subscription_standing(tenant_value uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  UPDATE public.tenant_subscriptions s SET state=standing.state,revision=s.revision+1,updated_at=now()
    FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id=tenant_value AND i.state='OPEN' AND i.due_at<=now())
      THEN 'PAST_DUE' ELSE 'ACTIVE' END AS state) standing
   WHERE s.tenant_id=tenant_value AND s.state IN ('ACTIVE','PAST_DUE') AND s.state<>standing.state
$$;

CREATE OR REPLACE FUNCTION app.issue_billing_invoice(tenant_value uuid,version_value uuid,start_value timestamptz,end_value timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE plan public.billing_plan_versions;settings public.billing_settings;buyer_value jsonb;treatment text:='STANDARD';rate integer;tax bigint;result uuid;
BEGIN
  SELECT * INTO STRICT plan FROM public.billing_plan_versions WHERE id=version_value;
  IF plan.price_minor=0 THEN RETURN NULL; END IF;
  SELECT id INTO result FROM public.billing_invoices WHERE tenant_id=tenant_value AND period_start=start_value AND plan_version_id=version_value;
  IF result IS NOT NULL THEN RETURN result; END IF;
  settings:=app.take_billing_number();
  SELECT jsonb_build_object('name',legal_name,'taxNumber',tax_number,'registrationNumber',registration_number,'address',address,'email',billing_email)
    INTO buyer_value FROM public.tenant_billing_profiles WHERE tenant_id=tenant_value;
  IF buyer_value IS NULL THEN SELECT jsonb_build_object('name',name,'taxNumber','','registrationNumber','','email','','address','{"street":"","buildingNumber":"","district":"","city":"","postalCode":"","country":""}'::jsonb) INTO buyer_value FROM public.tenants WHERE id=tenant_value; END IF;
  rate:=settings.tax_basis_points;
  IF rate>0 AND buyer_value#>>'{address,country}' NOT IN ('',settings.seller_address->>'country') AND buyer_value->>'taxNumber' !~ '^3[0-9]{13}3$' THEN treatment:=settings.abroad_tax_treatment; IF treatment<>'STANDARD' THEN rate:=0; END IF; END IF;
  tax:=round(plan.price_minor::numeric*rate/10000);
  INSERT INTO public.billing_invoices (tenant_id,invoice_number,plan_version_id,currency,subtotal_minor,tax_basis_points,tax_minor,total_minor,tax_treatment,tax_reason,sar_rate,period_start,period_end,due_at,seller,buyer)
  VALUES (tenant_value,settings.invoice_prefix||lpad((settings.next_invoice_number-1)::text,6,'0'),version_value,plan.currency,plan.price_minor,rate,tax,plan.price_minor+tax,treatment,
    CASE treatment WHEN 'ZERO_RATED' THEN '{"en":"Export of services","ar":"صادرات المملكة من الخدمات"}'::jsonb WHEN 'OUT_OF_SCOPE' THEN jsonb_build_object('en',settings.out_of_scope_reason_en,'ar',settings.out_of_scope_reason_ar) END,
    CASE plan.currency WHEN 'SAR' THEN 1 ELSE settings.sar_per_usd END,start_value,end_value,now()+make_interval(days=>settings.payment_due_days),jsonb_build_object('name',settings.seller_name,'taxNumber',settings.seller_tax_number,'registrationNumber',settings.seller_registration_number,'address',settings.seller_address),buyer_value) RETURNING id INTO result;
  PERFORM app.raise_billing_notification(tenant_value,'billing.invoice_issued',result::text,jsonb_build_object('invoiceId',result));
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.billing_tenant_json(tenant_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object(
    'subscription',(SELECT jsonb_build_object('state',s.state,'lifecycleState',s.lifecycle_state,'plan',app.billing_version_json(s.plan_version_id),'nextPlan',app.billing_version_json(s.next_plan_version_id),'periodStart',s.current_period_start,'periodEnd',s.current_period_end,'cancelAtPeriodEnd',s.cancel_at_period_end,'graceDeadline',s.grace_deadline,'revision',s.revision) FROM public.tenant_subscriptions s WHERE s.tenant_id=tenant_value),
    'usage',(SELECT jsonb_agg(jsonb_build_object('key',d.limit_key,'kind',d.kind,'used',app.billing_usage(tenant_value,d.limit_key,COALESCE(s.current_period_start,date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),'limit',l.limit_value,'enforcement',l.enforcement) ORDER BY d.position) FROM public.billing_limit_definitions d LEFT JOIN public.tenant_subscriptions s ON s.tenant_id=tenant_value LEFT JOIN public.billing_plan_limits l ON l.plan_version_id=s.plan_version_id AND l.limit_key=d.limit_key),
    'profile',(SELECT jsonb_build_object('legalName',p.legal_name,'taxNumber',p.tax_number,'registrationNumber',p.registration_number,'address',p.address,'billingEmail',p.billing_email,'revision',p.revision) FROM public.tenant_billing_profiles p WHERE p.tenant_id=tenant_value),
    'balances',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'dueMinor',due) ORDER BY currency) FROM (SELECT currency,sum(total_minor-paid_minor) AS due FROM public.billing_invoices WHERE tenant_id=tenant_value AND state='OPEN' GROUP BY currency) open_balance),'[]'::jsonb),
    'overdue',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'dueMinor',due) ORDER BY currency) FROM (SELECT currency,sum(total_minor-paid_minor) AS due FROM public.billing_invoices WHERE tenant_id=tenant_value AND state='OPEN' AND due_at<=now() GROUP BY currency) overdue_balance),'[]'::jsonb)
  )
$$;

CREATE OR REPLACE FUNCTION app.advance_billing_periods(batch_size integer DEFAULT 50) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE s public.tenant_subscriptions;plan_value uuid;start_value timestamptz;end_value timestamptz;anchor_value timestamptz;index_value integer;length_value interval;changed integer:=0;overdue uuid;before_state text;before_lifecycle text;before_revision bigint;after_state text;after_lifecycle text;after_revision bigint;
BEGIN
  IF batch_size NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'invalid batch' USING ERRCODE='22023'; END IF;
  FOR s IN SELECT sub.* FROM public.tenant_subscriptions sub JOIN public.tenants t ON t.id=sub.tenant_id WHERE sub.state<>'CANCELLED' AND sub.current_period_end<=now() AND t.state<>'DELETING' ORDER BY sub.current_period_end LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED LOOP
    changed:=changed+1;
    IF s.cancel_at_period_end THEN
      UPDATE public.tenant_subscriptions SET state='CANCELLED',next_plan_version_id=NULL,cancel_at_period_end=false,lifecycle_state='SUSPENDED',revision=revision+1,lifecycle_revision=lifecycle_revision+1,updated_at=now() WHERE tenant_id=s.tenant_id;
      INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id) VALUES (s.tenant_id,'SYSTEM','billing','billing.subscription_ended','tenant_subscription',s.tenant_id::text,'{"state":"CANCELLED"}'::jsonb,'billing-period');
      CONTINUE; END IF;
    plan_value:=COALESCE(s.next_plan_version_id,s.plan_version_id); length_value:=app.billing_period_length((SELECT billing_interval FROM public.billing_plan_versions WHERE id=plan_value)); start_value:=s.current_period_end;
    IF s.state='TRIALING' OR s.next_plan_version_id IS NOT NULL THEN anchor_value:=start_value;index_value:=0; ELSE anchor_value:=s.anchor_at;index_value:=s.period_index+1; END IF;
    end_value:=anchor_value+length_value*(index_value+1);
    UPDATE public.tenant_subscriptions SET plan_version_id=plan_value,next_plan_version_id=NULL,anchor_at=anchor_value,period_index=index_value,current_period_start=start_value,current_period_end=end_value,state=CASE WHEN state='TRIALING' THEN 'ACTIVE' ELSE state END,lifecycle_state=CASE WHEN lifecycle_state='TRIAL' THEN 'ACTIVE' ELSE lifecycle_state END,grace_deadline=CASE WHEN lifecycle_state IN ('TRIAL','ACTIVE','RECOVERED') THEN NULL ELSE grace_deadline END,revision=revision+1,lifecycle_revision=lifecycle_revision+1,updated_at=now() WHERE tenant_id=s.tenant_id;
    PERFORM app.issue_billing_invoice(s.tenant_id,plan_value,start_value,end_value);
    INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id) VALUES (s.tenant_id,'SYSTEM','billing','billing.subscription_renewed','tenant_subscription',s.tenant_id::text,jsonb_build_object('plan_version_id',s.plan_version_id),jsonb_build_object('plan_version_id',plan_value,'period_end',end_value),'billing-period');
  END LOOP;
  FOR overdue IN SELECT sub.tenant_id FROM public.tenant_subscriptions sub
    WHERE sub.state<>'CANCELLED' AND sub.lifecycle_state IN ('TRIAL','ACTIVE','PAST_DUE','GRACE','READ_ONLY','SUSPENDED','RECOVERED')
    LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED LOOP
    SELECT state,lifecycle_state,revision INTO before_state,before_lifecycle,before_revision
      FROM public.tenant_subscriptions WHERE tenant_id=overdue;
    PERFORM app.refresh_subscription_standing(overdue); PERFORM app.refresh_billing_lifecycle(overdue);
    SELECT state,lifecycle_state,revision INTO after_state,after_lifecycle,after_revision
      FROM public.tenant_subscriptions WHERE tenant_id=overdue;
    IF before_state IS DISTINCT FROM after_state OR before_lifecycle IS DISTINCT FROM after_lifecycle
      OR before_revision IS DISTINCT FROM after_revision THEN changed:=changed+1; END IF;
  END LOOP;
  RETURN changed+app.clear_closed_billing(batch_size);
END $$;

CREATE OR REPLACE FUNCTION app.sync_billing_lifecycle_after_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  PERFORM app.refresh_subscription_standing(NEW.tenant_id);
  PERFORM app.refresh_billing_lifecycle(NEW.tenant_id);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS billing_invoice_lifecycle_sync ON public.billing_invoices;
CREATE TRIGGER billing_invoice_lifecycle_sync AFTER UPDATE OF state ON public.billing_invoices
  FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION app.sync_billing_lifecycle_after_invoice();

CREATE OR REPLACE FUNCTION app.sync_cancelled_billing_lifecycle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  IF NEW.state='CANCELLED' AND NEW.lifecycle_state IS DISTINCT FROM 'SUSPENDED' THEN
    UPDATE public.tenant_subscriptions SET lifecycle_state='SUSPENDED',grace_deadline=NULL,lifecycle_revision=lifecycle_revision+1 WHERE tenant_id=NEW.tenant_id;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS billing_subscription_cancel_lifecycle ON public.tenant_subscriptions;
CREATE TRIGGER billing_subscription_cancel_lifecycle AFTER UPDATE OF state ON public.tenant_subscriptions
  FOR EACH ROW WHEN (NEW.state='CANCELLED') EXECUTE FUNCTION app.sync_cancelled_billing_lifecycle();

DO $$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['billing_dunning_policy(uuid)','raise_billing_notification(uuid,text,text,jsonb)','billing_lifecycle_guard(uuid,boolean)','enforce_billing_lifecycle()','refresh_billing_lifecycle(uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app.%s FROM PUBLIC',signature);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION app.billing_dunning_policy(uuid),app.billing_lifecycle_guard(uuid,boolean) TO wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.raise_billing_notification(uuid,text,text,jsonb),app.refresh_billing_lifecycle(uuid) TO wasalx_metering_ingest_client,wasalx_platform_operations_client;

-- Payment completion is also a lifecycle recovery boundary. Keep this function in
-- the same transaction as the ledger update so a paid invoice cannot leave a
-- workspace blocked until the next scheduler pass.
CREATE OR REPLACE FUNCTION app.settle_billing_payment(tenant_value uuid,invoice_value uuid,amount_value bigint,method_value text,reference_value text,
  received_value date,recorded_value text,provider_value text,provider_payment_value text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE invoice public.billing_invoices;
BEGIN
  SELECT * INTO invoice FROM public.billing_invoices WHERE tenant_id=tenant_value AND id=invoice_value FOR UPDATE;
  IF invoice.id IS NULL THEN RAISE EXCEPTION 'invoice not found' USING ERRCODE='P0002'; END IF;
  IF invoice.state<>'OPEN' THEN RAISE EXCEPTION 'invoice is closed' USING ERRCODE='40001'; END IF;
  IF amount_value>invoice.total_minor-invoice.paid_minor OR received_value>(now() AT TIME ZONE 'UTC')::date+1 THEN RAISE EXCEPTION 'invalid payment' USING ERRCODE='22023'; END IF;
  INSERT INTO public.billing_payments (tenant_id,invoice_id,amount_minor,method,reference,received_on,recorded_by,provider,provider_payment_id)
  VALUES (tenant_value,invoice_value,amount_value,method_value,reference_value,received_value,recorded_value,provider_value,provider_payment_value);
  UPDATE public.billing_invoices SET paid_minor=paid_minor+amount_value,state=CASE WHEN paid_minor+amount_value=total_minor THEN 'PAID' ELSE 'OPEN' END,revision=revision+1,updated_at=now() WHERE id=invoice_value;
  PERFORM app.refresh_subscription_standing(tenant_value);
  PERFORM app.refresh_billing_lifecycle(tenant_value);
END $$;
