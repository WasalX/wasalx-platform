-- An override is a quote, not an order. Only explicit activation snapshots
-- agreed terms. Keep previous revisions for a scheduler catching up in arrears.
CREATE TABLE public.tenant_billing_addon_terms (
  tenant_id uuid NOT NULL,
  addon_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  effective_at timestamptz NOT NULL DEFAULT now(),
  billable boolean NOT NULL,
  price_minor bigint NOT NULL CHECK (price_minor >= 0 AND (NOT billable OR price_minor < 3518437208883200)),
  currency text NOT NULL CHECK (currency IN ('SAR','USD')),
  term text NOT NULL CHECK (term IN ('MONTH','YEAR','ONE_TIME')),
  PRIMARY KEY (tenant_id,addon_id,revision),
  FOREIGN KEY (tenant_id,addon_id)
    REFERENCES public.tenant_billing_addon_overrides(tenant_id,addon_id) ON DELETE CASCADE
);
ALTER TABLE public.tenant_billing_addon_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_billing_addon_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenant_billing_addon_terms
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.tenant_billing_addon_terms FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;

-- A quote edit or reactivation cannot sell the same one-time charge twice.
ALTER TABLE public.tenant_billing_addon_overrides ADD COLUMN one_time_applied_at timestamptz;

CREATE FUNCTION app.operator_billing_addon_override(
  tenant_value uuid,addon_value uuid,price_value bigint,quota_value bigint,term_value text,
  expected_revision bigint,actor_value text,request_value text,billable_value boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb; terms public.tenant_billing_addon_terms; change jsonb;
BEGIN
  -- Serialize an enrollment with issuance, then use the existing revision and audit checks.
  PERFORM 1 FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  result:=app.operator_billing_addon_override(tenant_value,addon_value,price_value,quota_value,
    term_value,expected_revision,actor_value,request_value);
  IF billable_value IS NULL THEN RETURN result; END IF;

  INSERT INTO public.tenant_billing_addon_terms(tenant_id,addon_id,revision,billable,price_minor,currency,term)
    SELECT o.tenant_id,o.addon_id,o.revision,billable_value,COALESCE(o.price_minor,a.unit_price_minor),
           a.currency,COALESCE(o.term,a.term)
    FROM public.tenant_billing_addon_overrides o JOIN public.billing_addons a ON a.id=o.addon_id
    WHERE o.tenant_id=tenant_value AND o.addon_id=addon_value AND a.state='ACTIVE'
    RETURNING * INTO STRICT terms;
  change:=jsonb_build_object('addon_id',addon_value,'revision',terms.revision,'billable',terms.billable,
    'effective_at',terms.effective_at,'price_minor',terms.price_minor,'term',terms.term,'currency',terms.currency);
  INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES(tenant_value,'PLATFORM_OPERATOR',actor_value,'billing.addon_terms_changed','billing_addon',
      addon_value::text,change,request_value);
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_value,'billing.addon_terms_changed','billing_addon',addon_value::text,
      change||jsonb_build_object('tenant_id',tenant_value),request_value);
  RETURN result||jsonb_build_object('billable',terms.billable,'effectiveAt',terms.effective_at,'overrideRevision',terms.revision);
END $$;
-- Keep the original operator-only grants. PostgreSQL otherwise grants new
-- functions to PUBLIC, including the pre-existing paths that can create charges.
REVOKE ALL ON FUNCTION
  app.operator_billing_addon_override(uuid,uuid,bigint,bigint,text,bigint,text,text,boolean),
  app.operator_billing_addon_override(uuid,uuid,bigint,bigint,text,bigint,text,text),
  app.operator_billing_addons(uuid),
  app.operator_billing_adjustment(uuid,uuid,uuid,text,bigint,text,text,text,text,text,text),
  app.operator_billing_plan_now(uuid,uuid,bigint,integer,text,text,text,text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_billing_addon_override(uuid,uuid,bigint,bigint,text,bigint,text,text,boolean)
  TO wasalx_platform_operations_client;

-- Resolve the latest revision first so deactivation or a term change cannot
-- resurrect an older matching price. A retired or redenominated SKU is ineligible.
CREATE FUNCTION app.billing_effective_addons(as_of timestamptz)
RETURNS SETOF public.tenant_billing_addon_terms LANGUAGE sql STABLE AS $$
  SELECT t.* FROM (
    SELECT DISTINCT ON (tenant_id,addon_id) *
    FROM public.tenant_billing_addon_terms WHERE effective_at<=as_of
    ORDER BY tenant_id,addon_id,revision DESC
  ) t JOIN public.billing_addons a ON a.id=t.addon_id AND a.currency=t.currency
  WHERE t.billable AND a.state='ACTIVE'
$$;
REVOKE ALL ON FUNCTION app.billing_effective_addons(timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.operator_billing_addons(tenant_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id',a.id,'key',a.addon_key,'nameEn',a.name_en,'nameAr',a.name_ar,
    'priceMinor',COALESCE(o.price_minor,a.unit_price_minor),'quota',COALESCE(o.quota,a.quota),
    'term',COALESCE(o.term,a.term),'currency',a.currency,'overrideRevision',o.revision,
    'billingTerms',CASE WHEN t.addon_id IS NOT NULL THEN jsonb_build_object('revision',t.revision,
      'effectiveAt',t.effective_at,'priceMinor',t.price_minor,'term',t.term,'currency',t.currency,
      'oneTimeAppliedAt',o.one_time_applied_at) END) ORDER BY a.addon_key),'[]'::jsonb)
  FROM public.billing_addons a
  LEFT JOIN public.tenant_billing_addon_overrides o ON o.tenant_id=tenant_value AND o.addon_id=a.id
  LEFT JOIN app.billing_effective_addons(now()) t ON t.tenant_id=o.tenant_id AND t.addon_id=o.addon_id
  WHERE a.state='ACTIVE'
$$;

-- Shared by issuance and revenue. Keep the amount in the subscription's
-- native interval and currency. Consumers choose lifecycle filters and rounding.
CREATE FUNCTION app.billing_recurring_amounts(as_of timestamptz)
RETURNS TABLE(tenant_id uuid,plan_version_id uuid,currency text,billing_interval text,amount_minor numeric)
LANGUAGE sql STABLE AS $$
  SELECT s.tenant_id,v.id,v.currency,v.billing_interval,v.price_minor+COALESCE(sum(t.price_minor),0)
  FROM public.tenant_subscriptions s JOIN public.billing_plan_versions v ON v.id=s.plan_version_id
  LEFT JOIN app.billing_effective_addons(as_of) t
    ON t.tenant_id=s.tenant_id AND t.currency=v.currency AND t.term=v.billing_interval
  GROUP BY s.tenant_id,v.id
$$;
REVOKE ALL ON FUNCTION app.billing_recurring_amounts(timestamptz) FROM PUBLIC;

-- NULL means ineligible, including all pre-upgrade entries. Decide at insertion
-- for both proration and manual entries. ON DELETE SET NULL on a linked source
-- must never turn an accounting record into a new charge.
ALTER TABLE public.billing_adjustment_ledger ADD COLUMN renewal_remaining_minor bigint
  CHECK (renewal_remaining_minor BETWEEN 0 AND amount_minor);
CREATE FUNCTION app.initialize_renewal_adjustment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.amount_minor>=3518437208883200 THEN RAISE EXCEPTION 'invalid adjustment amount' USING ERRCODE='22003'; END IF;
  NEW.renewal_remaining_minor:=CASE WHEN NEW.invoice_id IS NULL AND NEW.meta_cost_statement_id IS NULL
    THEN NEW.amount_minor END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.initialize_renewal_adjustment() FROM PUBLIC;
CREATE TRIGGER initialize_renewal_adjustment BEFORE INSERT ON public.billing_adjustment_ledger
  FOR EACH ROW EXECUTE FUNCTION app.initialize_renewal_adjustment();
CREATE INDEX billing_adjustment_pending_idx ON public.billing_adjustment_ledger(tenant_id,currency,created_at,id)
  WHERE renewal_remaining_minor>0;

-- Zero balances have no tax invoice or number. Keep a retry marker alongside
-- the subscription, including during a free period paid entirely with credit.
ALTER TABLE public.tenant_subscriptions ADD COLUMN zero_billed_at timestamptz,
  ADD COLUMN owner_plan_version_id uuid REFERENCES public.billing_plan_versions(id),
  ADD COLUMN renewal_error text, ADD COLUMN renewal_retry_order bigint;
-- Older free selections did not record who chose them. Require a buyer if
-- a previously free self-service renewal later becomes payable.
UPDATE public.tenant_subscriptions s SET owner_plan_version_id=v.id
  FROM public.billing_plan_versions v JOIN public.billing_plans p ON p.id=v.plan_id
  WHERE COALESCE(s.next_plan_version_id,s.plan_version_id)=v.id AND v.price_minor=0 AND p.self_service
    AND s.state<>'CANCELLED' AND NOT EXISTS (SELECT FROM public.tenant_billing_profiles WHERE tenant_id=s.tenant_id);

-- Never change historical XML by re-rounding an already issued foreign invoice.
ALTER TABLE public.billing_invoices ADD COLUMN tax_sar_minor bigint, ADD COLUMN total_sar_minor bigint;
CREATE OR REPLACE FUNCTION app.billing_invoice_json(invoice public.billing_invoices) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object('id',invoice.id,'tenantId',invoice.tenant_id,'number',invoice.invoice_number,
    'state',CASE WHEN invoice.state='OPEN' AND invoice.due_at<=now() THEN 'OVERDUE' ELSE invoice.state END,
    'planNameEn',v.name_en,'planNameAr',v.name_ar,'currency',invoice.currency,
    'subtotalMinor',invoice.subtotal_minor,'taxBasisPoints',invoice.tax_basis_points,'taxMinor',invoice.tax_minor,
    'taxTreatment',invoice.tax_treatment,'taxReason',invoice.tax_reason,
    'totalMinor',invoice.total_minor,'paidMinor',invoice.paid_minor,'sarRate',invoice.sar_rate,'periodStart',invoice.period_start,'periodEnd',invoice.period_end,
    'issuedAt',invoice.issued_at,'dueAt',invoice.due_at,'seller',invoice.seller,'buyer',invoice.buyer,'revision',invoice.revision,
    'creditNote',(SELECT jsonb_build_object('id',n.id,'number',n.credit_note_number,'reason',n.reason,'issuedAt',n.issued_at)
      FROM public.billing_credit_notes n WHERE n.tenant_id=invoice.tenant_id AND n.invoice_id=invoice.id),
    'zatca',jsonb_build_object('invoice',app.billing_zatca_state(invoice.id,invoice.issued_at),
      'credit-note',(SELECT app.billing_zatca_state(n.id,n.issued_at) FROM public.billing_credit_notes n WHERE n.tenant_id=invoice.tenant_id AND n.invoice_id=invoice.id)),
    'payments',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'amountMinor',p.amount_minor,'method',p.method,
      'reference',p.reference,'receivedOn',p.received_on) ORDER BY p.created_at,p.id)
      FROM public.billing_payments p WHERE p.tenant_id=invoice.tenant_id AND p.invoice_id=invoice.id),'[]'::jsonb))
    || CASE WHEN invoice.tax_sar_minor IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('taxSarMinor',invoice.tax_sar_minor,'totalSarMinor',invoice.total_sar_minor) END
  FROM public.billing_plan_versions v WHERE v.id=invoice.plan_version_id
$$;

CREATE OR REPLACE FUNCTION app.issue_billing_invoice(tenant_value uuid,version_value uuid,start_value timestamptz,end_value timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE
  subscription public.tenant_subscriptions; settings public.billing_settings;
  currency_value text; recurring numeric; one_time numeric; debits numeric; credits numeric;
  subtotal numeric; buyer_value jsonb; treatment text:='STANDARD'; rate integer; tax numeric; result uuid;
BEGIN
  SELECT * INTO STRICT subscription FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  SELECT id INTO result FROM public.billing_invoices
    WHERE tenant_id=tenant_value AND period_start=start_value AND plan_version_id=version_value;
  IF result IS NOT NULL THEN RETURN result; END IF;
  IF subscription.zero_billed_at=start_value THEN RETURN NULL; END IF;
  IF subscription.state NOT IN ('ACTIVE','PAST_DUE') OR subscription.plan_version_id IS DISTINCT FROM version_value
    OR subscription.current_period_start IS DISTINCT FROM start_value OR subscription.current_period_end IS DISTINCT FROM end_value THEN
    RAISE EXCEPTION 'billing period does not match subscription' USING ERRCODE='22023';
  END IF;

  SELECT currency,amount_minor INTO STRICT currency_value,recurring
    FROM app.billing_recurring_amounts(start_value) WHERE tenant_id=tenant_value AND plan_version_id=version_value;
  WITH charged AS (
    UPDATE public.tenant_billing_addon_overrides o SET one_time_applied_at=start_value
    FROM app.billing_effective_addons(start_value) t
    WHERE o.tenant_id=tenant_value AND t.tenant_id=o.tenant_id AND t.addon_id=o.addon_id
      AND t.currency=currency_value AND t.term='ONE_TIME' AND o.one_time_applied_at IS NULL
    RETURNING t.price_minor
  ) SELECT COALESCE(sum(price_minor),0) INTO one_time FROM charged;

  -- Consume debits and allocate credits oldest first. Only spend as much
  -- credit as the pre-tax charges cover. The remainder stays in its currency.
  WITH eligible AS (
    SELECT id,kind,created_at,renewal_remaining_minor AS balance
    FROM public.billing_adjustment_ledger
    WHERE tenant_id=tenant_value AND currency=currency_value AND
      (created_at<=start_value OR (subscription.renewal_error='DOCUMENT_RANGE' AND kind='CREDIT' AND created_at<=now()))
      AND invoice_id IS NULL AND meta_cost_statement_id IS NULL AND renewal_remaining_minor>0
    ORDER BY created_at,id FOR UPDATE
  ), allocations AS (
    SELECT id,kind,balance,
      CASE WHEN kind='DEBIT' THEN balance
      ELSE LEAST(balance,GREATEST(0,recurring+one_time+
        COALESCE(sum(balance) FILTER (WHERE kind='DEBIT') OVER (),0)-
        COALESCE(sum(balance) FILTER (WHERE kind='CREDIT') OVER (ORDER BY created_at,id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)))
      END AS applied
    FROM eligible
  ), consumed AS (
    UPDATE public.billing_adjustment_ledger l SET renewal_remaining_minor=a.balance-a.applied
    FROM allocations a WHERE l.tenant_id=tenant_value AND l.id=a.id AND a.applied>0
    RETURNING a.kind,a.applied
  ) SELECT COALESCE(sum(applied) FILTER (WHERE kind='DEBIT'),0),
           COALESCE(sum(applied) FILTER (WHERE kind='CREDIT'),0) INTO debits,credits FROM consumed;
  subtotal:=recurring+one_time+debits-credits;
  IF subtotal=0 THEN
    UPDATE public.tenant_subscriptions SET zero_billed_at=start_value WHERE tenant_id=tenant_value;
  ELSE
    settings:=app.take_billing_number();
    SELECT jsonb_build_object('name',legal_name,'taxNumber',tax_number,'registrationNumber',registration_number,'address',address,'email',billing_email)
      INTO buyer_value FROM public.tenant_billing_profiles WHERE tenant_id=tenant_value;
    IF buyer_value IS NULL THEN
      SELECT jsonb_build_object('name',name,'taxNumber','','registrationNumber','','email','',
        'address','{"street":"","buildingNumber":"","district":"","city":"","postalCode":"","country":""}'::jsonb)
        INTO buyer_value FROM public.tenants WHERE id=tenant_value;
    END IF;
    rate:=settings.tax_basis_points;
    IF rate>0 AND buyer_value#>>'{address,country}' NOT IN ('',settings.seller_address->>'country')
       AND buyer_value->>'taxNumber' !~ '^3[0-9]{13}3$' THEN
      treatment:=settings.abroad_tax_treatment;
      IF treatment<>'STANDARD' THEN rate:=0; END IF;
    END IF;
    tax:=round(subtotal*rate*0.0001);
    -- Beyond 2^45 major units JS currency formatting can lose a cent.
    IF subtotal<0 OR subtotal+tax>=3518437208883200
       OR (currency_value='USD' AND round((subtotal+tax)*settings.sar_per_usd)>=3518437208883200) THEN
      RAISE EXCEPTION 'invoice amount outside exact document range' USING ERRCODE='22003',CONSTRAINT='billing_document_range';
    END IF;
    INSERT INTO public.billing_invoices (tenant_id,invoice_number,plan_version_id,currency,subtotal_minor,tax_basis_points,
      tax_minor,total_minor,tax_treatment,tax_reason,sar_rate,period_start,period_end,due_at,seller,buyer,
      tax_sar_minor,total_sar_minor)
    VALUES (tenant_value,settings.invoice_prefix||lpad((settings.next_invoice_number-1)::text,6,'0'),
      version_value,currency_value,subtotal,rate,tax,subtotal+tax,treatment,
      CASE treatment WHEN 'ZERO_RATED' THEN '{"en":"Export of services","ar":"صادرات المملكة من الخدمات"}'::jsonb
        WHEN 'OUT_OF_SCOPE' THEN jsonb_build_object('en',settings.out_of_scope_reason_en,'ar',settings.out_of_scope_reason_ar) END,
      CASE currency_value WHEN 'SAR' THEN 1 ELSE settings.sar_per_usd END,start_value,end_value,
      now()+make_interval(days=>settings.payment_due_days),jsonb_build_object('name',settings.seller_name,
      'taxNumber',settings.seller_tax_number,'registrationNumber',settings.seller_registration_number,
      'address',settings.seller_address),buyer_value,
      CASE WHEN currency_value='USD' THEN round(tax*settings.sar_per_usd) END,
      CASE WHEN currency_value='USD' THEN round((subtotal+tax)*settings.sar_per_usd) END)
      RETURNING id INTO result;
    PERFORM app.raise_billing_notification(tenant_value,'billing.invoice_issued',result::text,jsonb_build_object('invoiceId',result));
  END IF;
  IF recurring<>(SELECT price_minor FROM public.billing_plan_versions WHERE id=version_value)
      OR one_time+debits+credits>0 THEN
    INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES(tenant_value,'SYSTEM','billing','billing.renewal_priced','tenant_subscription',tenant_value::text,
      jsonb_build_object('period_start',start_value,'invoice_id',result,'currency',currency_value,'recurring_minor',recurring,
        'one_time_minor',one_time,'debit_minor',debits,'credit_minor',credits),'billing-period');
  END IF;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.choose_billing_plan(version_value uuid,expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE tenant_value uuid:=app.current_tenant_id();s public.tenant_subscriptions;trial integer; effective timestamptz;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value AND state='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'workspace unavailable' USING ERRCODE='P0002'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-subscription:'||tenant_value,0));
  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  IF COALESCE(s.revision,0)<>expected_revision THEN RAISE EXCEPTION 'subscription changed' USING ERRCODE='40001'; END IF;
  -- An existing subscriber can still withdraw a change after a plan retires.
  IF s.state<>'CANCELLED' AND s.plan_version_id=version_value THEN trial:=0;
  ELSE
    SELECT v.trial_days INTO trial FROM public.billing_plan_versions v JOIN public.billing_plans p ON p.id=v.plan_id
     WHERE v.id=version_value AND p.state='ACTIVE' AND p.self_service
       AND v.version=(SELECT max(version) FROM public.billing_plan_versions WHERE plan_id=p.id);
  END IF;
  IF trial IS NULL THEN RAISE EXCEPTION 'plan is not available' USING ERRCODE='P0002'; END IF;
  effective:=CASE WHEN s.tenant_id IS NULL THEN now()+make_interval(days=>trial)
    WHEN s.state='CANCELLED' THEN now() ELSE s.current_period_end END;
  -- Require a buyer for paid plans and known charges even when invoicing is deferred.
  IF NOT EXISTS (SELECT 1 FROM public.tenant_billing_profiles WHERE tenant_id=tenant_value) AND EXISTS (
    SELECT 1 FROM public.billing_plan_versions v WHERE id=version_value AND (v.price_minor>0
      OR EXISTS (SELECT FROM app.billing_effective_addons(effective) t JOIN public.tenant_billing_addon_overrides o USING(tenant_id,addon_id)
        WHERE t.tenant_id=tenant_value AND t.currency=v.currency AND t.price_minor>0
          AND (t.term=v.billing_interval OR (t.term='ONE_TIME' AND o.one_time_applied_at IS NULL)))
      OR EXISTS (SELECT FROM public.billing_adjustment_ledger WHERE tenant_id=tenant_value AND currency=v.currency
        AND kind='DEBIT' AND renewal_remaining_minor>0 AND created_at<=effective))) THEN
    RAISE EXCEPTION 'billing details are missing' USING ERRCODE='WX428';
  END IF;
  IF s.tenant_id IS NULL OR s.state='CANCELLED' THEN
    -- One trial per organization.
    PERFORM app.start_subscription(tenant_value,version_value,CASE WHEN s.tenant_id IS NULL THEN trial ELSE 0 END);
    -- Check the actual buyer snapshot too, including an extra agreed during signup.
    IF EXISTS (SELECT FROM public.billing_invoices WHERE tenant_id=tenant_value
      AND plan_version_id=version_value AND period_start=now() AND buyer->>'email'='') THEN
      RAISE EXCEPTION 'billing details are missing' USING ERRCODE='WX428';
    END IF;
  ELSE
    UPDATE public.tenant_subscriptions SET next_plan_version_id=NULLIF(version_value,plan_version_id),cancel_at_period_end=false,
      revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
  END IF;
  UPDATE public.tenant_subscriptions SET owner_plan_version_id=version_value WHERE tenant_id=tenant_value;
  RETURN app.billing_tenant_json(tenant_value);
END $$;
