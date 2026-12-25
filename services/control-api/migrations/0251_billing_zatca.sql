-- The connection to ZATCA, Saudi Arabia's tax authority. It is off until an operator connects
-- it. From then on every invoice and credit note is signed, sent in one unbroken chain and
-- cleared before anyone can download it.
CREATE TABLE public.billing_zatca (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  environment text NOT NULL DEFAULT 'OFF' CHECK (environment IN ('OFF','SIMULATION','PRODUCTION')),
  branch text NOT NULL DEFAULT 'Main' CHECK (length(branch) BETWEEN 1 AND 64 AND branch !~ '[[:cntrl:]]'),
  industry text NOT NULL DEFAULT 'Software' CHECK (length(industry) BETWEEN 1 AND 64 AND industry !~ '[[:cntrl:]]'),
  -- The key, certificate and password live in the secret store under this reference.
  connection_id uuid,
  secret_reference text CHECK (secret_reference ~ '^secret://platform/zatca/[0-9a-f-]{36}$'),
  -- Documents issued from this moment on are sent.
  started_at timestamptz,
  certificate_expires_at timestamptz,
  last_counter bigint NOT NULL DEFAULT 0 CHECK (last_counter>=0),
  last_hash text,
  lease_token uuid,
  lease_until timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((environment='OFF')=(secret_reference IS NULL)),
  CHECK ((environment='OFF')=(connection_id IS NULL)),
  CHECK ((environment='OFF')=(started_at IS NULL))
);
INSERT INTO public.billing_zatca DEFAULT VALUES;

-- Each attempt to register a document. A signed file keeps its place in the chain whatever
-- the answer, so an attempt is never edited into another one.
CREATE TABLE public.billing_zatca_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  -- Kept and deleted with the invoice, after its retention time.
  invoice_id uuid NOT NULL,
  document_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('invoice','credit-note')),
  environment text NOT NULL CHECK (environment IN ('SIMULATION','PRODUCTION')),
  connection_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('SIGNED','CLEARED','REJECTED','REPLACED')),
  -- Null when a file could not be made at all.
  counter bigint CHECK (counter>0),
  hash text,
  -- The signed file, then the one ZATCA returns when it clears it.
  xml text,
  qr text,
  messages jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(messages)='array'),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state NOT IN ('SIGNED','CLEARED') OR (counter IS NOT NULL AND hash IS NOT NULL AND xml IS NOT NULL)),
  UNIQUE (connection_id,counter),
  FOREIGN KEY (tenant_id,invoice_id) REFERENCES public.billing_invoices(tenant_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX billing_zatca_documents_current_idx ON public.billing_zatca_documents (environment,document_id) WHERE state<>'REPLACED';
CREATE INDEX billing_zatca_documents_invoice_idx ON public.billing_zatca_documents (tenant_id,invoice_id);
CREATE INDEX billing_zatca_documents_rejected_idx ON public.billing_zatca_documents (updated_at DESC) WHERE state='REJECTED';
ALTER TABLE public.billing_zatca_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_zatca_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.billing_zatca_documents
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
CREATE INDEX billing_credit_notes_issued_idx ON public.billing_credit_notes (issued_at);

-- Where a document stands with ZATCA itself; null when it does not have to be there.
CREATE FUNCTION app.billing_zatca_state(document_value uuid,issued_value timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT COALESCE(
    (SELECT jsonb_build_object('state',CASE state WHEN 'SIGNED' THEN 'QUEUED' ELSE state END,'qr',CASE WHEN state='CLEARED' THEN qr END)
      FROM public.billing_zatca_documents WHERE environment='PRODUCTION' AND document_id=document_value AND state<>'REPLACED'),
    (SELECT '{"state":"QUEUED","qr":null}'::jsonb FROM public.billing_zatca
      WHERE environment='PRODUCTION' AND issued_value>=started_at))
$$;

-- The invoice as before, with where it stands with ZATCA.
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
  FROM public.billing_plan_versions v WHERE v.id=invoice.plan_version_id
$$;

CREATE FUNCTION app.tenant_billing_zatca_xml(document_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object('xml',(SELECT xml FROM public.billing_zatca_documents
    WHERE tenant_id=app.current_tenant_id() AND environment='PRODUCTION' AND document_id=document_value AND state='CLEARED'))
$$;
CREATE FUNCTION app.operator_billing_zatca_xml(document_value uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object('xml',(SELECT xml FROM public.billing_zatca_documents
    WHERE environment='PRODUCTION' AND document_id=document_value AND state='CLEARED'))
$$;

-- What still has to be sent, oldest first. A credit note for an invoice that ZATCA refused is
-- left out, because that invoice never counted as issued.
CREATE FUNCTION app.billing_zatca_queue() RETURNS TABLE (tenant_id uuid,invoice_id uuid,document_id uuid,kind text,issued_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT q.* FROM public.billing_zatca z CROSS JOIN LATERAL (
    SELECT i.tenant_id,i.id AS invoice_id,i.id AS document_id,'invoice' AS kind,i.issued_at FROM public.billing_invoices i WHERE i.issued_at>=z.started_at
    UNION ALL
    SELECT n.tenant_id,n.invoice_id,n.id,'credit-note',n.issued_at FROM public.billing_credit_notes n WHERE n.issued_at>=z.started_at
      AND NOT EXISTS (SELECT 1 FROM public.billing_zatca_documents d
        WHERE d.environment=z.environment AND d.document_id=n.invoice_id AND d.state='REJECTED')
  ) q
  WHERE z.environment<>'OFF' AND NOT EXISTS (SELECT 1 FROM public.billing_zatca_documents d
    WHERE d.environment=z.environment AND d.document_id=q.document_id AND d.state<>'REPLACED')
$$;

CREATE FUNCTION app.operator_billing_zatca() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT jsonb_build_object('environment',z.environment,'branch',z.branch,'industry',z.industry,'startedAt',z.started_at,
    'certificateExpiresAt',z.certificate_expires_at,'version',z.version,
    'cleared',(SELECT count(*) FROM public.billing_zatca_documents d WHERE d.environment=z.environment AND d.state='CLEARED'),
    'waiting',(SELECT count(*) FROM app.billing_zatca_queue() q)
      +(SELECT count(*) FROM public.billing_zatca_documents d WHERE d.environment=z.environment AND d.state='SIGNED'),
    -- The last answer while a file is still being sent, such as ZATCA being unavailable.
    'delayed',(SELECT d.messages->0->>'code' FROM public.billing_zatca_documents d WHERE d.environment=z.environment AND d.state='SIGNED' AND d.attempts>0 LIMIT 1),
    'rejected',COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
      SELECT d.id,d.kind,d.invoice_id AS "invoiceId",d.tenant_id AS "tenantId",t.name AS "tenantName",
        COALESCE(n.credit_note_number,i.invoice_number) AS number,d.messages
      FROM public.billing_zatca_documents d JOIN public.tenants t ON t.id=d.tenant_id
      JOIN public.billing_invoices i ON i.tenant_id=d.tenant_id AND i.id=d.invoice_id
      LEFT JOIN public.billing_credit_notes n ON n.tenant_id=d.tenant_id AND n.id=d.document_id
      WHERE d.environment=z.environment AND d.state='REJECTED' ORDER BY d.updated_at DESC LIMIT 50) r),'[]'::jsonb))
  FROM public.billing_zatca z
$$;

CREATE FUNCTION app.operator_connect_zatca(input jsonb,actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE previous public.billing_zatca;environment_value text:=input->>'environment';
BEGIN
  SELECT * INTO STRICT previous FROM public.billing_zatca FOR UPDATE;
  IF previous.version<>(input->>'expectedVersion')::bigint THEN RAISE EXCEPTION 'connection changed' USING ERRCODE='40001'; END IF;
  -- What the old certificate signed and nobody answered is signed again with the new one.
  UPDATE public.billing_zatca_documents SET state='REPLACED',updated_at=now() WHERE state='SIGNED';
  UPDATE public.billing_zatca SET environment=environment_value,branch=COALESCE(input->>'branch',branch),industry=COALESCE(input->>'industry',industry),
    connection_id=(input->>'connectionId')::uuid,secret_reference=input->>'secretReference',
    started_at=CASE WHEN environment_value='OFF' THEN NULL WHEN previous.environment=environment_value THEN previous.started_at ELSE now() END,
    certificate_expires_at=(input->>'certificateExpiresAt')::timestamptz,last_counter=0,last_hash=NULL,
    lease_token=NULL,lease_until=NULL,version=version+1,updated_at=now();
  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,CASE environment_value WHEN 'OFF' THEN 'billing.zatca_disconnected' ELSE 'billing.zatca_connected' END,
    'billing_settings','platform',jsonb_build_object('environment',environment_value,'previous_environment',previous.environment),audit_request_id);
  RETURN app.operator_billing_zatca()||jsonb_build_object('previousSecretReference',previous.secret_reference);
END $$;

CREATE FUNCTION app.operator_resend_zatca(attempt_value uuid,actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE attempt public.billing_zatca_documents;
BEGIN
  UPDATE public.billing_zatca_documents SET state='REPLACED',updated_at=now() WHERE id=attempt_value AND state='REJECTED' RETURNING * INTO attempt;
  IF attempt.id IS NULL THEN RAISE EXCEPTION 'document changed' USING ERRCODE='40001'; END IF;
  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,'billing.zatca_resent','billing_invoice',attempt.invoice_id::text,
    jsonb_build_object('tenant_id',attempt.tenant_id,'kind',attempt.kind),audit_request_id);
  RETURN app.operator_billing_zatca();
END $$;

-- Hands the next document to one sender at a time, because the chain has one order. A file
-- that was signed but not answered is sent again before anything new is signed.
CREATE FUNCTION app.claim_billing_zatca() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE z public.billing_zatca;attempt public.billing_zatca_documents;next_document record;
BEGIN
  UPDATE public.billing_zatca SET lease_token=gen_random_uuid(),lease_until=now()+interval '2 minutes'
   WHERE environment<>'OFF' AND (lease_until IS NULL OR lease_until<=now()) RETURNING * INTO z;
  IF z.lease_token IS NULL THEN RETURN '{"document":null}'::jsonb; END IF;
  SELECT * INTO attempt FROM public.billing_zatca_documents WHERE connection_id=z.connection_id AND state='SIGNED';
  IF attempt.id IS NULL THEN
    SELECT * INTO next_document FROM app.billing_zatca_queue() ORDER BY issued_at,document_id LIMIT 1;
  END IF;
  IF COALESCE(attempt.invoice_id,next_document.invoice_id) IS NULL OR attempt.available_at>now() THEN
    UPDATE public.billing_zatca SET lease_token=NULL,lease_until=NULL;
    RETURN '{"document":null}'::jsonb;
  END IF;
  RETURN jsonb_build_object('lease',z.lease_token,'environment',z.environment,'secretReference',z.secret_reference,
    'counter',z.last_counter+1,'previousHash',z.last_hash,
    'attempt',CASE WHEN attempt.id IS NOT NULL THEN jsonb_build_object('id',attempt.id,'xml',attempt.xml,'hash',attempt.hash) END,
    'document',jsonb_build_object('id',COALESCE(attempt.document_id,next_document.document_id),'kind',COALESCE(attempt.kind,next_document.kind),
      'invoice',(SELECT app.billing_invoice_json(i) FROM public.billing_invoices i WHERE i.id=COALESCE(attempt.invoice_id,next_document.invoice_id))));
END $$;

-- Keeps a signed file before it is sent, so a crash never signs it twice. Without a file it
-- records why none could be made.
CREATE FUNCTION app.save_billing_zatca(lease_value uuid,input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE z public.billing_zatca;result uuid;signed boolean:=input->>'xml' IS NOT NULL;
BEGIN
  SELECT * INTO z FROM public.billing_zatca WHERE lease_token=lease_value AND lease_until>now() FOR UPDATE;
  IF z.lease_token IS NULL THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='40001'; END IF;
  INSERT INTO public.billing_zatca_documents (tenant_id,invoice_id,document_id,kind,environment,connection_id,state,counter,hash,xml,messages)
  VALUES ((input->>'tenantId')::uuid,(input->>'invoiceId')::uuid,(input->>'documentId')::uuid,input->>'kind',z.environment,z.connection_id,
    CASE WHEN signed THEN 'SIGNED' ELSE 'REJECTED' END,CASE WHEN signed THEN z.last_counter+1 END,input->>'hash',input->>'xml',
    COALESCE(input->'messages','[]'::jsonb)) RETURNING id INTO result;
  IF signed THEN UPDATE public.billing_zatca SET last_counter=last_counter+1,last_hash=input->>'hash';
  ELSE UPDATE public.billing_zatca SET lease_token=NULL,lease_until=NULL; END IF;
  RETURN jsonb_build_object('id',result);
END $$;

CREATE FUNCTION app.finish_billing_zatca(lease_value uuid,attempt_value uuid,input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  PERFORM 1 FROM public.billing_zatca WHERE lease_token=lease_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'lease lost' USING ERRCODE='40001'; END IF;
  UPDATE public.billing_zatca_documents SET state=CASE input->>'state' WHEN 'RETRY' THEN 'SIGNED' ELSE input->>'state' END,
    xml=COALESCE(input->>'xml',xml),qr=input->>'qr',messages=COALESCE(input->'messages','[]'::jsonb),attempts=attempts+1,
    -- One minute, then longer each time, up to an hour.
    available_at=now()+LEAST(interval '1 minute'*power(2,LEAST(attempts,6)),interval '1 hour'),updated_at=now()
   WHERE id=attempt_value AND state='SIGNED';
  IF NOT FOUND THEN RAISE EXCEPTION 'document changed' USING ERRCODE='40001'; END IF;
  UPDATE public.billing_zatca SET lease_token=NULL,lease_until=NULL;
  RETURN jsonb_build_object('id',attempt_value);
END $$;

REVOKE ALL ON public.billing_zatca,public.billing_zatca_documents FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
REVOKE ALL ON FUNCTION app.billing_zatca_state(uuid,timestamptz),app.billing_zatca_queue(),app.tenant_billing_zatca_xml(uuid),
  app.operator_billing_zatca_xml(uuid),app.operator_billing_zatca(),app.operator_connect_zatca(jsonb,text,text),app.operator_resend_zatca(uuid,text,text),
  app.claim_billing_zatca(),app.save_billing_zatca(uuid,jsonb),app.finish_billing_zatca(uuid,uuid,jsonb)
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.tenant_billing_zatca_xml(uuid) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.operator_billing_zatca_xml(uuid),app.operator_billing_zatca(),app.operator_connect_zatca(jsonb,text,text),
  app.operator_resend_zatca(uuid,text,text),app.claim_billing_zatca(),app.save_billing_zatca(uuid,jsonb),app.finish_billing_zatca(uuid,uuid,jsonb)
  TO wasalx_platform_operations_client;
