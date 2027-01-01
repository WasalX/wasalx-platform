CREATE INDEX tenant_subscriptions_renewal_order_idx
  ON public.tenant_subscriptions(renewal_retry_order NULLS FIRST,current_period_end,tenant_id) WHERE state<>'CANCELLED';

CREATE OR REPLACE FUNCTION app.advance_billing_periods(batch_size integer DEFAULT 50) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE s public.tenant_subscriptions;plan_value uuid;start_value timestamptz;end_value timestamptz;anchor_value timestamptz;index_value integer;length_value interval;changed integer:=0;after_state text;after_lifecycle text;after_revision bigint; failure text; invoice_value uuid;
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'invalid batch' USING ERRCODE='22023'; END IF;
  FOR s IN SELECT sub.* FROM public.tenant_subscriptions sub JOIN public.tenants t ON t.id=sub.tenant_id WHERE sub.state<>'CANCELLED' AND sub.current_period_end<=now() AND t.state<>'DELETING' ORDER BY sub.renewal_retry_order NULLS FIRST,sub.current_period_end,sub.tenant_id LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED LOOP
    IF s.cancel_at_period_end THEN
      changed:=changed+1;
      UPDATE public.tenant_subscriptions SET state='CANCELLED',next_plan_version_id=NULL,cancel_at_period_end=false,lifecycle_state='SUSPENDED',revision=revision+1,lifecycle_revision=lifecycle_revision+1,updated_at=now() WHERE tenant_id=s.tenant_id;
      INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id) VALUES (s.tenant_id,'SYSTEM','billing','billing.subscription_ended','tenant_subscription',s.tenant_id::text,'{"state":"CANCELLED"}'::jsonb,'billing-period');
      CONTINUE; END IF;
    BEGIN
      plan_value:=COALESCE(s.next_plan_version_id,s.plan_version_id); length_value:=app.billing_period_length((SELECT billing_interval FROM public.billing_plan_versions WHERE id=plan_value)); start_value:=s.current_period_end;
      IF s.state='TRIALING' OR s.next_plan_version_id IS NOT NULL THEN anchor_value:=start_value;index_value:=0; ELSE anchor_value:=s.anchor_at;index_value:=s.period_index+1; END IF;
      end_value:=anchor_value+length_value*(index_value+1);
      UPDATE public.tenant_subscriptions SET plan_version_id=plan_value,next_plan_version_id=NULL,anchor_at=anchor_value,period_index=index_value,current_period_start=start_value,current_period_end=end_value,state=CASE WHEN state='TRIALING' THEN 'ACTIVE' ELSE state END,lifecycle_state=CASE WHEN lifecycle_state='TRIAL' THEN 'ACTIVE' ELSE lifecycle_state END,grace_deadline=CASE WHEN lifecycle_state IN ('TRIAL','ACTIVE','RECOVERED') THEN NULL ELSE grace_deadline END,revision=revision+1,lifecycle_revision=lifecycle_revision+1,updated_at=now() WHERE tenant_id=s.tenant_id;
      invoice_value:=app.issue_billing_invoice(s.tenant_id,plan_value,start_value,end_value);
      IF s.owner_plan_version_id=plan_value AND EXISTS (SELECT FROM public.billing_invoices
        WHERE tenant_id=s.tenant_id AND id=invoice_value AND buyer->>'email'='') THEN
        RAISE EXCEPTION 'billing details are missing' USING ERRCODE='WX428',CONSTRAINT='billing_owner_profile';
      END IF;
      IF s.renewal_error IS NOT NULL THEN
        UPDATE public.tenant_subscriptions SET renewal_error=NULL,renewal_retry_order=NULL WHERE tenant_id=s.tenant_id;
      END IF;
      changed:=changed+1;
      INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id) VALUES (s.tenant_id,'SYSTEM','billing','billing.subscription_renewed','tenant_subscription',s.tenant_id::text,jsonb_build_object('plan_version_id',s.plan_version_id),jsonb_build_object('plan_version_id',plan_value,'period_end',end_value),'billing-period');
    EXCEPTION WHEN SQLSTATE '22003' OR SQLSTATE 'WX428' THEN
      GET STACKED DIAGNOSTICS failure=CONSTRAINT_NAME;
      IF failure='billing_document_range' THEN failure:='DOCUMENT_RANGE';
      ELSIF failure='billing_owner_profile' THEN failure:='BUYER_REQUIRED';
      ELSE RAISE; END IF;
      -- Period, number, notifications and balances rolled back together. Quarantine
      -- only this known failure at the tail, even if the clock hasn't advanced.
      UPDATE public.tenant_subscriptions SET renewal_error=failure,renewal_retry_order=nextval('public.billing_dunning_turn')
        WHERE tenant_id=s.tenant_id;
      IF s.renewal_error IS DISTINCT FROM failure THEN
        INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
          VALUES(s.tenant_id,'SYSTEM','billing','billing.renewal_blocked','tenant_subscription',s.tenant_id::text,
            jsonb_build_object('reason',failure,'period_start',s.current_period_end),'billing-period');
      END IF;
    END;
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
