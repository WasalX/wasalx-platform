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

-- The adapter login is authenticated by PostgreSQL. Neither SET ROLE nor a
-- caller-selected tenant GUC confers an administrative grant.
CREATE TABLE public.billing_gateway_grants (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  login_role regrole NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[A-Z][A-Z0-9_]{1,39}$' AND provider<>'MANUAL'),
  PRIMARY KEY (tenant_id,login_role,provider)
);

CREATE TABLE public.billing_gateway_requests (
  request_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  actor_subject name NOT NULL,
  provider_key bytea NOT NULL,
  request_sha256 bytea NOT NULL,
  target_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_gateway_requests_provider_idx ON public.billing_gateway_requests (tenant_id,provider_key);

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='wasalx_billing_gateway_writer') THEN
    CREATE ROLE wasalx_billing_gateway_writer NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='wasalx_billing_gateway_client') THEN
    CREATE ROLE wasalx_billing_gateway_client NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE wasalx_billing_gateway_writer NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT USAGE,CREATE ON SCHEMA app TO wasalx_billing_gateway_writer;
GRANT USAGE ON SCHEMA app TO wasalx_billing_gateway_client;
GRANT USAGE ON SCHEMA public TO wasalx_billing_gateway_writer;
GRANT EXECUTE ON FUNCTION app.current_tenant_id(),app.settle_billing_payment(uuid,uuid,bigint,text,text,date,text,text,text) TO wasalx_billing_gateway_writer;
GRANT SELECT,INSERT,UPDATE ON public.billing_checkout_sessions,public.billing_payment_methods TO wasalx_billing_gateway_writer;
GRANT SELECT,INSERT ON public.billing_payment_webhooks,public.billing_payment_refunds,public.billing_gateway_requests TO wasalx_billing_gateway_writer;
GRANT UPDATE(target_id) ON public.billing_gateway_requests TO wasalx_billing_gateway_writer;
GRANT SELECT,UPDATE(login_role) ON public.billing_gateway_grants TO wasalx_billing_gateway_writer;
GRANT SELECT,UPDATE(id) ON public.billing_invoices,public.billing_payments TO wasalx_billing_gateway_writer;
GRANT INSERT ON public.platform_operations_audit_events,public.audit_events TO wasalx_billing_gateway_writer;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['billing_checkout_sessions','billing_payment_methods','billing_payment_webhooks','billing_payment_refunds','billing_gateway_grants','billing_gateway_requests'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',table_name);
  END LOOP;
END $$;

-- Private helpers run as the non-login, RLS-bound owner of the typed hooks.
CREATE FUNCTION app.claim_billing_gateway_request(tenant_value uuid,provider_value text,operation text,external_id text,
  request_value uuid,parameters jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE prior public.billing_gateway_requests; provider_hash bytea; request_hash bytea;
BEGIN
  IF tenant_value IS DISTINCT FROM app.current_tenant_id() OR request_value IS NULL OR external_id IS NULL
    OR (jsonb_typeof(parameters)='object' AND parameters ? 'tenantId' AND parameters->>'tenantId' IS DISTINCT FROM tenant_value::text) THEN
    RAISE EXCEPTION 'gateway context required' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.billing_gateway_grants WHERE tenant_id=tenant_value
    AND login_role=(SELECT oid FROM pg_roles WHERE rolname=session_user) AND provider=provider_value FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'gateway not authorized' USING ERRCODE='42501'; END IF;

  -- Serialize with operator billing. Bind every retry key, even a new one
  -- for an already processed provider event, before returning its result.
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-subscription:'||tenant_value,0));
  provider_hash:=sha256(convert_to(jsonb_build_array(operation,provider_value,external_id)::text,'UTF8'));
  request_hash:=sha256(convert_to(parameters::text,'UTF8'));
  SELECT * INTO prior FROM public.billing_gateway_requests WHERE request_id=request_value;
  IF NOT FOUND THEN
    SELECT * INTO prior FROM public.billing_gateway_requests WHERE tenant_id=tenant_value AND provider_key=provider_hash LIMIT 1;
    INSERT INTO public.billing_gateway_requests(request_id,tenant_id,actor_subject,provider_key,request_sha256,target_id)
    VALUES (request_value,tenant_value,session_user,provider_hash,request_hash,prior.target_id);
  END IF;
  IF prior.request_id IS NOT NULL AND (prior.tenant_id<>tenant_value OR prior.actor_subject<>session_user
    OR prior.provider_key<>provider_hash OR prior.request_sha256<>request_hash OR prior.target_id IS NULL) THEN
    RAISE EXCEPTION 'gateway request or provider ID reused' USING ERRCODE='23505';
  END IF;
  RETURN prior.target_id;
END $$;

CREATE FUNCTION app.audit_billing_gateway_request(request_value uuid,action_value text,target_type_value text,target_value uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE tenant_value uuid:=app.current_tenant_id();
BEGIN
  UPDATE public.billing_gateway_requests SET target_id=target_value
    WHERE request_id=request_value AND tenant_id=tenant_value AND actor_subject=session_user AND target_id IS NULL;
  IF NOT FOUND OR target_value IS NULL THEN RAISE EXCEPTION 'invalid gateway request' USING ERRCODE='42501'; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES (session_user,action_value,target_type_value,target_value::text,jsonb_build_object('tenant_id',tenant_value),request_value::text);
  INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES (tenant_value,'SERVICE',session_user,action_value,target_type_value,target_value::text,'{}',request_value::text);
END $$;

CREATE FUNCTION app.billing_checkout_json(session public.billing_checkout_sessions) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
  SELECT jsonb_build_object('id',session.id,'tenantId',session.tenant_id,'invoiceId',session.invoice_id,
    'provider',session.provider,'providerSessionId',session.provider_session_id,'idempotencyKey',session.idempotency_key,
    'state',session.state,'amountMinor',session.amount_minor,'currency',session.currency,'checkoutUrl',session.checkout_url,
    'expiresAt',session.expires_at,'revision',session.revision,'createdAt',session.created_at)
$$;

CREATE FUNCTION app.create_billing_checkout_session(input jsonb,request_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE tenant_value uuid:=app.current_tenant_id(); session public.billing_checkout_sessions; invoice public.billing_invoices;
  prior uuid; state_value text:=COALESCE(input->>'state','CREATED'); amount_value bigint; currency_value text;
BEGIN
  prior:=app.claim_billing_gateway_request(tenant_value,input->>'provider','checkout',input->>'idempotencyKey',request_value,input);
  IF prior IS NOT NULL THEN
    SELECT * INTO STRICT session FROM public.billing_checkout_sessions WHERE tenant_id=tenant_value AND id=prior;
    RETURN app.billing_checkout_json(session)||jsonb_build_object('duplicate',true);
  END IF;
  SELECT * INTO STRICT invoice FROM public.billing_invoices WHERE tenant_id=tenant_value AND id=(input->>'invoiceId')::uuid FOR SHARE;
  amount_value:=COALESCE(NULLIF(input->>'amountMinor','')::bigint,invoice.total_minor-invoice.paid_minor);
  currency_value:=COALESCE(NULLIF(input->>'currency',''),invoice.currency);
  IF invoice.state<>'OPEN' OR (invoice.total_minor-invoice.paid_minor) IS DISTINCT FROM amount_value
    OR invoice.currency IS DISTINCT FROM currency_value THEN RAISE EXCEPTION 'checkout amount is invalid' USING ERRCODE='22023'; END IF;
  IF state_value NOT IN ('CREATED','PENDING') THEN RAISE EXCEPTION 'invalid checkout initial state' USING ERRCODE='22023'; END IF;
  INSERT INTO public.billing_checkout_sessions (tenant_id,invoice_id,provider,provider_session_id,idempotency_key,state,amount_minor,currency,checkout_url,expires_at)
  VALUES (tenant_value,invoice.id,input->>'provider',input->>'providerSessionId',input->>'idempotencyKey',state_value,
    invoice.total_minor-invoice.paid_minor,invoice.currency,NULLIF(input->>'checkoutUrl',''),NULLIF(input->>'expiresAt','')::timestamptz)
  RETURNING * INTO session;
  PERFORM app.audit_billing_gateway_request(request_value,'billing.checkout_created','billing_checkout_session',session.id);
  RETURN app.billing_checkout_json(session)||jsonb_build_object('duplicate',false);
END $$;

CREATE FUNCTION app.transition_billing_checkout_session(session_value uuid,to_state text,expected_revision bigint,request_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE session public.billing_checkout_sessions; provider_value text; prior uuid;
BEGIN
  SELECT provider INTO provider_value FROM public.billing_checkout_sessions WHERE id=session_value AND tenant_id=app.current_tenant_id();
  prior:=app.claim_billing_gateway_request(app.current_tenant_id(),provider_value,'checkout_transition',request_value::text,request_value,
    jsonb_build_array(session_value,to_state,expected_revision));
  SELECT * INTO session FROM public.billing_checkout_sessions WHERE id=session_value AND tenant_id=app.current_tenant_id() FOR UPDATE;
  IF prior IS NOT NULL THEN RETURN app.billing_checkout_json(session); END IF;
  IF session.id IS NULL OR session.revision IS DISTINCT FROM expected_revision THEN RAISE EXCEPTION 'checkout session changed' USING ERRCODE='40001'; END IF;
  IF to_state IS NULL OR NOT ((session.state,to_state) IN (('CREATED','PENDING'),('CREATED','CANCELLED'),('CREATED','EXPIRED'),('CREATED','FAILED'),
    ('PENDING','COMPLETED'),('PENDING','CANCELLED'),('PENDING','EXPIRED'),('PENDING','FAILED'))) THEN
    RAISE EXCEPTION 'invalid checkout transition' USING ERRCODE='22023';
  END IF;
  UPDATE public.billing_checkout_sessions SET state=to_state,revision=revision+1,updated_at=now(),processed_at=CASE WHEN to_state='COMPLETED' THEN now() ELSE processed_at END
    WHERE id=session.id RETURNING * INTO session;
  PERFORM app.audit_billing_gateway_request(request_value,'billing.checkout_transitioned','billing_checkout_session',session.id);
  RETURN app.billing_checkout_json(session);
END $$;

CREATE FUNCTION app.save_billing_payment_method(input jsonb,request_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE result public.billing_payment_methods; prior uuid; requested_state text:=input->>'state'; expected bigint:=NULLIF(input->>'expectedRevision','')::bigint;
BEGIN
  prior:=app.claim_billing_gateway_request(app.current_tenant_id(),input->>'provider','method',request_value::text,request_value,input);
  SELECT * INTO result FROM public.billing_payment_methods WHERE tenant_id=app.current_tenant_id() AND provider=input->>'provider' AND provider_method_id=input->>'providerMethodId' FOR UPDATE;
  IF prior IS NULL THEN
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
    PERFORM app.audit_billing_gateway_request(request_value,'billing.payment_method_saved','billing_payment_method',result.id);
  END IF;
  RETURN jsonb_build_object('id',result.id,'provider',result.provider,'providerMethodId',result.provider_method_id,'method',result.method,'state',result.state,'label',result.label,'metadata',result.metadata,'revision',result.revision);
END $$;

CREATE FUNCTION app.transition_billing_payment_method(method_value uuid,to_state text,expected_revision bigint,request_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE current_row public.billing_payment_methods; provider_value text; prior uuid;
BEGIN
  SELECT provider INTO provider_value FROM public.billing_payment_methods WHERE id=method_value AND tenant_id=app.current_tenant_id();
  prior:=app.claim_billing_gateway_request(app.current_tenant_id(),provider_value,'method_transition',request_value::text,request_value,
    jsonb_build_array(method_value,to_state,expected_revision));
  SELECT * INTO current_row FROM public.billing_payment_methods WHERE id=method_value AND tenant_id=app.current_tenant_id() FOR UPDATE;
  IF prior IS NOT NULL THEN RETURN jsonb_build_object('id',current_row.id,'state',current_row.state,'revision',current_row.revision); END IF;
  IF current_row.id IS NULL OR current_row.revision IS DISTINCT FROM expected_revision THEN RAISE EXCEPTION 'payment method changed' USING ERRCODE='40001'; END IF;
  IF to_state IS NULL OR NOT ((current_row.state,to_state) IN (('PENDING','READY'),('PENDING','FAILED'),('PENDING','REVOKED'),('READY','REVOKED'),('READY','FAILED'),('FAILED','PENDING'),('FAILED','REVOKED'))) THEN
    RAISE EXCEPTION 'invalid payment method transition' USING ERRCODE='22023';
  END IF;
  UPDATE public.billing_payment_methods SET state=to_state,revision=revision+1,updated_at=now() WHERE id=current_row.id RETURNING * INTO current_row;
  PERFORM app.audit_billing_gateway_request(request_value,'billing.payment_method_transitioned','billing_payment_method',current_row.id);
  RETURN jsonb_build_object('id',current_row.id,'state',current_row.state,'revision',current_row.revision);
END $$;

CREATE FUNCTION app.record_billing_payment_webhook(tenant_value uuid,provider_value text,event_value text,signature_value text,
  payload_hash_value text,payload_value jsonb,request_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE result public.billing_payment_webhooks; prior uuid;
BEGIN
  prior:=app.claim_billing_gateway_request(tenant_value,provider_value,'webhook',event_value,request_value,
    jsonb_build_array(signature_value,payload_hash_value,payload_value));
  IF prior IS NULL THEN
    INSERT INTO public.billing_payment_webhooks (tenant_id,provider,event_id,signature,payload_sha256,payload)
    VALUES (tenant_value,provider_value,event_value,signature_value,payload_hash_value,payload_value) RETURNING * INTO result;
    PERFORM app.audit_billing_gateway_request(request_value,'billing.webhook_received','billing_payment_webhook',result.id);
  ELSE
    SELECT * INTO STRICT result FROM public.billing_payment_webhooks WHERE id=prior AND tenant_id=tenant_value;
  END IF;
  RETURN jsonb_build_object('id',result.id,'tenantId',result.tenant_id,'provider',result.provider,'eventId',result.event_id,'state',result.state,'duplicate',prior IS NOT NULL);
END $$;

CREATE FUNCTION app.settle_billing_gateway_payment(tenant_value uuid,invoice_value uuid,amount_value bigint,method_value text,
  provider_value text,provider_payment_value text,reference_value text,received_value date,recorded_value text,request_value uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE result uuid;
BEGIN
  IF recorded_value IS DISTINCT FROM session_user::text THEN RAISE EXCEPTION 'invalid gateway actor' USING ERRCODE='42501'; END IF;
  result:=app.claim_billing_gateway_request(tenant_value,provider_value,'settle',provider_payment_value,request_value,
    jsonb_build_array(invoice_value,amount_value,method_value,reference_value,received_value));
  IF result IS NOT NULL THEN RETURN; END IF;
  PERFORM app.settle_billing_payment(tenant_value,invoice_value,amount_value,method_value,reference_value,received_value,session_user,provider_value,provider_payment_value);
  SELECT id INTO STRICT result FROM public.billing_payments WHERE tenant_id=tenant_value AND provider=provider_value AND provider_payment_id=provider_payment_value;
  PERFORM app.audit_billing_gateway_request(request_value,'billing.gateway_payment_settled','billing_payment',result);
END $$;

CREATE FUNCTION app.refund_billing_payment(tenant_value uuid,payment_value uuid,amount_value bigint,provider_value text,
  provider_refund_value text,reason_value text,state_value text,request_value uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE payment public.billing_payments; refunded bigint; result uuid;
BEGIN
  result:=app.claim_billing_gateway_request(tenant_value,provider_value,'refund',provider_refund_value,request_value,
    jsonb_build_array(payment_value,amount_value,reason_value,state_value));
  IF result IS NOT NULL THEN RETURN result; END IF;
  SELECT * INTO STRICT payment FROM public.billing_payments WHERE id=payment_value AND tenant_id=tenant_value FOR UPDATE;
  IF payment.provider IS DISTINCT FROM provider_value THEN RAISE EXCEPTION 'payment provider mismatch' USING ERRCODE='22023'; END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO refunded FROM public.billing_payment_refunds WHERE tenant_id=tenant_value AND payment_id=payment_value AND state<>'FAILED';
  IF amount_value<=0 OR refunded+amount_value>payment.amount_minor THEN RAISE EXCEPTION 'invalid refund' USING ERRCODE='22023'; END IF;
  INSERT INTO public.billing_payment_refunds (tenant_id,payment_id,provider,provider_refund_id,amount_minor,reason,state)
  VALUES (tenant_value,payment_value,provider_value,provider_refund_value,amount_value,reason_value,state_value) RETURNING id INTO result;
  PERFORM app.audit_billing_gateway_request(request_value,'billing.payment_refunded','billing_payment_refund',result);
  RETURN result;
END $$;

REVOKE ALL ON public.billing_checkout_sessions,public.billing_payment_methods,public.billing_payment_webhooks,public.billing_payment_refunds,
  public.billing_gateway_grants,public.billing_gateway_requests FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client;
DO $$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['billing_checkout_json(public.billing_checkout_sessions)','create_billing_checkout_session(jsonb,uuid)',
    'transition_billing_checkout_session(uuid,text,bigint,uuid)','save_billing_payment_method(jsonb,uuid)','transition_billing_payment_method(uuid,text,bigint,uuid)',
    'claim_billing_gateway_request(uuid,text,text,text,uuid,jsonb)','audit_billing_gateway_request(uuid,text,text,uuid)',
    'record_billing_payment_webhook(uuid,text,text,text,text,jsonb,uuid)','settle_billing_gateway_payment(uuid,uuid,bigint,text,text,text,text,date,text,uuid)',
    'refund_billing_payment(uuid,uuid,bigint,text,text,text,text,uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app.%s FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client',signature);
    EXECUTE format('ALTER FUNCTION app.%s OWNER TO wasalx_billing_gateway_writer',signature);
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM wasalx_billing_gateway_writer;
GRANT EXECUTE ON FUNCTION app.create_billing_checkout_session(jsonb,uuid),app.transition_billing_checkout_session(uuid,text,bigint,uuid),
  app.save_billing_payment_method(jsonb,uuid),app.transition_billing_payment_method(uuid,text,bigint,uuid),
  app.record_billing_payment_webhook(uuid,text,text,text,text,jsonb,uuid),
  app.settle_billing_gateway_payment(uuid,uuid,bigint,text,text,text,text,date,text,uuid),
  app.refund_billing_payment(uuid,uuid,bigint,text,text,text,text,uuid) TO wasalx_billing_gateway_client;
