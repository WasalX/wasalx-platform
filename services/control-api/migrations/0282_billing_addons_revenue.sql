BEGIN;
-- Add-ons are platform catalog rows. Tenant overrides are explicit and auditable.
CREATE TABLE public.billing_addons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  addon_key text NOT NULL UNIQUE CHECK (addon_key ~ '^[a-z][a-z0-9-]{1,39}$'),
  name_en text NOT NULL CHECK (length(name_en) BETWEEN 1 AND 80),
  name_ar text NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 80),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  currency text NOT NULL CHECK (currency IN ('SAR','USD')),
  quota bigint CHECK (quota IS NULL OR quota >= 0),
  term text NOT NULL DEFAULT 'MONTH' CHECK (term IN ('MONTH','YEAR','ONE_TIME')),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','RETIRED')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.tenant_billing_addon_overrides (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  addon_id uuid NOT NULL REFERENCES public.billing_addons(id),
  price_minor bigint CHECK (price_minor IS NULL OR price_minor >= 0),
  quota bigint CHECK (quota IS NULL OR quota >= 0),
  term text CHECK (term IS NULL OR term IN ('MONTH','YEAR','ONE_TIME')),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 255),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, addon_id)
);
CREATE TABLE public.billing_adjustment_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  invoice_id uuid, meta_cost_statement_id uuid, kind text NOT NULL CHECK (kind IN ('CREDIT','DEBIT')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0), currency text NOT NULL CHECK (currency IN ('SAR','USD')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 240 AND reason !~ '[[:cntrl:]]'),
  actor_subject text NOT NULL CHECK (length(actor_subject) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES public.billing_invoices(tenant_id,id) ON DELETE SET NULL (invoice_id),
  FOREIGN KEY (tenant_id, meta_cost_statement_id) REFERENCES public.meta_cost_statement_versions(tenant_id,id) ON DELETE SET NULL (meta_cost_statement_id)
);
CREATE INDEX billing_adjustment_ledger_page_idx ON public.billing_adjustment_ledger(tenant_id,created_at DESC,id DESC);
ALTER TABLE public.billing_invoices ADD COLUMN meta_cost_statement_id uuid;
ALTER TABLE public.billing_invoices ADD CONSTRAINT billing_invoice_meta_statement_fk
  FOREIGN KEY (tenant_id,meta_cost_statement_id) REFERENCES public.meta_cost_statement_versions(tenant_id,id) ON DELETE SET NULL (meta_cost_statement_id);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_billing_addon_overrides','billing_adjustment_ledger'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.operator_billing_catalog() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT (SELECT jsonb_build_object('settings',jsonb_build_object('sellerName',b.seller_name,'sellerTaxNumber',b.seller_tax_number,
    'sellerRegistrationNumber',b.seller_registration_number,'sarPerUsd',b.sar_per_usd,'sellerAddress',b.seller_address,
    'paymentInstructionsEn',b.payment_instructions_en,'paymentInstructionsAr',b.payment_instructions_ar,'taxBasisPoints',b.tax_basis_points,
    'abroadTaxTreatment',b.abroad_tax_treatment,'outOfScopeReasonEn',b.out_of_scope_reason_en,'outOfScopeReasonAr',b.out_of_scope_reason_ar,
    'paymentDueDays',b.payment_due_days,'invoicePrefix',b.invoice_prefix,'recordRetentionYears',b.record_retention_years,'paymentProvider',b.payment_provider,'version',b.version),
    'limitDefinitions',(SELECT jsonb_agg(jsonb_build_object('key',limit_key,'kind',kind) ORDER BY position) FROM public.billing_limit_definitions),
    'plans',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'key',p.plan_key,'position',p.position,'state',p.state,'selfService',p.self_service,'revision',p.revision,'current',app.billing_version_json(v.id),'organizations',(SELECT count(*) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions sv ON sv.id=s.plan_version_id WHERE sv.plan_id=p.id AND s.state<>'CANCELLED')) ORDER BY p.position,p.plan_key) FROM public.billing_plans p JOIN LATERAL (SELECT id FROM public.billing_plan_versions WHERE plan_id=p.id ORDER BY version DESC LIMIT 1) v ON true),'[]'::jsonb),
    'addons',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'key',a.addon_key,'nameEn',a.name_en,'nameAr',a.name_ar,'unitPriceMinor',a.unit_price_minor,'currency',a.currency,'quota',a.quota,'term',a.term,'state',a.state) ORDER BY a.addon_key) FROM public.billing_addons a),'[]'::jsonb)) FROM public.billing_settings b WHERE b.singleton)
$$;

-- Immediate changes create a signed ledger entry for the unused current-period value.
CREATE FUNCTION app.operator_billing_plan_now(tenant_value uuid,version_value uuid,expected_revision bigint,trial_days_value integer,request_key text,request_hash text,actor_value text,request_value text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE s public.tenant_subscriptions; old_price bigint; new_price bigint; old_currency text; new_currency text; old_interval text; new_interval text; credit bigint; adjustment bigint; adjustment_kind text; remaining numeric; existing public.billing_operator_requests; response_value jsonb;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value AND state='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
  IF trial_days_value<0 OR trial_days_value>365 THEN RAISE EXCEPTION 'invalid trial days' USING ERRCODE='22023'; END IF;
  INSERT INTO public.billing_operator_requests(idempotency_key,request_sha256,operator_subject,tenant_id) VALUES(request_key,request_hash,actor_value,tenant_value) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN SELECT * INTO existing FROM public.billing_operator_requests WHERE idempotency_key=request_key; IF existing.request_sha256<>request_hash OR existing.operator_subject<>actor_value OR existing.tenant_id<>tenant_value THEN RAISE EXCEPTION 'idempotency key reused' USING ERRCODE='23505'; END IF; RETURN existing.response||'{"duplicate":true}'::jsonb; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-subscription:'||tenant_value,0));
  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  IF COALESCE(s.revision,0)<>expected_revision THEN RAISE EXCEPTION 'subscription changed' USING ERRCODE='40001'; END IF;
  SELECT price_minor,currency,billing_interval INTO new_price,new_currency,new_interval FROM public.billing_plan_versions v JOIN public.billing_plans p ON p.id=v.plan_id WHERE v.id=version_value AND p.state='ACTIVE';
  IF new_price IS NULL THEN RAISE EXCEPTION 'plan is not available' USING ERRCODE='P0002'; END IF;
  IF s.tenant_id IS NULL OR s.state IN ('CANCELLED','TRIALING') THEN
    IF s.tenant_id IS NOT NULL AND trial_days_value<>0 THEN RAISE EXCEPTION 'trial days only apply to new subscriptions' USING ERRCODE='22023'; END IF;
    IF s.state='TRIALING' THEN
      UPDATE public.tenant_subscriptions SET plan_version_id=version_value,next_plan_version_id=NULL,revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
    ELSE
      PERFORM app.start_subscription(tenant_value,version_value,trial_days_value);
    END IF;
    response_value:=app.billing_tenant_json(tenant_value)||jsonb_build_object('prorationCreditMinor',0,'prorationAdjustmentMinor',0,'duplicate',false);
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id) VALUES(actor_value,'billing.plan_changed_immediately','tenant_subscription',tenant_value::text,jsonb_build_object('new_plan_version_id',version_value,'trial_days',trial_days_value),request_value);
    INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id) VALUES(tenant_value,'PLATFORM_OPERATOR',actor_value,'billing.plan_changed_immediately','tenant_subscription',tenant_value::text,jsonb_build_object('new_plan_version_id',version_value,'trial_days',trial_days_value),request_value);
    UPDATE public.billing_operator_requests SET response=response_value WHERE idempotency_key=request_key; RETURN response_value;
  END IF;
  SELECT price_minor,currency,billing_interval INTO old_price,old_currency,old_interval FROM public.billing_plan_versions WHERE id=s.plan_version_id;
  IF old_currency<>new_currency OR old_interval<>new_interval THEN RAISE EXCEPTION 'immediate plan change requires matching currency and interval' USING ERRCODE='22023'; END IF;
  remaining:=GREATEST(EXTRACT(EPOCH FROM (s.current_period_end-now())) / NULLIF(EXTRACT(EPOCH FROM (s.current_period_end-s.current_period_start)),0),0);
  adjustment:=round((old_price-new_price)*remaining); credit:=GREATEST(adjustment,0); adjustment_kind:=CASE WHEN adjustment>=0 THEN 'CREDIT' ELSE 'DEBIT' END;
  UPDATE public.tenant_subscriptions SET plan_version_id=version_value,next_plan_version_id=NULL,revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
  IF adjustment<>0 THEN INSERT INTO public.billing_adjustment_ledger(tenant_id,kind,amount_minor,currency,reason,actor_subject) SELECT tenant_value,adjustment_kind,abs(adjustment),v.currency,'Prorated immediate plan change',actor_value FROM public.billing_plan_versions v WHERE v.id=s.plan_version_id; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id) VALUES(actor_value,'billing.plan_changed_immediately','tenant_subscription',tenant_value::text,jsonb_build_object('old_plan_version_id',s.plan_version_id,'new_plan_version_id',version_value,'credit_minor',credit),request_value);
  INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
    VALUES(tenant_value,'PLATFORM_OPERATOR',actor_value,'billing.plan_changed_immediately','tenant_subscription',tenant_value::text,
      jsonb_build_object('plan_version_id',s.plan_version_id),jsonb_build_object('plan_version_id',version_value,'proration_credit_minor',credit,'proration_adjustment_minor',adjustment),request_value);
  response_value:=app.billing_tenant_json(tenant_value)||jsonb_build_object('prorationCreditMinor',credit,'prorationAdjustmentMinor',adjustment,'duplicate',false); UPDATE public.billing_operator_requests SET response=response_value WHERE idempotency_key=request_key; RETURN response_value;
END $$;

CREATE FUNCTION app.operator_billing_addon_override(tenant_value uuid,addon_value uuid,price_value bigint,quota_value bigint,term_value text,expected_revision bigint,actor_value text,request_value text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value AND state='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.billing_addons WHERE id=addon_value AND state='ACTIVE') THEN RAISE EXCEPTION 'add-on not found' USING ERRCODE='P0002'; END IF;
  IF expected_revision<0 THEN RAISE EXCEPTION 'invalid override revision' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenant_billing_addon_overrides WHERE tenant_id=tenant_value AND addon_id=addon_value) AND expected_revision<>0 THEN RAISE EXCEPTION 'add-on override changed' USING ERRCODE='40001'; END IF;
  INSERT INTO public.tenant_billing_addon_overrides(tenant_id,addon_id,price_minor,quota,term,updated_by) VALUES(tenant_value,addon_value,price_value,quota_value,term_value,actor_value)
  ON CONFLICT (tenant_id,addon_id) DO UPDATE SET price_minor=EXCLUDED.price_minor,quota=EXCLUDED.quota,term=EXCLUDED.term,revision=tenant_billing_addon_overrides.revision+1,updated_by=EXCLUDED.updated_by,updated_at=now() WHERE tenant_billing_addon_overrides.revision=expected_revision;
  IF NOT FOUND THEN RAISE EXCEPTION 'add-on override changed' USING ERRCODE='40001'; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id) VALUES(actor_value,'billing.addon_override_updated','billing_addon',addon_value::text,jsonb_build_object('tenant_id',tenant_value,'price_minor',price_value,'quota',quota_value,'term',term_value),request_value);
  INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES(tenant_value,'PLATFORM_OPERATOR',actor_value,'billing.addon_override_updated','billing_addon',addon_value::text,
      jsonb_build_object('addon_id',addon_value,'price_minor',price_value,'quota',quota_value,'term',term_value),request_value);
  SELECT jsonb_build_object('tenantId',tenant_value,'addonId',addon_value,'priceMinor',price_value,'quota',quota_value,'term',term_value) INTO result; RETURN result;
END $$;

CREATE FUNCTION app.operator_billing_addons(tenant_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id',a.id,'key',a.addon_key,'nameEn',a.name_en,'nameAr',a.name_ar,
    'priceMinor',COALESCE(o.price_minor,a.unit_price_minor),'quota',COALESCE(o.quota,a.quota),'term',COALESCE(o.term,a.term),'currency',a.currency,'overrideRevision',o.revision) ORDER BY a.addon_key),'[]'::jsonb)
  FROM public.billing_addons a LEFT JOIN public.tenant_billing_addon_overrides o ON o.tenant_id=tenant_value AND o.addon_id=a.id WHERE a.state='ACTIVE'
$$;

CREATE FUNCTION app.operator_billing_revenue(cursor_value uuid,limit_value integer,actor_value text,request_value text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id) VALUES(actor_value,'billing.revenue_inspected','billing_revenue','platform',jsonb_build_object('limit',limit_value),request_value);
  WITH rows AS (SELECT i.id,i.tenant_id,t.name AS tenant_name,i.currency,i.total_minor-i.paid_minor AS due_minor,i.due_at,
    CASE WHEN i.due_at<=now() THEN 'PAST_DUE' ELSE 'OPEN' END AS state,
    CASE WHEN i.due_at<=now() THEN 'Contact payer' ELSE 'Monitor' END AS next_action
    FROM public.billing_invoices i JOIN public.tenants t ON t.id=i.tenant_id WHERE i.state='OPEN' AND (cursor_value IS NULL OR (i.due_at,i.id)>(SELECT due_at,id FROM public.billing_invoices WHERE id=cursor_value)) ORDER BY i.due_at,i.id LIMIT LEAST(GREATEST(limit_value,1),200)+1), shown AS (SELECT * FROM rows LIMIT LEAST(GREATEST(limit_value,1),200))
  SELECT jsonb_build_object('mrrMinor',jsonb_build_object('SAR',COALESCE((SELECT sum(v.price_minor) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions v ON v.id=s.plan_version_id WHERE s.state IN ('ACTIVE','PAST_DUE') AND v.billing_interval='MONTH' AND v.currency='SAR'),0),'USD',COALESCE((SELECT sum(v.price_minor) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions v ON v.id=s.plan_version_id WHERE s.state IN ('ACTIVE','PAST_DUE') AND v.billing_interval='MONTH' AND v.currency='USD'),0)),
    'arrMinor',jsonb_build_object('SAR',COALESCE((SELECT sum(CASE WHEN v.billing_interval='YEAR' THEN v.price_minor ELSE v.price_minor*12 END) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions v ON v.id=s.plan_version_id WHERE s.state IN ('ACTIVE','PAST_DUE') AND v.currency='SAR'),0),'USD',COALESCE((SELECT sum(CASE WHEN v.billing_interval='YEAR' THEN v.price_minor ELSE v.price_minor*12 END) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions v ON v.id=s.plan_version_id WHERE s.state IN ('ACTIVE','PAST_DUE') AND v.currency='USD'),0)),
    'arAging',jsonb_build_object('current',jsonb_build_object('SAR',COALESCE((SELECT sum(i.total_minor-i.paid_minor) FROM public.billing_invoices i WHERE i.state='OPEN' AND i.due_at>now() AND i.currency='SAR'),0),'USD',COALESCE((SELECT sum(i.total_minor-i.paid_minor) FROM public.billing_invoices i WHERE i.state='OPEN' AND i.due_at>now() AND i.currency='USD'),0)),'pastDue',jsonb_build_object('SAR',COALESCE((SELECT sum(i.total_minor-i.paid_minor) FROM public.billing_invoices i WHERE i.state='OPEN' AND i.due_at<=now() AND i.currency='SAR'),0),'USD',COALESCE((SELECT sum(i.total_minor-i.paid_minor) FROM public.billing_invoices i WHERE i.state='OPEN' AND i.due_at<=now() AND i.currency='USD'),0))),
    'delinquency',COALESCE((SELECT jsonb_agg(jsonb_build_object('invoiceId',d.id,'tenantId',d.tenant_id,'tenantName',d.tenant_name,'currency',d.currency,'dueMinor',d.due_minor,'dueAt',d.due_at,'nextAction',d.next_action,'suspensionState',(SELECT sub.state FROM public.tenant_subscriptions sub WHERE sub.tenant_id=d.tenant_id)) ORDER BY d.due_at,d.id) FROM shown d),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM rows)>(SELECT count(*) FROM shown) THEN (SELECT id FROM shown ORDER BY due_at DESC,id DESC LIMIT 1) END) INTO result;
  RETURN result;
END $$;

CREATE FUNCTION app.operator_billing_adjustment(tenant_value uuid,invoice_value uuid,statement_value uuid,kind_value text,amount_value bigint,currency_value text,reason_value text,actor_value text,request_key text,request_hash text,request_value text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb; adjustment_id uuid; existing public.billing_operator_requests; linked_currency text; linked_state text; linked_lifecycle text;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value AND state='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.billing_operator_requests(idempotency_key,request_sha256,operator_subject,tenant_id) VALUES(request_key,request_hash,actor_value,tenant_value) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN SELECT * INTO existing FROM public.billing_operator_requests WHERE idempotency_key=request_key; IF existing.request_sha256<>request_hash OR existing.operator_subject<>actor_value OR existing.tenant_id<>tenant_value THEN RAISE EXCEPTION 'idempotency key reused' USING ERRCODE='23505'; END IF; RETURN existing.response||'{"duplicate":true}'::jsonb; END IF;
  IF kind_value NOT IN ('CREDIT','DEBIT') OR amount_value<=0 THEN RAISE EXCEPTION 'invalid adjustment' USING ERRCODE='22023'; END IF;
  IF invoice_value IS NOT NULL THEN
    SELECT currency,state INTO linked_currency,linked_state FROM public.billing_invoices WHERE tenant_id=tenant_value AND id=invoice_value;
    IF linked_currency IS NULL THEN RAISE EXCEPTION 'invoice not found' USING ERRCODE='P0002'; END IF;
    IF linked_state='VOID' THEN RAISE EXCEPTION 'invoice is void' USING ERRCODE='22023'; END IF;
    IF linked_currency<>currency_value THEN RAISE EXCEPTION 'adjustment currency does not match invoice' USING ERRCODE='22023'; END IF;
  END IF;
  IF statement_value IS NOT NULL THEN
    SELECT currency,lifecycle INTO linked_currency,linked_lifecycle FROM public.meta_cost_statement_versions WHERE tenant_id=tenant_value AND id=statement_value;
    IF linked_currency IS NULL THEN RAISE EXCEPTION 'cost statement not found' USING ERRCODE='P0002'; END IF;
    IF linked_lifecycle<>'PUBLISHED' THEN RAISE EXCEPTION 'cost statement is not approved' USING ERRCODE='22023'; END IF;
    IF linked_currency<>currency_value THEN RAISE EXCEPTION 'adjustment currency does not match cost statement' USING ERRCODE='22023'; END IF;
  END IF;
  INSERT INTO public.billing_adjustment_ledger(tenant_id,invoice_id,meta_cost_statement_id,kind,amount_minor,currency,reason,actor_subject) VALUES(tenant_value,invoice_value,statement_value,kind_value,amount_value,currency_value,reason_value,actor_value) RETURNING id INTO adjustment_id;
  result:=jsonb_build_object('targetId',adjustment_id,'duplicate',false);
  UPDATE public.billing_operator_requests SET response=result WHERE idempotency_key=request_key;
  INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES(tenant_value,'PLATFORM_OPERATOR',actor_value,'billing.adjustment_recorded','billing_adjustment',adjustment_id::text,
      jsonb_build_object('kind',kind_value,'amount_minor',amount_value,'currency',currency_value,'invoice_id',invoice_value,'meta_cost_statement_id',statement_value),request_value);
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id) VALUES(actor_value,'billing.adjustment_recorded','billing_adjustment',result->>'targetId',jsonb_build_object('tenant_id',tenant_value,'kind',kind_value,'amount_minor',amount_value,'currency',currency_value),request_value);
  RETURN result;
END $$;
REVOKE ALL ON public.billing_addons,public.tenant_billing_addon_overrides,public.billing_adjustment_ledger FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.operator_billing_addons(uuid),app.operator_billing_addon_override(uuid,uuid,bigint,bigint,text,bigint,text,text),app.operator_billing_revenue(uuid,integer,text,text),app.operator_billing_adjustment(uuid,uuid,uuid,text,bigint,text,text,text,text,text,text),app.operator_billing_plan_now(uuid,uuid,bigint,integer,text,text,text,text) TO wasalx_platform_operations_client;
COMMIT;
