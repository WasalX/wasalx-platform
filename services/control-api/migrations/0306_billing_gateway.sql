-- Provider-neutral checkout, payment methods and signed payment webhook inbox.
-- Provider adapters verify signatures before calling the inbox function. The
-- inbox remains tenant-bound and forced-RLS so an event can never become a
-- cross-tenant read or write primitive.

CREATE TABLE public.billing_checkout_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  provider_session_id text NOT NULL CHECK (length(provider_session_id) BETWEEN 1 AND 255),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 255 AND idempotency_key !~ '[[:cntrl:]]'),
  state text NOT NULL DEFAULT 'CREATED' CHECK (state IN ('CREATED','PENDING','COMPLETED','EXPIRED','CANCELLED','FAILED')),
  amount_minor bigint NOT NULL CHECK (amount_minor>0),
  currency text NOT NULL CHECK (currency IN ('SAR','USD')),
  checkout_url text CHECK (checkout_url IS NULL OR length(checkout_url)<=2000),
  expires_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (tenant_id,idempotency_key),
  UNIQUE (provider,provider_session_id),
  FOREIGN KEY (tenant_id,invoice_id) REFERENCES public.billing_invoices(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX billing_checkout_sessions_tenant_idx ON public.billing_checkout_sessions (tenant_id,created_at DESC,id DESC);

CREATE TABLE public.billing_payment_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  provider text NOT NULL CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  provider_method_id text NOT NULL CHECK (length(provider_method_id) BETWEEN 1 AND 255),
  method text NOT NULL CHECK (method IN ('BANK_TRANSFER','CASH','CARD','OTHER')),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','READY','FAILED','REVOKED')),
  label text NOT NULL DEFAULT '' CHECK (length(label)<=120 AND label !~ '[[:cntrl:]]'),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata)='object' AND length(metadata::text)<=4000),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,provider,provider_method_id)
);
CREATE INDEX billing_payment_methods_tenant_idx ON public.billing_payment_methods (tenant_id,state,created_at DESC);

CREATE TABLE public.billing_payment_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  provider text NOT NULL CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 255 AND event_id !~ '[[:cntrl:]]'),
  signature text NOT NULL CHECK (length(signature) BETWEEN 16 AND 1024 AND signature !~ '[[:cntrl:]]'),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND length(payload::text)<=100000),
  state text NOT NULL DEFAULT 'RECEIVED' CHECK (state IN ('RECEIVED','PROCESSED','FAILED')),
  failure_code text CHECK (failure_code IS NULL OR (length(failure_code) BETWEEN 1 AND 80 AND failure_code !~ '[[:cntrl:]]')),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider,event_id)
);
CREATE INDEX billing_payment_webhooks_tenant_idx ON public.billing_payment_webhooks (tenant_id,received_at DESC,id DESC);

ALTER TABLE public.billing_payments ADD CONSTRAINT billing_payments_tenant_id_unique UNIQUE (tenant_id,id);

CREATE TABLE public.billing_payment_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  payment_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  provider_refund_id text NOT NULL CHECK (length(provider_refund_id) BETWEEN 1 AND 255),
  amount_minor bigint NOT NULL CHECK (amount_minor>0),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200 AND reason !~ '[[:cntrl:]]'),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','COMPLETED','FAILED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider,provider_refund_id),
  FOREIGN KEY (tenant_id,payment_id) REFERENCES public.billing_payments(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX billing_payment_refunds_tenant_idx ON public.billing_payment_refunds (tenant_id,payment_id,created_at DESC);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['billing_checkout_sessions','billing_payment_methods','billing_payment_webhooks','billing_payment_refunds'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',table_name);
  END LOOP;
END $$;

CREATE FUNCTION app.billing_checkout_json(session public.billing_checkout_sessions) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object('id',session.id,'tenantId',session.tenant_id,'invoiceId',session.invoice_id,
    'provider',session.provider,'providerSessionId',session.provider_session_id,'idempotencyKey',session.idempotency_key,
    'state',session.state,'amountMinor',session.amount_minor,'currency',session.currency,'checkoutUrl',session.checkout_url,
    'expiresAt',session.expires_at,'revision',session.revision,'createdAt',session.created_at)
$$;

CREATE FUNCTION app.create_billing_checkout_session(input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE tenant_value uuid:=app.current_tenant_id(); session public.billing_checkout_sessions; invoice public.billing_invoices;
  inserted boolean:=true; state_value text:=COALESCE(input->>'state','CREATED'); amount_value bigint; currency_value text;
BEGIN
  SELECT * INTO STRICT invoice FROM public.billing_invoices WHERE tenant_id=tenant_value AND id=(input->>'invoiceId')::uuid FOR SHARE;
  amount_value:=COALESCE(NULLIF(input->>'amountMinor','')::bigint,invoice.total_minor-invoice.paid_minor);
  currency_value:=COALESCE(NULLIF(input->>'currency',''),invoice.currency);
  IF invoice.state<>'OPEN' OR (invoice.total_minor-invoice.paid_minor) IS DISTINCT FROM amount_value
    OR invoice.currency IS DISTINCT FROM currency_value THEN RAISE EXCEPTION 'checkout amount is invalid' USING ERRCODE='22023'; END IF;
  IF state_value NOT IN ('CREATED','PENDING') THEN RAISE EXCEPTION 'invalid checkout initial state' USING ERRCODE='22023'; END IF;
  INSERT INTO public.billing_checkout_sessions (tenant_id,invoice_id,provider,provider_session_id,idempotency_key,state,amount_minor,currency,checkout_url,expires_at)
  VALUES (tenant_value,invoice.id,input->>'provider',input->>'providerSessionId',input->>'idempotencyKey',state_value,
    invoice.total_minor-invoice.paid_minor,invoice.currency,NULLIF(input->>'checkoutUrl',''),NULLIF(input->>'expiresAt','')::timestamptz)
  ON CONFLICT (tenant_id,idempotency_key) DO NOTHING RETURNING * INTO session;
  IF NOT FOUND THEN
    inserted:=false;
    SELECT * INTO STRICT session FROM public.billing_checkout_sessions WHERE tenant_id=tenant_value AND idempotency_key=input->>'idempotencyKey';
  END IF;
  IF session.id IS NULL THEN RAISE EXCEPTION 'checkout session could not be created' USING ERRCODE='23505'; END IF;
  IF NOT inserted AND (session.invoice_id IS DISTINCT FROM (input->>'invoiceId')::uuid OR session.provider IS DISTINCT FROM input->>'provider'
    OR session.provider_session_id IS DISTINCT FROM input->>'providerSessionId' OR session.amount_minor IS DISTINCT FROM amount_value
    OR session.currency IS DISTINCT FROM currency_value) THEN
    RAISE EXCEPTION 'checkout idempotency key reused' USING ERRCODE='23505';
  END IF;
  RETURN app.billing_checkout_json(session)||jsonb_build_object('duplicate',NOT inserted);
END $$;

CREATE FUNCTION app.transition_billing_checkout_session(session_value uuid,to_state text,expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE session public.billing_checkout_sessions;
BEGIN
  SELECT * INTO session FROM public.billing_checkout_sessions WHERE id=session_value AND tenant_id=app.current_tenant_id() FOR UPDATE;
  IF session.id IS NULL OR session.revision IS DISTINCT FROM expected_revision THEN RAISE EXCEPTION 'checkout session changed' USING ERRCODE='40001'; END IF;
  IF to_state IS NULL OR NOT ((session.state,to_state) IN (('CREATED','PENDING'),('CREATED','CANCELLED'),('CREATED','EXPIRED'),('CREATED','FAILED'),
    ('PENDING','COMPLETED'),('PENDING','CANCELLED'),('PENDING','EXPIRED'),('PENDING','FAILED'))) THEN
    RAISE EXCEPTION 'invalid checkout transition' USING ERRCODE='22023';
  END IF;
  UPDATE public.billing_checkout_sessions SET state=to_state,revision=revision+1,updated_at=now(),processed_at=CASE WHEN to_state='COMPLETED' THEN now() ELSE processed_at END
    WHERE id=session.id RETURNING * INTO session;
  RETURN app.billing_checkout_json(session);
END $$;

CREATE FUNCTION app.save_billing_payment_method(input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result public.billing_payment_methods; requested_state text:=input->>'state'; expected bigint:=NULLIF(input->>'expectedRevision','')::bigint;
BEGIN
  SELECT * INTO result FROM public.billing_payment_methods WHERE tenant_id=app.current_tenant_id() AND provider=input->>'provider' AND provider_method_id=input->>'providerMethodId' FOR UPDATE;
  IF result.id IS NULL THEN
    requested_state:=COALESCE(requested_state,'PENDING');
    IF expected IS NOT NULL AND expected<>0 THEN RAISE EXCEPTION 'payment method changed' USING ERRCODE='40001'; END IF;
    IF requested_state<>'PENDING' THEN RAISE EXCEPTION 'invalid payment method initial state' USING ERRCODE='22023'; END IF;
    INSERT INTO public.billing_payment_methods (tenant_id,provider,provider_method_id,method,state,label,metadata)
    VALUES (app.current_tenant_id(),input->>'provider',input->>'providerMethodId',input->>'method','PENDING',COALESCE(input->>'label',''),COALESCE(input->'metadata','{}'::jsonb)) RETURNING * INTO result;
  ELSE
    requested_state:=COALESCE(requested_state,result.state);
    IF requested_state NOT IN ('PENDING','READY','FAILED','REVOKED') THEN RAISE EXCEPTION 'invalid payment method state' USING ERRCODE='22023'; END IF;
    IF result.revision IS DISTINCT FROM expected THEN RAISE EXCEPTION 'payment method changed' USING ERRCODE='40001'; END IF;
    IF requested_state<>result.state AND NOT ((result.state,requested_state) IN (('PENDING','READY'),('PENDING','FAILED'),('PENDING','REVOKED'),('READY','REVOKED'),('READY','FAILED'),('FAILED','PENDING'),('FAILED','REVOKED'))) THEN
      RAISE EXCEPTION 'invalid payment method transition' USING ERRCODE='22023';
    END IF;
    UPDATE public.billing_payment_methods SET state=requested_state,label=COALESCE(input->>'label',label),metadata=COALESCE(input->'metadata',metadata),revision=revision+1,updated_at=now() WHERE id=result.id RETURNING * INTO result;
  END IF;
  RETURN jsonb_build_object('id',result.id,'provider',result.provider,'providerMethodId',result.provider_method_id,'method',result.method,'state',result.state,'label',result.label,'metadata',result.metadata,'revision',result.revision);
END $$;

CREATE FUNCTION app.transition_billing_payment_method(method_value uuid,to_state text,expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE current_row public.billing_payment_methods;
BEGIN
  SELECT * INTO current_row FROM public.billing_payment_methods WHERE id=method_value AND tenant_id=app.current_tenant_id() FOR UPDATE;
  IF current_row.id IS NULL OR current_row.revision IS DISTINCT FROM expected_revision THEN RAISE EXCEPTION 'payment method changed' USING ERRCODE='40001'; END IF;
  IF to_state IS NULL OR NOT ((current_row.state,to_state) IN (('PENDING','READY'),('PENDING','FAILED'),('PENDING','REVOKED'),('READY','REVOKED'),('READY','FAILED'),('FAILED','PENDING'),('FAILED','REVOKED'))) THEN
    RAISE EXCEPTION 'invalid payment method transition' USING ERRCODE='22023';
  END IF;
  UPDATE public.billing_payment_methods SET state=to_state,revision=revision+1,updated_at=now() WHERE id=current_row.id RETURNING * INTO current_row;
  RETURN jsonb_build_object('id',current_row.id,'state',current_row.state,'revision',current_row.revision);
END $$;

CREATE FUNCTION app.record_billing_payment_webhook(tenant_value uuid,provider_value text,event_value text,signature_value text,payload_hash_value text,payload_value jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result public.billing_payment_webhooks;
  duplicate boolean:=false;
BEGIN
  INSERT INTO public.billing_payment_webhooks (tenant_id,provider,event_id,signature,payload_sha256,payload)
  VALUES (tenant_value,provider_value,event_value,signature_value,payload_hash_value,payload_value)
  ON CONFLICT (provider,event_id) DO NOTHING RETURNING * INTO result;
  IF NOT FOUND THEN
    duplicate:=true;
    SELECT * INTO STRICT result FROM public.billing_payment_webhooks WHERE provider=provider_value AND event_id=event_value;
  END IF;
  IF duplicate AND (result.tenant_id IS DISTINCT FROM tenant_value OR result.payload_sha256 IS DISTINCT FROM payload_hash_value OR result.signature IS DISTINCT FROM signature_value) THEN
    RAISE EXCEPTION 'payment webhook event ID reused' USING ERRCODE='23505';
  END IF;
  RETURN jsonb_build_object('id',result.id,'tenantId',result.tenant_id,'provider',result.provider,'eventId',result.event_id,'state',result.state,'duplicate',duplicate);
END $$;

CREATE FUNCTION app.settle_billing_gateway_payment(tenant_value uuid,invoice_value uuid,amount_value bigint,method_value text,provider_value text,provider_payment_value text,reference_value text,received_value date,recorded_value text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  IF provider_value='MANUAL' OR provider_payment_value IS NULL THEN RAISE EXCEPTION 'gateway provider is required' USING ERRCODE='22023'; END IF;
  PERFORM app.settle_billing_payment(tenant_value,invoice_value,amount_value,method_value,reference_value,received_value,recorded_value,provider_value,provider_payment_value);
END $$;

CREATE FUNCTION app.refund_billing_payment(tenant_value uuid,payment_value uuid,amount_value bigint,provider_value text,provider_refund_value text,reason_value text,state_value text DEFAULT 'PENDING') RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE payment public.billing_payments; refunded bigint; result uuid;
BEGIN
  SELECT * INTO STRICT payment FROM public.billing_payments WHERE id=payment_value AND tenant_id=tenant_value FOR UPDATE;
  IF payment.provider IS DISTINCT FROM provider_value THEN RAISE EXCEPTION 'payment provider mismatch' USING ERRCODE='22023'; END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO refunded FROM public.billing_payment_refunds WHERE payment_id=payment_value AND state<>'FAILED';
  IF amount_value<=0 OR refunded+amount_value>payment.amount_minor THEN RAISE EXCEPTION 'invalid refund' USING ERRCODE='22023'; END IF;
  INSERT INTO public.billing_payment_refunds (tenant_id,payment_id,provider,provider_refund_id,amount_minor,reason,state)
  VALUES (tenant_value,payment_value,provider_value,provider_refund_value,amount_value,reason_value,state_value) RETURNING id INTO result;
  RETURN result;
END $$;

REVOKE ALL ON public.billing_checkout_sessions,public.billing_payment_methods,public.billing_payment_webhooks,public.billing_payment_refunds FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
REVOKE ALL ON FUNCTION app.billing_checkout_json(public.billing_checkout_sessions),app.create_billing_checkout_session(jsonb),app.transition_billing_checkout_session(uuid,text,bigint),app.save_billing_payment_method(jsonb),app.transition_billing_payment_method(uuid,text,bigint),app.record_billing_payment_webhook(uuid,text,text,text,text,jsonb),app.settle_billing_gateway_payment(uuid,uuid,bigint,text,text,text,text,date,text),app.refund_billing_payment(uuid,uuid,bigint,text,text,text,text) FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.create_billing_checkout_session(jsonb),app.transition_billing_checkout_session(uuid,text,bigint),app.save_billing_payment_method(jsonb),app.transition_billing_payment_method(uuid,text,bigint) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.record_billing_payment_webhook(uuid,text,text,text,text,jsonb),app.settle_billing_gateway_payment(uuid,uuid,bigint,text,text,text,text,date,text),app.refund_billing_payment(uuid,uuid,bigint,text,text,text,text) TO wasalx_platform_operations_client;
