-- Only receipts admitted against a verified checkout are eligible. Legacy
-- inbox rows have no trusted session binding and remain unscheduled.
ALTER TABLE public.billing_payment_webhooks
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at timestamptz;
CREATE INDEX billing_gateway_due_idx ON public.billing_payment_webhooks
  (tenant_id,provider,next_attempt_at,id) WHERE state='RECEIVED' AND next_attempt_at IS NOT NULL;

GRANT UPDATE(attempts,next_attempt_at,state,processed_at,failure_code)
  ON public.billing_payment_webhooks TO wasalx_billing_gateway_writer;
GRANT SELECT(singleton,payment_provider) ON public.billing_settings TO wasalx_billing_gateway_writer;
GRANT CREATE ON SCHEMA app TO wasalx_billing_gateway_writer;

-- Check before contacting an adapter and again on admission and recovery.
CREATE FUNCTION app.require_billing_gateway(provider_value text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM public.billing_gateway_grants g
    JOIN public.billing_settings b ON b.singleton AND b.payment_provider=g.provider
    WHERE g.tenant_id=app.current_tenant_id() AND g.provider=provider_value
      AND g.login_role=(SELECT oid FROM pg_roles WHERE rolname=session_user) FOR SHARE OF g;
  IF NOT FOUND THEN RAISE EXCEPTION 'gateway disabled' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-subscription:'||app.current_tenant_id(),0));
END $$;

-- An invoice revision has one stable adapter key, even if the process dies
-- after creating the external session and before saving its response.
CREATE FUNCTION app.billing_checkout_quote(provider_value text,invoice_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE invoice public.billing_invoices; checkout public.billing_checkout_sessions; key_value text;
BEGIN
  PERFORM app.require_billing_gateway(provider_value);
  SELECT * INTO STRICT invoice FROM public.billing_invoices
    WHERE tenant_id=app.current_tenant_id() AND id=invoice_value AND state='OPEN' FOR SHARE;
  key_value:=invoice.id::text||':'||invoice.revision;
  SELECT * INTO checkout FROM public.billing_checkout_sessions
    WHERE tenant_id=invoice.tenant_id AND idempotency_key=key_value;
  IF FOUND AND (checkout.provider<>provider_value OR checkout.invoice_id<>invoice.id OR checkout.state<>'PENDING'
    OR checkout.amount_minor<>invoice.total_minor-invoice.paid_minor OR checkout.currency<>invoice.currency
    OR checkout.expires_at<=now()) THEN
    RAISE EXCEPTION 'checkout unavailable' USING ERRCODE='22023';
  END IF;
  RETURN jsonb_build_object('input',jsonb_build_object('tenantId',invoice.tenant_id,'invoiceId',invoice.id,
    'amountMinor',invoice.total_minor-invoice.paid_minor,'currency',invoice.currency,'idempotencyKey',key_value),
    'session',CASE WHEN checkout.id IS NOT NULL THEN app.billing_checkout_json(checkout) END);
END $$;

CREATE FUNCTION app.match_billing_checkout(provider_value text,event_value jsonb)
RETURNS public.billing_checkout_sessions LANGUAGE plpgsql AS $$
DECLARE checkout public.billing_checkout_sessions;
BEGIN
  SELECT s.* INTO checkout FROM public.billing_checkout_sessions s
    JOIN public.billing_invoices i ON (i.tenant_id,i.id)=(s.tenant_id,s.invoice_id)
    WHERE s.tenant_id=app.current_tenant_id() AND s.provider=provider_value
      AND s.provider_session_id=event_value->>'providerSessionId' AND s.state='PENDING'
      AND s.invoice_id=(event_value->>'invoiceId')::uuid AND s.amount_minor=(event_value->>'amountMinor')::bigint
      AND s.currency=event_value->>'currency' AND event_value->>'kind'='PAYMENT_SETTLED'
      AND i.state='OPEN' AND i.currency=s.currency AND i.total_minor-i.paid_minor=s.amount_minor
      AND (event_value->>'occurredAt')::timestamptz>=i.issued_at
      AND (s.expires_at IS NULL OR (event_value->>'occurredAt')::timestamptz<=s.expires_at)
    FOR UPDATE OF i,s;
  IF NOT FOUND THEN RAISE EXCEPTION 'checkout mismatch' USING ERRCODE='22023'; END IF;
  RETURN checkout;
END $$;

CREATE FUNCTION app.enqueue_billing_payment(provider_value text,signature_hash text,body_hash text,event_value jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE receipt jsonb; request_value uuid;
BEGIN
  PERFORM app.require_billing_gateway(provider_value);
  -- A retry must not grow the request ledger. 0306 also checks the full
  -- request hash, tenant, login and globally unique provider event ID.
  request_value:=substr(encode(sha256(convert_to(jsonb_build_array('receipt',provider_value,event_value->>'eventId')::text,'UTF8')),'hex'),1,32)::uuid;
  receipt:=app.record_billing_payment_webhook(app.current_tenant_id(),provider_value,event_value->>'eventId',
    signature_hash,body_hash,event_value,request_value);
  IF (receipt->>'duplicate')::boolean THEN RETURN false; END IF;
  PERFORM app.match_billing_checkout(provider_value,event_value);
  UPDATE public.billing_payment_webhooks SET next_attempt_at=now() WHERE id=(receipt->>'id')::uuid;
  RETURN true;
END $$;

-- One transaction per receipt. A worker crash releases the row lock and
-- rolls back the entire attempt, including the invoice and both audits.
CREATE FUNCTION app.consume_billing_payment(provider_value text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app,pg_temp SET row_security=on AS $$
DECLARE receipt public.billing_payment_webhooks; checkout public.billing_checkout_sessions;
  event_value jsonb; outcome text:='PROCESSED'; request_value uuid;
BEGIN
  PERFORM app.require_billing_gateway(provider_value);
  SELECT * INTO receipt FROM public.billing_payment_webhooks
    WHERE tenant_id=app.current_tenant_id() AND provider=provider_value
      AND state='RECEIVED' AND next_attempt_at<=now()
    ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  event_value:=receipt.payload;
  BEGIN
    checkout:=app.match_billing_checkout(provider_value,event_value);
    PERFORM app.settle_billing_gateway_payment(receipt.tenant_id,checkout.invoice_id,checkout.amount_minor,
      event_value->>'method',provider_value,event_value->>'providerPaymentId','',
      ((event_value->>'occurredAt')::timestamptz AT TIME ZONE 'UTC')::date,session_user,gen_random_uuid());
    -- 0306 can return a prior result for the same provider payment.
    -- A historical partial payment must never complete a fresh checkout.
    IF NOT EXISTS (SELECT FROM public.billing_invoices WHERE tenant_id=receipt.tenant_id
                    AND id=checkout.invoice_id AND state='PAID') THEN
      RAISE EXCEPTION 'payment already applied' USING ERRCODE='22023';
    END IF;
    PERFORM app.transition_billing_checkout_session(checkout.id,'COMPLETED',checkout.revision,gen_random_uuid());
  EXCEPTION
    WHEN data_exception OR integrity_constraint_violation THEN outcome:='FAILED';
    WHEN OTHERS THEN outcome:=CASE WHEN receipt.attempts>=2 THEN 'FAILED' ELSE 'RECEIVED' END;
  END;
  UPDATE public.billing_payment_webhooks SET state=outcome,attempts=attempts+1,
    next_attempt_at=CASE WHEN outcome='RECEIVED' THEN clock_timestamp()+interval '1 minute'*(attempts+1) END,
    failure_code=CASE WHEN outcome='FAILED' THEN 'SETTLEMENT_FAILED' WHEN outcome='RECEIVED' THEN 'RETRY' END,
    processed_at=CASE WHEN outcome<>'RECEIVED' THEN now() END WHERE id=receipt.id;
  IF outcome='FAILED' THEN
    request_value:=gen_random_uuid();
    PERFORM app.claim_billing_gateway_request(receipt.tenant_id,provider_value,'settlement_failed',
      receipt.id::text,request_value,'{}'::jsonb);
    PERFORM app.audit_billing_gateway_request(request_value,'billing.settlement_failed','billing_payment_webhook',receipt.id);
  END IF;
  RETURN outcome;
END $$;

DO $$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['require_billing_gateway(text)','billing_checkout_quote(text,uuid)',
    'match_billing_checkout(text,jsonb)','enqueue_billing_payment(text,text,text,jsonb)','consume_billing_payment(text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app.%s FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker,wasalx_platform_operations_client',signature);
    EXECUTE format('ALTER FUNCTION app.%s OWNER TO wasalx_billing_gateway_writer',signature);
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM wasalx_billing_gateway_writer;
GRANT EXECUTE ON FUNCTION app.billing_checkout_quote(text,uuid),app.enqueue_billing_payment(text,text,text,jsonb),
  app.consume_billing_payment(text) TO wasalx_billing_gateway_client;
