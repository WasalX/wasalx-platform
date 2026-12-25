-- Plans, subscriptions, limits, invoices and recorded payments.
-- The plan catalog is platform data. Everything an organization owns is
-- tenant-bound under forced row-level security, and every write goes through a
-- function here, so no runtime role can change money or limits directly.

-- The one list of what a plan can limit. Only counted things can be blocked;
-- messages and media are reported against the limit but never stopped.
CREATE TABLE public.billing_limit_definitions (
  limit_key text PRIMARY KEY CHECK (limit_key ~ '^[A-Z][A-Z_]{1,59}$'),
  position integer NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('COUNT','PERIOD')),
  meter_key text,
  CHECK ((kind='PERIOD')=(meter_key IS NOT NULL))
);
INSERT INTO public.billing_limit_definitions (limit_key,position,kind,meter_key) VALUES
  ('NUMBERS',1,'COUNT',NULL),
  ('TEAM_MEMBERS',2,'COUNT',NULL),
  ('ACTIVE_GROUPS',3,'COUNT',NULL),
  ('OUTBOUND_MESSAGES',4,'PERIOD','OUTBOUND_MESSAGES'),
  ('INBOUND_MESSAGES',5,'PERIOD','INBOUND_MESSAGES'),
  ('MEDIA_BYTES',6,'PERIOD','MEDIA_BYTES');

CREATE TABLE public.billing_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  seller_name text NOT NULL DEFAULT '' CHECK (length(seller_name)<=200 AND seller_name !~ '[[:cntrl:]]'),
  seller_tax_number text NOT NULL DEFAULT '' CHECK (length(seller_tax_number)<=50 AND seller_tax_number !~ '[[:cntrl:]]'),
  seller_registration_number text NOT NULL DEFAULT '' CHECK (seller_registration_number ~ '^[A-Za-z0-9]{0,30}$'),
  seller_address jsonb NOT NULL DEFAULT '{"street":"","buildingNumber":"","district":"","city":"","postalCode":"","country":""}'::jsonb
    CHECK (jsonb_typeof(seller_address)='object' AND length(seller_address::text)<=2000),
  payment_instructions_en text NOT NULL DEFAULT '' CHECK (length(payment_instructions_en)<=2000),
  payment_instructions_ar text NOT NULL DEFAULT '' CHECK (length(payment_instructions_ar)<=2000),
  tax_basis_points integer NOT NULL DEFAULT 0 CHECK (tax_basis_points BETWEEN 0 AND 10000),
  -- What a customer outside the seller's country pays. The same rate is the safe
  -- choice; the others need an accountant's confirmation.
  abroad_tax_treatment text NOT NULL DEFAULT 'STANDARD' CHECK (abroad_tax_treatment IN ('STANDARD','ZERO_RATED','OUT_OF_SCOPE')),
  -- Printed on invoices that are outside the scope of tax, which must say why.
  out_of_scope_reason_en text NOT NULL DEFAULT 'Service supplied to a customer outside Saudi Arabia'
    CHECK (length(out_of_scope_reason_en) BETWEEN 1 AND 200 AND out_of_scope_reason_en !~ '[[:cntrl:]]'),
  out_of_scope_reason_ar text NOT NULL DEFAULT 'خدمة مقدمة إلى عميل خارج المملكة العربية السعودية'
    CHECK (length(out_of_scope_reason_ar) BETWEEN 1 AND 200 AND out_of_scope_reason_ar !~ '[[:cntrl:]]'),
  -- Saudi tax invoices state their VAT in riyals whatever currency they are in.
  sar_per_usd numeric(8,4) NOT NULL DEFAULT 3.75 CHECK (sar_per_usd>0),
  payment_due_days integer NOT NULL DEFAULT 14 CHECK (payment_due_days BETWEEN 0 AND 180),
  invoice_prefix text NOT NULL DEFAULT 'INV-' CHECK (invoice_prefix ~ '^[A-Z0-9-]{1,12}$'),
  -- MANUAL means payments are recorded by an operator. A payment service adds
  -- its key here once its adapter exists; invoices and payments do not change.
  payment_provider text NOT NULL DEFAULT 'MANUAL' CHECK (payment_provider ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  -- Whole years after the year of the last entry. ZATCA asks for six for VAT records,
  -- the Saudi Law of Commercial Books for ten.
  record_retention_years integer NOT NULL DEFAULT 10 CHECK (record_retention_years BETWEEN 6 AND 30),
  next_invoice_number bigint NOT NULL DEFAULT 1 CHECK (next_invoice_number>0),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.billing_settings DEFAULT VALUES;

CREATE TABLE public.billing_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_key text NOT NULL UNIQUE CHECK (plan_key ~ '^[a-z][a-z0-9-]{1,39}$'),
  position integer NOT NULL DEFAULT 100 CHECK (position BETWEEN 0 AND 10000),
  state text NOT NULL CHECK (state IN ('ACTIVE','RETIRED')),
  -- Whether organizations may choose the plan themselves.
  self_service boolean NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Immutable: a price or limit change adds a version, and organizations stay on
-- the version they agreed to until they are moved.
CREATE TABLE public.billing_plan_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES public.billing_plans(id),
  version integer NOT NULL CHECK (version>0),
  name_en text NOT NULL CHECK (length(name_en) BETWEEN 1 AND 80 AND name_en !~ '[[:cntrl:]]'),
  name_ar text NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 80 AND name_ar !~ '[[:cntrl:]]'),
  description_en text NOT NULL DEFAULT '' CHECK (length(description_en)<=300),
  description_ar text NOT NULL DEFAULT '' CHECK (length(description_ar)<=300),
  currency text NOT NULL CHECK (currency IN ('SAR','USD')),
  price_minor bigint NOT NULL CHECK (price_minor BETWEEN 0 AND 100000000000),
  billing_interval text NOT NULL CHECK (billing_interval IN ('MONTH','YEAR')),
  trial_days integer NOT NULL DEFAULT 0 CHECK (trial_days BETWEEN 0 AND 365),
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id,version)
);
-- A limit that is not listed is unlimited.
CREATE TABLE public.billing_plan_limits (
  plan_version_id uuid NOT NULL REFERENCES public.billing_plan_versions(id),
  limit_key text NOT NULL REFERENCES public.billing_limit_definitions(limit_key),
  limit_value bigint NOT NULL CHECK (limit_value BETWEEN 0 AND 1000000000000000),
  enforcement text NOT NULL CHECK (enforcement IN ('NOTIFY','BLOCK')),
  PRIMARY KEY (plan_version_id,limit_key)
);

-- Product features a plan gives or withholds. A feature that is not listed follows
-- the platform settings. The keys are defined in packages/core/src/product-features.ts.
CREATE TABLE public.billing_plan_features (
  plan_version_id uuid NOT NULL REFERENCES public.billing_plan_versions(id),
  feature_key text NOT NULL CHECK (length(feature_key)<=128 AND feature_key ~ '^[a-z][a-z0-9]*([._-][a-z0-9]+)*$'),
  included boolean NOT NULL,
  PRIMARY KEY (plan_version_id,feature_key)
);

CREATE TABLE public.tenant_subscriptions (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  plan_version_id uuid NOT NULL REFERENCES public.billing_plan_versions(id),
  next_plan_version_id uuid REFERENCES public.billing_plan_versions(id),
  state text NOT NULL CHECK (state IN ('TRIALING','ACTIVE','PAST_DUE','CANCELLED')),
  -- Periods are counted from the anchor, so the 31st does not drift to the 28th.
  anchor_at timestamptz NOT NULL,
  period_index integer NOT NULL DEFAULT 0 CHECK (period_index>=0),
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (current_period_end>current_period_start)
);
CREATE INDEX tenant_subscriptions_due_idx ON public.tenant_subscriptions (current_period_end)
  WHERE state<>'CANCELLED';

CREATE TABLE public.tenant_billing_profiles (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  legal_name text NOT NULL CHECK (length(legal_name) BETWEEN 1 AND 200 AND legal_name !~ '[[:cntrl:]]'),
  tax_number text NOT NULL DEFAULT '' CHECK (length(tax_number)<=50 AND tax_number !~ '[[:cntrl:]]'),
  registration_number text NOT NULL DEFAULT '' CHECK (registration_number ~ '^[A-Za-z0-9]{0,30}$'),
  address jsonb NOT NULL CHECK (jsonb_typeof(address)='object' AND length(address::text)<=2000),
  billing_email text NOT NULL CHECK (length(billing_email) BETWEEN 3 AND 320 AND billing_email ~ '^[^[:space:][:cntrl:]@]+@[^[:space:][:cntrl:]@]+$'),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Invoices, credit notes and payments are tax records. They outlive a closed
-- workspace, so nothing cascades into them: app.clear_closed_billing() is the only
-- thing that deletes them, once their retention time is over.
CREATE TABLE public.billing_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  invoice_number text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','PAID','VOID')),
  plan_version_id uuid NOT NULL REFERENCES public.billing_plan_versions(id),
  currency text NOT NULL CHECK (currency IN ('SAR','USD')),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor>0),
  tax_basis_points integer NOT NULL CHECK (tax_basis_points BETWEEN 0 AND 10000),
  tax_minor bigint NOT NULL CHECK (tax_minor>=0),
  tax_treatment text NOT NULL CHECK (tax_treatment IN ('STANDARD','ZERO_RATED','OUT_OF_SCOPE')),
  -- Why no tax is charged, in both languages, as printed.
  tax_reason jsonb CHECK (jsonb_typeof(tax_reason)='object'),
  CHECK ((tax_treatment='STANDARD')=(tax_reason IS NULL)),
  CHECK (tax_treatment='STANDARD' OR tax_basis_points=0),
  total_minor bigint NOT NULL CHECK (total_minor=subtotal_minor+tax_minor),
  paid_minor bigint NOT NULL DEFAULT 0 CHECK (paid_minor BETWEEN 0 AND total_minor),
  sar_rate numeric(8,4) NOT NULL CHECK (sar_rate>0),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  -- Copies taken at issue, so later edits never rewrite an issued invoice.
  seller jsonb NOT NULL CHECK (jsonb_typeof(seller)='object'),
  buyer jsonb NOT NULL CHECK (jsonb_typeof(buyer)='object'),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state='PAID')=(paid_minor=total_minor)),
  CHECK (state<>'VOID' OR paid_minor=0),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,period_start,plan_version_id)
);
CREATE INDEX billing_invoices_tenant_page_idx ON public.billing_invoices (tenant_id,issued_at DESC,id DESC);
CREATE INDEX billing_invoices_page_idx ON public.billing_invoices (issued_at DESC,id DESC);
CREATE INDEX billing_invoices_open_idx ON public.billing_invoices (tenant_id,due_at) WHERE state='OPEN';

-- An issued tax invoice may not be deleted or changed. Voiding one issues a credit
-- note for the full amount, numbered in the same sequence as the invoices.
CREATE TABLE public.billing_credit_notes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  invoice_id uuid PRIMARY KEY,
  credit_note_number text NOT NULL UNIQUE,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200 AND reason !~ '[[:cntrl:]]'),
  issued_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,invoice_id) REFERENCES public.billing_invoices(tenant_id,id)
);
CREATE INDEX billing_credit_notes_tenant_idx ON public.billing_credit_notes (tenant_id,invoice_id);

CREATE TABLE public.billing_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor>0),
  method text NOT NULL CHECK (method IN ('BANK_TRANSFER','CASH','CARD','OTHER')),
  provider text NOT NULL DEFAULT 'MANUAL' CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  -- The payment service's own ID, so the same payment is never counted twice.
  provider_payment_id text CHECK (length(provider_payment_id) BETWEEN 1 AND 255),
  CHECK ((provider='MANUAL')=(provider_payment_id IS NULL)),
  UNIQUE (provider,provider_payment_id),
  reference text NOT NULL DEFAULT '' CHECK (length(reference)<=120 AND reference !~ '[[:cntrl:]]'),
  received_on date NOT NULL,
  recorded_by text NOT NULL CHECK (length(recorded_by) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,invoice_id) REFERENCES public.billing_invoices(tenant_id,id)
);
CREATE INDEX billing_payments_invoice_idx ON public.billing_payments (tenant_id,invoice_id);

CREATE TABLE public.billing_operator_requests (
  idempotency_key text PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 1 AND 255 AND idempotency_key !~ '[[:cntrl:]]'),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  operator_subject text NOT NULL,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  response jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['tenant_subscriptions','tenant_billing_profiles','billing_invoices','billing_payments','billing_credit_notes'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',table_name);
  END LOOP;
END $$;

CREATE FUNCTION app.reject_billing_plan_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plan versions are immutable' USING ERRCODE='42501';
END $$;
CREATE TRIGGER billing_plan_versions_immutable BEFORE UPDATE OR DELETE ON public.billing_plan_versions
  FOR EACH ROW EXECUTE FUNCTION app.reject_billing_plan_mutation();
CREATE TRIGGER billing_plan_limits_immutable BEFORE UPDATE OR DELETE ON public.billing_plan_limits
  FOR EACH ROW EXECUTE FUNCTION app.reject_billing_plan_mutation();

CREATE TRIGGER billing_plan_features_immutable BEFORE UPDATE OR DELETE ON public.billing_plan_features
  FOR EACH ROW EXECUTE FUNCTION app.reject_billing_plan_mutation();

-- Adds the plan to the one check for product features. Off for everyone still wins,
-- then the workspace's own setting, then its plan, then the platform setting.
CREATE OR REPLACE FUNCTION app.feature_enabled(feature_value text,default_value boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT CASE
    WHEN rollout.mode='NOBODY' THEN false
    ELSE COALESCE(override.enabled,plan.included,
      CASE rollout.mode WHEN 'EVERYONE' THEN true WHEN 'SELECTED' THEN false END,
      default_value,false)
  END
  FROM (SELECT 1) present
  LEFT JOIN public.platform_feature_rollouts rollout ON rollout.feature_key=feature_value
  LEFT JOIN public.tenant_feature_overrides override
    ON override.tenant_id=app.current_tenant_id() AND override.feature_key=feature_value
  LEFT JOIN public.tenant_subscriptions subscription ON subscription.tenant_id=app.current_tenant_id()
  LEFT JOIN public.billing_plan_features plan
    ON plan.plan_version_id=subscription.plan_version_id AND plan.feature_key=feature_value
$$;

CREATE FUNCTION app.billing_period_length(interval_value text) RETURNS interval
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE interval_value WHEN 'YEAR' THEN interval '1 year' ELSE interval '1 month' END $$;

-- What an organization uses now, for one limit. Pending invitations hold a seat.
CREATE FUNCTION app.billing_usage(tenant_value uuid,key_value text,from_value timestamptz) RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE meter_value text;
BEGIN
  CASE key_value
    WHEN 'NUMBERS' THEN RETURN (SELECT count(*) FROM public.connections WHERE tenant_id=tenant_value AND state<>'REVOKED');
    WHEN 'ACTIVE_GROUPS' THEN RETURN (SELECT count(*) FROM public.group_bindings WHERE tenant_id=tenant_value AND state='ACTIVE');
    WHEN 'TEAM_MEMBERS' THEN RETURN (SELECT count(*) FROM public.tenant_memberships WHERE tenant_id=tenant_value AND state='ACTIVE')
      +(SELECT count(*) FROM public.tenant_invitations WHERE tenant_id=tenant_value AND state='PENDING' AND expires_at>now());
    ELSE
      SELECT meter_key INTO meter_value FROM public.billing_limit_definitions WHERE limit_key=key_value;
      IF meter_value IS NULL THEN RAISE EXCEPTION 'unknown limit' USING ERRCODE='22023'; END IF;
      RETURN (SELECT COALESCE(sum(quantity),0) FROM public.usage_meter_events
        WHERE tenant_id=tenant_value AND meter_key=meter_value AND period_start>=from_value);
  END CASE;
END $$;

-- Refuses one more of a counted thing once a blocking limit is reached. The
-- lock stops two requests from both taking the last place.
CREATE FUNCTION app.enforce_billing_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE limit_value bigint;
BEGIN
  SELECT l.limit_value INTO limit_value FROM public.tenant_subscriptions s
    JOIN public.billing_plan_limits l ON l.plan_version_id=s.plan_version_id
   WHERE s.tenant_id=NEW.tenant_id AND l.limit_key=TG_ARGV[0] AND l.enforcement='BLOCK';
  IF limit_value IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-limit:'||NEW.tenant_id||':'||TG_ARGV[0],0));
  IF app.billing_usage(NEW.tenant_id,TG_ARGV[0],now())>=limit_value THEN
    RAISE EXCEPTION 'plan limit reached' USING ERRCODE='WX402',DETAIL=TG_ARGV[0];
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER billing_limit_numbers_insert BEFORE INSERT ON public.connections
  FOR EACH ROW WHEN (NEW.state<>'REVOKED') EXECUTE FUNCTION app.enforce_billing_limit('NUMBERS');
CREATE TRIGGER billing_limit_numbers_update BEFORE UPDATE OF state ON public.connections
  FOR EACH ROW WHEN (OLD.state='REVOKED' AND NEW.state<>'REVOKED') EXECUTE FUNCTION app.enforce_billing_limit('NUMBERS');
CREATE TRIGGER billing_limit_groups_insert BEFORE INSERT ON public.group_bindings
  FOR EACH ROW WHEN (NEW.state='ACTIVE') EXECUTE FUNCTION app.enforce_billing_limit('ACTIVE_GROUPS');
CREATE TRIGGER billing_limit_groups_update BEFORE UPDATE OF state ON public.group_bindings
  FOR EACH ROW WHEN (OLD.state<>'ACTIVE' AND NEW.state='ACTIVE') EXECUTE FUNCTION app.enforce_billing_limit('ACTIVE_GROUPS');
CREATE TRIGGER billing_limit_team_invite BEFORE INSERT ON public.tenant_invitations
  FOR EACH ROW WHEN (NEW.state='PENDING') EXECUTE FUNCTION app.enforce_billing_limit('TEAM_MEMBERS');
CREATE TRIGGER billing_limit_team_restore BEFORE UPDATE OF state ON public.tenant_memberships
  FOR EACH ROW WHEN (OLD.state<>'ACTIVE' AND NEW.state='ACTIVE') EXECUTE FUNCTION app.enforce_billing_limit('TEAM_MEMBERS');

CREATE FUNCTION app.billing_version_json(version_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT jsonb_build_object('id',v.id,'planId',v.plan_id,'version',v.version,
    'nameEn',v.name_en,'nameAr',v.name_ar,'descriptionEn',v.description_en,'descriptionAr',v.description_ar,
    'currency',v.currency,'priceMinor',v.price_minor,'interval',v.billing_interval,'trialDays',v.trial_days,
    'limits',COALESCE((SELECT jsonb_agg(jsonb_build_object('key',l.limit_key,'value',l.limit_value,'enforcement',l.enforcement) ORDER BY d.position)
      FROM public.billing_plan_limits l JOIN public.billing_limit_definitions d USING (limit_key) WHERE l.plan_version_id=v.id),'[]'::jsonb),
    'features',COALESCE((SELECT jsonb_agg(jsonb_build_object('key',f.feature_key,'included',f.included) ORDER BY f.feature_key)
      FROM public.billing_plan_features f WHERE f.plan_version_id=v.id),'[]'::jsonb))
  FROM public.billing_plan_versions v WHERE v.id=version_value
$$;

CREATE FUNCTION app.billing_invoice_json(invoice public.billing_invoices) RETURNS jsonb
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
    'payments',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'amountMinor',p.amount_minor,'method',p.method,
      'reference',p.reference,'receivedOn',p.received_on) ORDER BY p.created_at,p.id)
      FROM public.billing_payments p WHERE p.tenant_id=invoice.tenant_id AND p.invoice_id=invoice.id),'[]'::jsonb))
  FROM public.billing_plan_versions v WHERE v.id=invoice.plan_version_id
$$;

CREATE FUNCTION app.billing_tenant_json(tenant_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object(
    'subscription',(SELECT jsonb_build_object('state',s.state,'plan',app.billing_version_json(s.plan_version_id),
        'nextPlan',app.billing_version_json(s.next_plan_version_id),'periodStart',s.current_period_start,'periodEnd',s.current_period_end,
        'cancelAtPeriodEnd',s.cancel_at_period_end,'revision',s.revision)
      FROM public.tenant_subscriptions s WHERE s.tenant_id=tenant_value),
    'usage',(SELECT jsonb_agg(jsonb_build_object('key',d.limit_key,'kind',d.kind,
        'used',app.billing_usage(tenant_value,d.limit_key,COALESCE(s.current_period_start,date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
        'limit',l.limit_value,'enforcement',l.enforcement) ORDER BY d.position)
      FROM public.billing_limit_definitions d
      LEFT JOIN public.tenant_subscriptions s ON s.tenant_id=tenant_value
      LEFT JOIN public.billing_plan_limits l ON l.plan_version_id=s.plan_version_id AND l.limit_key=d.limit_key),
    'profile',(SELECT jsonb_build_object('legalName',p.legal_name,'taxNumber',p.tax_number,'registrationNumber',p.registration_number,'address',p.address,
        'billingEmail',p.billing_email,'revision',p.revision) FROM public.tenant_billing_profiles p WHERE p.tenant_id=tenant_value),
    'balances',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'dueMinor',due) ORDER BY currency)
      FROM (SELECT currency,sum(total_minor-paid_minor) AS due FROM public.billing_invoices
        WHERE tenant_id=tenant_value AND state='OPEN' GROUP BY currency) open_balance),'[]'::jsonb))
$$;

-- The settings row lock keeps invoices and credit notes in one gapless sequence.
CREATE FUNCTION app.take_billing_number() RETURNS public.billing_settings
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  UPDATE public.billing_settings SET next_invoice_number=next_invoice_number+1 WHERE singleton RETURNING *
$$;

-- One invoice per organization, plan version and period; a free plan has none.
CREATE FUNCTION app.issue_billing_invoice(tenant_value uuid,version_value uuid,start_value timestamptz,end_value timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE plan public.billing_plan_versions;settings public.billing_settings;buyer_value jsonb;treatment text:='STANDARD';rate integer;tax bigint;result uuid;
BEGIN
  SELECT * INTO STRICT plan FROM public.billing_plan_versions WHERE id=version_value;
  IF plan.price_minor=0 THEN RETURN NULL; END IF;
  SELECT id INTO result FROM public.billing_invoices
   WHERE tenant_id=tenant_value AND period_start=start_value AND plan_version_id=version_value;
  IF result IS NOT NULL THEN RETURN result; END IF;
  settings:=app.take_billing_number();
  SELECT jsonb_build_object('name',legal_name,'taxNumber',tax_number,'registrationNumber',registration_number,'address',address,'email',billing_email)
    INTO buyer_value FROM public.tenant_billing_profiles WHERE tenant_id=tenant_value;
  IF buyer_value IS NULL THEN
    SELECT jsonb_build_object('name',name,'taxNumber','','registrationNumber','','email','','address',
      '{"street":"","buildingNumber":"","district":"","city":"","postalCode":"","country":""}'::jsonb) INTO buyer_value FROM public.tenants WHERE id=tenant_value;
  END IF;
  rate:=settings.tax_basis_points;
  -- An unknown country, or a Saudi VAT number, is taxed like a customer at home.
  IF rate>0 AND buyer_value#>>'{address,country}' NOT IN ('',settings.seller_address->>'country')
     AND buyer_value->>'taxNumber' !~ '^3[0-9]{13}3$' THEN
    treatment:=settings.abroad_tax_treatment;
    IF treatment<>'STANDARD' THEN rate:=0; END IF;
  END IF;
  tax:=round(plan.price_minor::numeric*rate/10000);
  INSERT INTO public.billing_invoices (tenant_id,invoice_number,plan_version_id,currency,subtotal_minor,tax_basis_points,tax_minor,total_minor,
    tax_treatment,tax_reason,sar_rate,period_start,period_end,due_at,seller,buyer)
  VALUES (tenant_value,settings.invoice_prefix||lpad((settings.next_invoice_number-1)::text,6,'0'),version_value,plan.currency,plan.price_minor,
    rate,tax,plan.price_minor+tax,
    -- The zero rate's reason is ZATCA's own wording for code VATEX-SA-33.
    treatment,CASE treatment WHEN 'ZERO_RATED' THEN '{"en":"Export of services","ar":"صادرات المملكة من الخدمات"}'::jsonb
      WHEN 'OUT_OF_SCOPE' THEN jsonb_build_object('en',settings.out_of_scope_reason_en,'ar',settings.out_of_scope_reason_ar) END,
    CASE plan.currency WHEN 'SAR' THEN 1 ELSE settings.sar_per_usd END,start_value,end_value,now()+make_interval(days=>settings.payment_due_days),
    jsonb_build_object('name',settings.seller_name,'taxNumber',settings.seller_tax_number,
      'registrationNumber',settings.seller_registration_number,'address',settings.seller_address),
    buyer_value)
  RETURNING id INTO result;
  RETURN result;
END $$;

CREATE FUNCTION app.start_subscription(tenant_value uuid,version_value uuid,trial_days_value integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE start_value timestamptz:=now();end_value timestamptz;
BEGIN
  end_value:=start_value+CASE WHEN trial_days_value>0 THEN make_interval(days=>trial_days_value)
    ELSE app.billing_period_length((SELECT billing_interval FROM public.billing_plan_versions WHERE id=version_value)) END;
  INSERT INTO public.tenant_subscriptions AS s (tenant_id,plan_version_id,state,anchor_at,current_period_start,current_period_end)
  VALUES (tenant_value,version_value,CASE WHEN trial_days_value>0 THEN 'TRIALING' ELSE 'ACTIVE' END,start_value,start_value,end_value)
  ON CONFLICT (tenant_id) DO UPDATE SET plan_version_id=EXCLUDED.plan_version_id,next_plan_version_id=NULL,state=EXCLUDED.state,
    anchor_at=EXCLUDED.anchor_at,period_index=0,current_period_start=EXCLUDED.current_period_start,
    current_period_end=EXCLUDED.current_period_end,cancel_at_period_end=false,revision=s.revision+1,updated_at=now();
  IF trial_days_value=0 THEN PERFORM app.issue_billing_invoice(tenant_value,version_value,start_value,end_value); END IF;
  PERFORM app.refresh_subscription_standing(tenant_value);
END $$;

-- Overdue invoices mark the subscription; nothing is suspended automatically.
CREATE FUNCTION app.refresh_subscription_standing(tenant_value uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  UPDATE public.tenant_subscriptions s SET state=standing.state,revision=s.revision+1,updated_at=now()
    FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id=tenant_value AND i.state='OPEN' AND i.due_at<=now())
      THEN 'PAST_DUE' ELSE 'ACTIVE' END AS state) standing
   WHERE s.tenant_id=tenant_value AND s.state IN ('ACTIVE','PAST_DUE') AND s.state<>standing.state
$$;

-- The one way a payment reaches an invoice, recorded by hand or by a payment service.
CREATE FUNCTION app.settle_billing_payment(tenant_value uuid,invoice_value uuid,amount_value bigint,method_value text,reference_value text,
  received_value date,recorded_value text,provider_value text,provider_payment_value text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE invoice public.billing_invoices;
BEGIN
  SELECT * INTO invoice FROM public.billing_invoices WHERE tenant_id=tenant_value AND id=invoice_value FOR UPDATE;
  IF invoice.id IS NULL THEN RAISE EXCEPTION 'invoice not found' USING ERRCODE='P0002'; END IF;
  IF invoice.state<>'OPEN' THEN RAISE EXCEPTION 'invoice is closed' USING ERRCODE='40001'; END IF;
  IF amount_value>invoice.total_minor-invoice.paid_minor OR received_value>(now() AT TIME ZONE 'UTC')::date+1 THEN
    RAISE EXCEPTION 'invalid payment' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.billing_payments (tenant_id,invoice_id,amount_minor,method,reference,received_on,recorded_by,provider,provider_payment_id)
  VALUES (tenant_value,invoice_value,amount_value,method_value,reference_value,received_value,recorded_value,provider_value,provider_payment_value);
  UPDATE public.billing_invoices SET paid_minor=paid_minor+amount_value,
    state=CASE WHEN paid_minor+amount_value=total_minor THEN 'PAID' ELSE 'OPEN' END,revision=revision+1,updated_at=now() WHERE id=invoice_value;
  PERFORM app.refresh_subscription_standing(tenant_value);
END $$;

-- A closed workspace (tenant state DELETING) keeps only its issued documents and their
-- payments. The contact email is not part of a document, so it goes at once with the
-- billing details; the documents go after the retention time, unless a legal hold is active.
CREATE FUNCTION app.clear_closed_billing(batch_size integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE closed uuid;expired uuid[];changed integer:=0;
  cutoff timestamptz:=(date_trunc('year',now() AT TIME ZONE 'UTC')
    -make_interval(years=>(SELECT record_retention_years FROM public.billing_settings WHERE singleton))) AT TIME ZONE 'UTC';
BEGIN
  FOR closed IN SELECT t.id FROM public.tenants t WHERE t.state='DELETING'
     AND (EXISTS (SELECT 1 FROM public.tenant_subscriptions s WHERE s.tenant_id=t.id)
       OR EXISTS (SELECT 1 FROM public.tenant_billing_profiles p WHERE p.tenant_id=t.id))
     LIMIT batch_size FOR UPDATE OF t SKIP LOCKED LOOP
    DELETE FROM public.tenant_subscriptions WHERE tenant_id=closed;
    DELETE FROM public.tenant_billing_profiles WHERE tenant_id=closed;
    UPDATE public.billing_invoices SET buyer=buyer||'{"email":""}'::jsonb WHERE tenant_id=closed;
    INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES ('system:billing','billing.closed_workspace_cleared','tenant',closed::text,jsonb_build_object('tenant_id',closed),'billing-period');
    changed:=changed+1;
  END LOOP;
  FOR closed IN SELECT t.id FROM public.tenants t WHERE t.state='DELETING'
     AND EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id=t.id AND i.issued_at<cutoff)
     AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_holds h WHERE h.tenant_id=t.id AND h.state='ACTIVE'
       AND (h.expires_at IS NULL OR h.expires_at>now()))
     LIMIT batch_size FOR UPDATE OF t SKIP LOCKED LOOP
    SELECT array_agg(i.id) INTO expired FROM public.billing_invoices i WHERE i.tenant_id=closed AND i.issued_at<cutoff
      AND NOT EXISTS (SELECT 1 FROM public.billing_credit_notes n WHERE n.tenant_id=closed AND n.invoice_id=i.id AND n.issued_at>=cutoff)
      AND NOT EXISTS (SELECT 1 FROM public.billing_payments p WHERE p.tenant_id=closed AND p.invoice_id=i.id AND p.created_at>=cutoff);
    CONTINUE WHEN expired IS NULL;
    DELETE FROM public.billing_payments WHERE tenant_id=closed AND invoice_id=ANY(expired);
    DELETE FROM public.billing_credit_notes WHERE tenant_id=closed AND invoice_id=ANY(expired);
    DELETE FROM public.billing_invoices WHERE tenant_id=closed AND id=ANY(expired);
    INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES ('system:billing','billing.records_expired','tenant',closed::text,
      jsonb_build_object('tenant_id',closed,'invoices',cardinality(expired),'issued_before',cutoff),'billing-period');
    changed:=changed+1;
  END LOOP;
  RETURN changed;
END $$;

CREATE FUNCTION app.advance_billing_periods(batch_size integer DEFAULT 50) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE s public.tenant_subscriptions;plan_value uuid;start_value timestamptz;end_value timestamptz;anchor_value timestamptz;index_value integer;
  length_value interval;changed integer:=0;overdue uuid;
BEGIN
  IF batch_size NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'invalid batch' USING ERRCODE='22023'; END IF;
  FOR s IN SELECT sub.* FROM public.tenant_subscriptions sub JOIN public.tenants t ON t.id=sub.tenant_id
     WHERE sub.state<>'CANCELLED' AND sub.current_period_end<=now() AND t.state<>'DELETING'
     ORDER BY sub.current_period_end LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED LOOP
    changed:=changed+1;
    IF s.cancel_at_period_end THEN
      UPDATE public.tenant_subscriptions SET state='CANCELLED',next_plan_version_id=NULL,cancel_at_period_end=false,
        revision=revision+1,updated_at=now() WHERE tenant_id=s.tenant_id;
      INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
      VALUES (s.tenant_id,'SYSTEM','billing','billing.subscription_ended','tenant_subscription',s.tenant_id::text,'{"state":"CANCELLED"}'::jsonb,'billing-period');
      CONTINUE;
    END IF;
    plan_value:=COALESCE(s.next_plan_version_id,s.plan_version_id);
    length_value:=app.billing_period_length((SELECT billing_interval FROM public.billing_plan_versions WHERE id=plan_value));
    start_value:=s.current_period_end;
    IF s.state='TRIALING' OR s.next_plan_version_id IS NOT NULL THEN anchor_value:=start_value;index_value:=0;
    ELSE anchor_value:=s.anchor_at;index_value:=s.period_index+1; END IF;
    end_value:=anchor_value+length_value*(index_value+1);
    UPDATE public.tenant_subscriptions SET plan_version_id=plan_value,next_plan_version_id=NULL,anchor_at=anchor_value,period_index=index_value,
      current_period_start=start_value,current_period_end=end_value,state=CASE WHEN state='TRIALING' THEN 'ACTIVE' ELSE state END,
      revision=revision+1,updated_at=now() WHERE tenant_id=s.tenant_id;
    PERFORM app.issue_billing_invoice(s.tenant_id,plan_value,start_value,end_value);
    INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
    VALUES (s.tenant_id,'SYSTEM','billing','billing.subscription_renewed','tenant_subscription',s.tenant_id::text,
      jsonb_build_object('plan_version_id',s.plan_version_id),jsonb_build_object('plan_version_id',plan_value,'period_end',end_value),'billing-period');
  END LOOP;
  FOR overdue IN SELECT sub.tenant_id FROM public.tenant_subscriptions sub WHERE sub.state='ACTIVE'
     AND EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id=sub.tenant_id AND i.state='OPEN' AND i.due_at<=now())
     LIMIT batch_size FOR UPDATE OF sub SKIP LOCKED LOOP
    PERFORM app.refresh_subscription_standing(overdue);
    changed:=changed+1;
  END LOOP;
  RETURN changed+app.clear_closed_billing(batch_size);
END $$;

-- Organization side. The tenant always comes from the verified session.
CREATE FUNCTION app.billing_overview() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT app.billing_tenant_json(app.current_tenant_id())||jsonb_build_object(
    'paymentInstructionsEn',b.payment_instructions_en,'paymentInstructionsAr',b.payment_instructions_ar,
    'plans',COALESCE((SELECT jsonb_agg(app.billing_version_json(v.id) ORDER BY p.position,p.plan_key)
      FROM public.billing_plans p JOIN LATERAL (SELECT id FROM public.billing_plan_versions
        WHERE plan_id=p.id ORDER BY version DESC LIMIT 1) v ON true
      WHERE p.state='ACTIVE' AND p.self_service),'[]'::jsonb))
  FROM public.billing_settings b WHERE b.singleton
$$;

CREATE FUNCTION app.billing_invoice_page(tenant_value uuid,state_value text,cursor_value uuid,limit_value integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  WITH boundary AS (
    SELECT issued_at,id FROM public.billing_invoices WHERE id=cursor_value AND (tenant_value IS NULL OR tenant_id=tenant_value)
  ), page AS (
    SELECT i AS invoice,i.issued_at,i.id,t.name FROM public.billing_invoices i JOIN public.tenants t ON t.id=i.tenant_id
     WHERE (tenant_value IS NULL OR i.tenant_id=tenant_value)
       AND (state_value IS NULL OR (state_value='OVERDUE' AND i.state='OPEN' AND i.due_at<=now())
         OR (state_value='OPEN' AND i.state='OPEN' AND i.due_at>now()) OR (state_value IN ('PAID','VOID') AND i.state=state_value))
       AND (cursor_value IS NULL OR (i.issued_at,i.id)<(SELECT issued_at,id FROM boundary))
     ORDER BY i.issued_at DESC,i.id DESC LIMIT LEAST(GREATEST(limit_value,1),1000)+1
  ), shown AS (SELECT * FROM page ORDER BY issued_at DESC,id DESC LIMIT LEAST(GREATEST(limit_value,1),1000))
  SELECT jsonb_build_object('invoices',COALESCE((SELECT jsonb_agg(app.billing_invoice_json(invoice)||jsonb_build_object('tenantName',name)
      ORDER BY issued_at DESC,id DESC) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>(SELECT count(*) FROM shown)
      THEN (SELECT id FROM shown ORDER BY issued_at,id LIMIT 1) END)
$$;
CREATE FUNCTION app.tenant_billing_invoices(cursor_value uuid,limit_value integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  -- current_tenant_id() raises without a tenant, so this never reads as "every tenant".
  SELECT app.billing_invoice_page(app.current_tenant_id(),NULL,cursor_value,limit_value)
$$;

CREATE FUNCTION app.choose_billing_plan(version_value uuid,expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE tenant_value uuid:=app.current_tenant_id();s public.tenant_subscriptions;trial integer;
BEGIN
  PERFORM 1 FROM public.tenants WHERE id=tenant_value AND state='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'workspace unavailable' USING ERRCODE='P0002'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-subscription:'||tenant_value,0));
  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  IF COALESCE(s.revision,0)<>expected_revision THEN RAISE EXCEPTION 'subscription changed' USING ERRCODE='40001'; END IF;
  -- Keeping the current plan withdraws a scheduled change or cancellation.
  IF s.tenant_id IS NOT NULL AND s.state<>'CANCELLED' AND s.plan_version_id=version_value THEN
    UPDATE public.tenant_subscriptions SET next_plan_version_id=NULL,cancel_at_period_end=false,revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
    RETURN app.billing_tenant_json(tenant_value);
  END IF;
  SELECT v.trial_days INTO trial FROM public.billing_plan_versions v JOIN public.billing_plans p ON p.id=v.plan_id
   WHERE v.id=version_value AND p.state='ACTIVE' AND p.self_service
     AND v.version=(SELECT max(version) FROM public.billing_plan_versions WHERE plan_id=p.id);
  IF trial IS NULL THEN RAISE EXCEPTION 'plan is not available' USING ERRCODE='P0002'; END IF;
  -- An issued invoice cannot be corrected, so whom it is for must be known first.
  IF NOT EXISTS (SELECT 1 FROM public.tenant_billing_profiles WHERE tenant_id=tenant_value)
     AND (SELECT price_minor FROM public.billing_plan_versions WHERE id=version_value)>0 THEN
    RAISE EXCEPTION 'billing details are missing' USING ERRCODE='WX428';
  END IF;
  IF s.tenant_id IS NULL OR s.state='CANCELLED' THEN
    -- One trial per organization.
    PERFORM app.start_subscription(tenant_value,version_value,CASE WHEN s.tenant_id IS NULL THEN trial ELSE 0 END);
  ELSE
    UPDATE public.tenant_subscriptions SET next_plan_version_id=version_value,cancel_at_period_end=false,revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
  END IF;
  RETURN app.billing_tenant_json(tenant_value);
END $$;

CREATE FUNCTION app.cancel_billing_plan(expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  UPDATE public.tenant_subscriptions SET cancel_at_period_end=true,next_plan_version_id=NULL,revision=revision+1,updated_at=now()
   WHERE tenant_id=app.current_tenant_id() AND revision=expected_revision AND state<>'CANCELLED';
  IF NOT FOUND THEN RAISE EXCEPTION 'subscription changed' USING ERRCODE='40001'; END IF;
  RETURN app.billing_tenant_json(app.current_tenant_id());
END $$;

CREATE FUNCTION app.save_billing_profile(input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE tenant_value uuid:=app.current_tenant_id();expected bigint:=(input->>'expectedRevision')::bigint;
BEGIN
  IF expected=0 THEN
    INSERT INTO public.tenant_billing_profiles (tenant_id,legal_name,tax_number,registration_number,address,billing_email)
    VALUES (tenant_value,input->>'legalName',input->>'taxNumber',input->>'registrationNumber',input->'address',input->>'billingEmail') ON CONFLICT DO NOTHING;
  ELSE
    UPDATE public.tenant_billing_profiles SET legal_name=input->>'legalName',tax_number=input->>'taxNumber',
      registration_number=input->>'registrationNumber',address=input->'address',
      billing_email=input->>'billingEmail',revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value AND revision=expected;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'billing details changed' USING ERRCODE='40001'; END IF;
  RETURN app.billing_tenant_json(tenant_value);
END $$;

CREATE FUNCTION app.tenant_billing_invoice(invoice_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT app.billing_invoice_json(i) FROM public.billing_invoices i WHERE i.tenant_id=app.current_tenant_id() AND i.id=invoice_value
$$;

-- Operator side.
CREATE FUNCTION app.operator_billing_catalog() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object(
    'settings',jsonb_build_object('sellerName',b.seller_name,'sellerTaxNumber',b.seller_tax_number,
      'sellerRegistrationNumber',b.seller_registration_number,'sarPerUsd',b.sar_per_usd,'sellerAddress',b.seller_address,
      'paymentInstructionsEn',b.payment_instructions_en,'paymentInstructionsAr',b.payment_instructions_ar,'taxBasisPoints',b.tax_basis_points,
      'abroadTaxTreatment',b.abroad_tax_treatment,'outOfScopeReasonEn',b.out_of_scope_reason_en,'outOfScopeReasonAr',b.out_of_scope_reason_ar,
      'paymentDueDays',b.payment_due_days,'invoicePrefix',b.invoice_prefix,'recordRetentionYears',b.record_retention_years,'paymentProvider',b.payment_provider,'version',b.version),
    'limitDefinitions',(SELECT jsonb_agg(jsonb_build_object('key',limit_key,'kind',kind) ORDER BY position) FROM public.billing_limit_definitions),
    'plans',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'key',p.plan_key,'position',p.position,'state',p.state,
        'selfService',p.self_service,'revision',p.revision,'current',app.billing_version_json(v.id),
        'organizations',(SELECT count(*) FROM public.tenant_subscriptions s JOIN public.billing_plan_versions sv ON sv.id=s.plan_version_id
          WHERE sv.plan_id=p.id AND s.state<>'CANCELLED')) ORDER BY p.position,p.plan_key)
      FROM public.billing_plans p JOIN LATERAL (SELECT id FROM public.billing_plan_versions WHERE plan_id=p.id ORDER BY version DESC LIMIT 1) v ON true),'[]'::jsonb))
  FROM public.billing_settings b WHERE b.singleton
$$;

CREATE FUNCTION app.operator_billing_tenant(tenant_value uuid,actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE name_value text;
BEGIN
  SELECT name INTO name_value FROM public.tenants WHERE id=tenant_value;
  IF name_value IS NULL THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,'billing.organization_inspected','tenant',tenant_value::text,jsonb_build_object('tenant_id',tenant_value),audit_request_id);
  RETURN app.billing_tenant_json(tenant_value)||jsonb_build_object('tenantId',tenant_value,'tenantName',name_value);
END $$;

CREATE FUNCTION app.operator_billing_invoices(tenant_value uuid,state_value text,cursor_value uuid,limit_value integer,
  actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,'billing.invoices_inspected','tenant',COALESCE(tenant_value::text,'all'),
    jsonb_strip_nulls(jsonb_build_object('tenant_id',tenant_value,'state',state_value)),audit_request_id);
  RETURN app.billing_invoice_page(tenant_value,state_value,cursor_value,limit_value);
END $$;

CREATE FUNCTION app.operator_billing_invoice(tenant_value uuid,invoice_value uuid,actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  SELECT app.billing_invoice_json(i) INTO result FROM public.billing_invoices i WHERE i.tenant_id=tenant_value AND i.id=invoice_value;
  IF result IS NULL THEN RAISE EXCEPTION 'invoice not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,'billing.invoice_downloaded','billing_invoice',invoice_value::text,jsonb_build_object('tenant_id',tenant_value),audit_request_id);
  RETURN result;
END $$;

CREATE FUNCTION app.operator_billing_command(action_value text,tenant_value uuid,input jsonb,request_key text,request_hash text,
  actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE existing public.billing_operator_requests;s public.tenant_subscriptions;plan public.billing_plans;latest jsonb;content jsonb;
  version_value uuid;invoice public.billing_invoices;settings public.billing_settings;response_value jsonb;event_action text;target_type_value text;target_value text;change jsonb;
BEGIN
  INSERT INTO public.billing_operator_requests (idempotency_key,request_sha256,operator_subject,tenant_id)
  VALUES (request_key,request_hash,actor_subject,tenant_value) ON CONFLICT (idempotency_key) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO existing FROM public.billing_operator_requests WHERE idempotency_key=request_key;
    IF existing.request_sha256<>request_hash OR existing.operator_subject<>actor_subject THEN
      RAISE EXCEPTION 'idempotency key reused' USING ERRCODE='23505';
    END IF;
    RETURN existing.response||'{"duplicate":true}'::jsonb;
  END IF;
  IF tenant_value IS NOT NULL THEN
    -- A closed workspace can still pay or have an invoice corrected.
    PERFORM 1 FROM public.tenants WHERE id=tenant_value AND (state<>'DELETING' OR action_value IN ('RECORD_PAYMENT','VOID_INVOICE')) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'tenant not found' USING ERRCODE='P0002'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('billing-subscription:'||tenant_value,0));
    SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id=tenant_value FOR UPDATE;
  ELSIF action_value NOT IN ('SAVE_PLAN','SAVE_SETTINGS') THEN
    RAISE EXCEPTION 'tenant is required' USING ERRCODE='22023';
  END IF;

  CASE action_value
  WHEN 'SAVE_SETTINGS' THEN
    UPDATE public.billing_settings SET seller_name=input->>'sellerName',seller_tax_number=input->>'sellerTaxNumber',seller_address=input->'sellerAddress',
      seller_registration_number=input->>'sellerRegistrationNumber',sar_per_usd=(input->>'sarPerUsd')::numeric,
      payment_instructions_en=input->>'paymentInstructionsEn',payment_instructions_ar=input->>'paymentInstructionsAr',
      abroad_tax_treatment=input->>'abroadTaxTreatment',out_of_scope_reason_en=input->>'outOfScopeReasonEn',out_of_scope_reason_ar=input->>'outOfScopeReasonAr',
      tax_basis_points=(input->>'taxBasisPoints')::integer,payment_due_days=(input->>'paymentDueDays')::integer,
      invoice_prefix=input->>'invoicePrefix',record_retention_years=(input->>'recordRetentionYears')::integer,payment_provider=input->>'paymentProvider',version=version+1,updated_at=now()
     WHERE singleton AND version=(input->>'expectedVersion')::bigint;
    IF NOT FOUND THEN RAISE EXCEPTION 'settings changed' USING ERRCODE='40001'; END IF;
    event_action:='billing.settings_updated';target_type_value:='billing_settings';target_value:='platform';
    change:=jsonb_build_object('tax_basis_points',input->'taxBasisPoints','abroad_tax_treatment',input->'abroadTaxTreatment','payment_due_days',input->'paymentDueDays','payment_provider',input->'paymentProvider',
      'record_retention_years',input->'recordRetentionYears');

  WHEN 'SAVE_PLAN' THEN
    IF input->>'planId' IS NULL THEN
      INSERT INTO public.billing_plans (plan_key,position,state,self_service)
      VALUES (input->>'key',(input->>'position')::integer,input->>'state',(input->>'selfService')::boolean) RETURNING * INTO plan;
    ELSE
      UPDATE public.billing_plans SET position=(input->>'position')::integer,state=input->>'state',self_service=(input->>'selfService')::boolean,
        revision=revision+1,updated_at=now() WHERE id=(input->>'planId')::uuid AND revision=(input->>'expectedRevision')::bigint RETURNING * INTO plan;
      IF plan.id IS NULL THEN RAISE EXCEPTION 'plan changed' USING ERRCODE='40001'; END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(input->'limits') l JOIN public.billing_limit_definitions d ON d.limit_key=l->>'key'
       WHERE d.kind='PERIOD' AND l->>'enforcement'='BLOCK') THEN
      RAISE EXCEPTION 'usage limits cannot block' USING ERRCODE='22023';
    END IF;
    SELECT app.billing_version_json(id) INTO latest FROM public.billing_plan_versions WHERE plan_id=plan.id ORDER BY version DESC LIMIT 1;
    content:=jsonb_build_object('nameEn',input->'nameEn','nameAr',input->'nameAr','descriptionEn',input->'descriptionEn','descriptionAr',input->'descriptionAr',
      'currency',input->'currency','priceMinor',input->'priceMinor','interval',input->'interval','trialDays',input->'trialDays');
    -- Only a change to what customers agreed to makes a new version.
    IF latest IS NULL OR NOT latest @> content
       OR NOT (latest->'features' @> (input->'features') AND input->'features' @> (latest->'features'))
       OR EXISTS ((SELECT l->>'key',(l->>'value')::bigint,l->>'enforcement' FROM jsonb_array_elements(input->'limits') l
           EXCEPT SELECT l->>'key',(l->>'value')::bigint,l->>'enforcement' FROM jsonb_array_elements(latest->'limits') l)
         UNION ALL (SELECT l->>'key',(l->>'value')::bigint,l->>'enforcement' FROM jsonb_array_elements(latest->'limits') l
           EXCEPT SELECT l->>'key',(l->>'value')::bigint,l->>'enforcement' FROM jsonb_array_elements(input->'limits') l)) THEN
      INSERT INTO public.billing_plan_versions (plan_id,version,name_en,name_ar,description_en,description_ar,currency,price_minor,billing_interval,trial_days,created_by)
      VALUES (plan.id,COALESCE((latest->>'version')::integer,0)+1,input->>'nameEn',input->>'nameAr',input->>'descriptionEn',input->>'descriptionAr',
        input->>'currency',(input->>'priceMinor')::bigint,input->>'interval',(input->>'trialDays')::integer,actor_subject) RETURNING id INTO version_value;
      INSERT INTO public.billing_plan_limits (plan_version_id,limit_key,limit_value,enforcement)
      SELECT version_value,l->>'key',(l->>'value')::bigint,l->>'enforcement' FROM jsonb_array_elements(input->'limits') l;
      INSERT INTO public.billing_plan_features (plan_version_id,feature_key,included)
      SELECT version_value,f->>'key',(f->>'included')::boolean FROM jsonb_array_elements(input->'features') f;
    END IF;
    event_action:=CASE WHEN latest IS NULL THEN 'billing.plan_created' ELSE 'billing.plan_updated' END;
    target_type_value:='billing_plan';target_value:=plan.id::text;
    change:=jsonb_build_object('plan_key',plan.plan_key,'state',plan.state,'self_service',plan.self_service,'new_version_id',version_value);

  WHEN 'SET_SUBSCRIPTION' THEN
    IF COALESCE(s.revision,0)<>(input->>'expectedRevision')::bigint THEN RAISE EXCEPTION 'subscription changed' USING ERRCODE='40001'; END IF;
    version_value:=(input->>'planVersionId')::uuid;
    PERFORM 1 FROM public.billing_plan_versions v JOIN public.billing_plans p ON p.id=v.plan_id WHERE v.id=version_value AND p.state='ACTIVE';
    IF NOT FOUND THEN RAISE EXCEPTION 'plan is not available' USING ERRCODE='P0002'; END IF;
    IF input->>'when'='RENEWAL' AND s.tenant_id IS NOT NULL AND s.state<>'CANCELLED' THEN
      UPDATE public.tenant_subscriptions SET next_plan_version_id=NULLIF(version_value,plan_version_id),cancel_at_period_end=false,
        revision=revision+1,updated_at=now() WHERE tenant_id=tenant_value;
    ELSE
      PERFORM app.start_subscription(tenant_value,version_value,(input->>'trialDays')::integer);
    END IF;
    event_action:='billing.plan_changed';target_type_value:='tenant_subscription';target_value:=tenant_value::text;
    change:=jsonb_build_object('plan_version_id',version_value,'when',input->'when','trial_days',input->'trialDays');

  WHEN 'CANCEL_SUBSCRIPTION' THEN
    UPDATE public.tenant_subscriptions SET cancel_at_period_end=(input->>'when'='RENEWAL'),next_plan_version_id=NULL,
      state=CASE WHEN input->>'when'='RENEWAL' THEN state ELSE 'CANCELLED' END,revision=revision+1,updated_at=now()
     WHERE tenant_id=tenant_value AND revision=(input->>'expectedRevision')::bigint AND state<>'CANCELLED';
    IF NOT FOUND THEN RAISE EXCEPTION 'subscription changed' USING ERRCODE='40001'; END IF;
    event_action:='billing.subscription_cancelled';target_type_value:='tenant_subscription';target_value:=tenant_value::text;
    change:=jsonb_build_object('when',input->'when');

  WHEN 'RECORD_PAYMENT','VOID_INVOICE' THEN
    SELECT * INTO invoice FROM public.billing_invoices WHERE tenant_id=tenant_value AND id=(input->>'invoiceId')::uuid FOR UPDATE;
    IF invoice.id IS NULL THEN RAISE EXCEPTION 'invoice not found' USING ERRCODE='P0002'; END IF;
    IF invoice.state<>'OPEN' OR invoice.revision<>(input->>'expectedRevision')::bigint THEN RAISE EXCEPTION 'invoice changed' USING ERRCODE='40001'; END IF;
    target_type_value:='billing_invoice';target_value:=invoice.id::text;
    IF action_value='RECORD_PAYMENT' THEN
      PERFORM app.settle_billing_payment(tenant_value,invoice.id,(input->>'amountMinor')::bigint,input->>'method',input->>'reference',
        (input->>'receivedOn')::date,actor_subject,'MANUAL',NULL);
      event_action:='billing.payment_recorded';
      change:=jsonb_build_object('invoice_number',invoice.invoice_number,'amount_minor',input->'amountMinor','currency',invoice.currency,'method',input->'method');
    ELSE
      IF invoice.paid_minor>0 THEN RAISE EXCEPTION 'invoice has payments' USING ERRCODE='22023'; END IF;
      UPDATE public.billing_invoices SET state='VOID',revision=revision+1,updated_at=now() WHERE id=invoice.id;
      settings:=app.take_billing_number();
      INSERT INTO public.billing_credit_notes (tenant_id,invoice_id,credit_note_number,reason)
      VALUES (tenant_value,invoice.id,'CN-'||settings.invoice_prefix||lpad((settings.next_invoice_number-1)::text,6,'0'),input->>'reason');
      PERFORM app.refresh_subscription_standing(tenant_value);
      event_action:='billing.invoice_voided';change:=jsonb_build_object('invoice_number',invoice.invoice_number);
    END IF;
  ELSE
    RAISE EXCEPTION 'unknown billing command' USING ERRCODE='22023';
  END CASE;

  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,event_action,target_type_value,target_value,change||CASE WHEN tenant_value IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object('tenant_id',tenant_value) END,audit_request_id);
  IF tenant_value IS NOT NULL THEN
    INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES (tenant_value,'PLATFORM_OPERATOR',actor_subject,event_action,target_type_value,target_value,change,audit_request_id);
  END IF;
  response_value:=jsonb_build_object('targetId',target_value,'duplicate',false);
  UPDATE public.billing_operator_requests SET response=response_value WHERE idempotency_key=request_key;
  RETURN response_value;
END $$;

REVOKE ALL ON public.billing_limit_definitions,public.billing_settings,public.billing_plans,public.billing_plan_versions,public.billing_plan_limits,public.billing_plan_features,
  public.tenant_subscriptions,public.tenant_billing_profiles,public.billing_invoices,public.billing_payments,public.billing_credit_notes,public.billing_operator_requests
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
REVOKE ALL ON FUNCTION app.take_billing_number(),app.tenant_billing_invoice(uuid),app.operator_billing_invoice(uuid,uuid,text,text),app.reject_billing_plan_mutation(),app.billing_period_length(text),app.billing_usage(uuid,text,timestamptz),
  app.enforce_billing_limit(),app.billing_version_json(uuid),app.billing_invoice_json(public.billing_invoices),app.billing_tenant_json(uuid),
  app.issue_billing_invoice(uuid,uuid,timestamptz,timestamptz),app.start_subscription(uuid,uuid,integer),app.refresh_subscription_standing(uuid),
  app.settle_billing_payment(uuid,uuid,bigint,text,text,date,text,text,text),app.clear_closed_billing(integer),app.advance_billing_periods(integer),app.billing_overview(),app.billing_invoice_page(uuid,text,uuid,integer),app.tenant_billing_invoices(uuid,integer),
  app.choose_billing_plan(uuid,bigint),app.cancel_billing_plan(bigint),app.save_billing_profile(jsonb),app.operator_billing_catalog(),
  app.operator_billing_tenant(uuid,text,text),app.operator_billing_invoices(uuid,text,uuid,integer,text,text),
  app.operator_billing_command(text,uuid,jsonb,text,text,text,text) FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.billing_overview(),app.tenant_billing_invoices(uuid,integer),app.tenant_billing_invoice(uuid),app.choose_billing_plan(uuid,bigint),
  app.cancel_billing_plan(bigint),app.save_billing_profile(jsonb) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.advance_billing_periods(integer) TO wasalx_metering_ingest_client;
GRANT EXECUTE ON FUNCTION app.operator_billing_catalog(),app.operator_billing_tenant(uuid,text,text),
  app.operator_billing_invoices(uuid,text,uuid,integer,text,text),app.operator_billing_invoice(uuid,uuid,text,text),
  app.operator_billing_command(text,uuid,jsonb,text,text,text,text) TO wasalx_platform_operations_client;
