-- Old subscriptions tie at zero and drain by tenant ID. New subscriptions
-- join the tail. A sequence keeps passes distinct even at a fixed transaction
-- time; gaps after rollback are harmless because row positions roll back.
ALTER TABLE public.tenant_subscriptions
  ADD COLUMN dunning_scan_order bigint NOT NULL DEFAULT 0,
  ADD COLUMN trial_notice_period_end timestamptz,
  ADD COLUMN renewal_notice_period_end timestamptz;

-- 0285 used tenant_id || ':' || current_period_end::text in the clock's
-- time zone. Compare instants, not display dates. Read both sides of a
-- dispatch in one snapshot and collapse repeated events and recipients.
WITH legacy_notices AS (
  SELECT tenant_id,kind,dedupe_key FROM public.notification_events
    WHERE action='RAISE' AND kind IN ('billing.trial_expiring','billing.renewal_upcoming')
  UNION ALL
  SELECT tenant_id,kind,dedupe_key FROM public.notifications
    WHERE kind IN ('billing.trial_expiring','billing.renewal_upcoming')
), notice_keys AS (
  SELECT tenant_id,kind,substr(dedupe_key,length(tenant_id::text)+2) AS period_text
  FROM legacy_notices WHERE starts_with(dedupe_key,tenant_id::text||':')
), receipts AS (
  SELECT s.tenant_id,
    bool_or(n.kind='billing.trial_expiring') AS trial,
    bool_or(n.kind='billing.renewal_upcoming') AS renewal
  FROM notice_keys n JOIN public.tenant_subscriptions s USING (tenant_id)
  WHERE s.current_period_end=CASE
    WHEN n.period_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?[+-][0-9]{2}(:[0-9]{2})?$'
      AND pg_input_is_valid(n.period_text,'timestamptz')
    THEN n.period_text::timestamptz END
  GROUP BY s.tenant_id
)
UPDATE public.tenant_subscriptions s
SET trial_notice_period_end=CASE WHEN r.trial THEN s.current_period_end END,
    renewal_notice_period_end=CASE WHEN r.renewal THEN s.current_period_end END
FROM receipts r WHERE r.tenant_id=s.tenant_id;

CREATE SEQUENCE public.billing_dunning_turn OWNED BY public.tenant_subscriptions.dunning_scan_order;
REVOKE ALL ON SEQUENCE public.billing_dunning_turn FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
ALTER TABLE public.tenant_subscriptions
  ALTER COLUMN dunning_scan_order SET DEFAULT nextval('public.billing_dunning_turn');
CREATE INDEX tenant_subscriptions_dunning_order_idx
  ON public.tenant_subscriptions (dunning_scan_order,tenant_id) WHERE state<>'CANCELLED';

-- A notice is due once per kind and period, even after the dispatcher
-- consumes its queue entry. The subscription lock protects the receipt.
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
  ELSIF subscription.lifecycle_state='TRIAL'
    AND subscription.current_period_end<=now()+make_interval(days=>policy.trial_notice_days)
    AND subscription.trial_notice_period_end IS DISTINCT FROM subscription.current_period_end THEN
    UPDATE public.tenant_subscriptions SET trial_notice_period_end=subscription.current_period_end
      WHERE tenant_id=tenant_value;
    PERFORM app.raise_billing_notification(tenant_value,'billing.trial_expiring',tenant_value::text||':'||subscription.current_period_end::text,
      jsonb_build_object('date',to_char(subscription.current_period_end AT TIME ZONE 'UTC','YYYY-MM-DD')));
  ELSIF subscription.lifecycle_state IN ('PAST_DUE','GRACE','READ_ONLY','SUSPENDED')
    AND (subscription.last_dunning_notified_at IS NULL OR subscription.last_dunning_notified_at<=now()-make_interval(days=>policy.dunning_interval_days)) THEN
    PERFORM app.raise_billing_notification(tenant_value,'billing.dunning',tenant_value::text||':billing-dunning',jsonb_build_object('state',subscription.lifecycle_state));
    UPDATE public.tenant_subscriptions SET last_dunning_notified_at=now() WHERE tenant_id=tenant_value;
  ELSIF subscription.lifecycle_state='ACTIVE'
    AND subscription.current_period_end<=now()+make_interval(days=>policy.trial_notice_days)
    AND subscription.renewal_notice_period_end IS DISTINCT FROM subscription.current_period_end THEN
    UPDATE public.tenant_subscriptions SET renewal_notice_period_end=subscription.current_period_end
      WHERE tenant_id=tenant_value;
    PERFORM app.raise_billing_notification(tenant_value,'billing.renewal_upcoming',tenant_value::text||':'||subscription.current_period_end::text,
      jsonb_build_object('date',to_char(subscription.current_period_end AT TIME ZONE 'UTC','YYYY-MM-DD')));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION app.advance_billing_periods(batch_size integer DEFAULT 50) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE s public.tenant_subscriptions;plan_value uuid;start_value timestamptz;end_value timestamptz;anchor_value timestamptz;index_value integer;length_value interval;changed integer:=0;after_state text;after_lifecycle text;after_revision bigint;
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'invalid batch' USING ERRCODE='22023'; END IF;
  FOR s IN SELECT sub.* FROM public.tenant_subscriptions sub JOIN public.tenants t ON t.id=sub.tenant_id WHERE sub.state<>'CANCELLED' AND sub.current_period_end<=now() AND t.state<>'DELETING' ORDER BY sub.current_period_end,sub.tenant_id LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED LOOP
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

  -- No cursor can skip a busy tenant permanently. Only rows locked and
  -- checked by this call move to the tail, without changing business revisions.
  FOR s IN
    SELECT sub.* FROM public.tenant_subscriptions sub
    JOIN public.tenants t ON t.id=sub.tenant_id
    WHERE sub.state<>'CANCELLED' AND t.state<>'DELETING'
    ORDER BY sub.dunning_scan_order,sub.tenant_id
    LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED
  LOOP
    PERFORM app.refresh_subscription_standing(s.tenant_id);
    PERFORM app.refresh_billing_lifecycle(s.tenant_id);
    UPDATE public.tenant_subscriptions SET dunning_scan_order=nextval('public.billing_dunning_turn')
      WHERE tenant_id=s.tenant_id
      RETURNING state,lifecycle_state,revision INTO after_state,after_lifecycle,after_revision;
    IF s.state IS DISTINCT FROM after_state OR s.lifecycle_state IS DISTINCT FROM after_lifecycle
      OR s.revision IS DISTINCT FROM after_revision THEN changed:=changed+1; END IF;
  END LOOP;
  RETURN changed+app.clear_closed_billing(batch_size);
END $$;
