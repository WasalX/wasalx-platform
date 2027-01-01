-- ZATCA Phase 2 evidence is platform-scoped and append-only. Production activation
-- requires a successful synthetic run recorded here before any live submission.
CREATE TABLE public.billing_zatca_conformance_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment text NOT NULL CHECK (environment IN ('SIMULATION','PRODUCTION')),
  fixture_version text NOT NULL CHECK (fixture_version='zatca-phase2-conformance-v1'),
  fixture_hash text NOT NULL CHECK (fixture_hash='400cf62137514d643b3f0440147c4f3ac8f7b8e1c2ab9ef0ec387abb65b0a517'),
  checks jsonb NOT NULL CHECK (
    checks @> '{"ubl":true,"tlv":true,"pih":true,"signature":true}'::jsonb
  ),
  verified_at timestamptz NOT NULL DEFAULT now(),
  operator_subject text NOT NULL CHECK (length(operator_subject) BETWEEN 1 AND 255),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 255)
);
CREATE INDEX billing_zatca_conformance_latest_idx
  ON public.billing_zatca_conformance_evidence (verified_at DESC);
REVOKE ALL ON public.billing_zatca_conformance_evidence FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;

CREATE OR REPLACE FUNCTION app.operator_billing_zatca() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE result jsonb; expiry timestamptz; certificate_state text;
  evidence_verified_at timestamptz; evidence_fixture_hash text; evidence_checks jsonb;
BEGIN
  SELECT z.certificate_expires_at INTO expiry FROM public.billing_zatca z;
  certificate_state:=CASE
    WHEN expiry IS NULL THEN 'MISSING'
    WHEN expiry<=now() THEN 'EXPIRED'
    WHEN expiry<=now()+interval '7 days' THEN 'EXPIRING'
    ELSE 'VALID' END;
  SELECT e.verified_at,e.fixture_hash,e.checks
    INTO evidence_verified_at,evidence_fixture_hash,evidence_checks
    FROM public.billing_zatca_conformance_evidence e ORDER BY e.verified_at DESC LIMIT 1;
  IF expiry IS NOT NULL AND expiry<=now()+interval '30 days' THEN
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    SELECT 'system','billing.zatca_certificate_expiring','billing_settings','platform',
      jsonb_build_object('certificate_expires_at',expiry,'certificate_status',certificate_state),'zatca-expiry-alert'
    WHERE NOT EXISTS (
      SELECT 1 FROM public.platform_operations_audit_events a
       WHERE a.action='billing.zatca_certificate_expiring' AND a.target_id='platform'
         AND a.created_at>now()-interval '1 day');
  END IF;
  SELECT jsonb_build_object('environment',z.environment,'branch',z.branch,'industry',z.industry,'startedAt',z.started_at,
    'certificateExpiresAt',z.certificate_expires_at,'certificateStatus',certificate_state,'version',z.version,
    'conformanceVerifiedAt',evidence_verified_at,'conformanceFixtureHash',evidence_fixture_hash,
    'conformanceChecks',evidence_checks,
    'cleared',(SELECT count(*) FROM public.billing_zatca_documents d WHERE d.environment=z.environment AND d.state='CLEARED'),
    'waiting',(SELECT count(*) FROM app.billing_zatca_queue() q)
      +(SELECT count(*) FROM public.billing_zatca_documents d WHERE d.environment=z.environment AND d.state='SIGNED'),
    'delayed',(SELECT d.messages->0->>'code' FROM public.billing_zatca_documents d WHERE d.environment=z.environment AND d.state='SIGNED' AND d.attempts>0 LIMIT 1),
    'rejected',COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
      SELECT d.id,d.kind,d.invoice_id AS "invoiceId",d.tenant_id AS "tenantId",t.name AS "tenantName",
        COALESCE(n.credit_note_number,i.invoice_number) AS number,d.messages
      FROM public.billing_zatca_documents d JOIN public.tenants t ON t.id=d.tenant_id
      JOIN public.billing_invoices i ON i.tenant_id=d.tenant_id AND i.id=d.invoice_id
      LEFT JOIN public.billing_credit_notes n ON n.tenant_id=d.tenant_id AND n.id=d.document_id
      WHERE d.environment=z.environment AND d.state='REJECTED' ORDER BY d.updated_at DESC LIMIT 50) r),'[]'::jsonb))
    INTO result FROM public.billing_zatca z;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.operator_connect_zatca(input jsonb,actor_subject text,audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE previous public.billing_zatca;environment_value text:=input->>'environment';
BEGIN
  SELECT * INTO STRICT previous FROM public.billing_zatca FOR UPDATE;
  IF previous.version<>(input->>'expectedVersion')::bigint THEN RAISE EXCEPTION 'connection changed' USING ERRCODE='40001'; END IF;
  IF environment_value<>'OFF' AND (
    input->>'conformanceFixtureVersion' IS DISTINCT FROM 'zatca-phase2-conformance-v1' OR
    input->>'conformanceFixtureHash' IS DISTINCT FROM '400cf62137514d643b3f0440147c4f3ac8f7b8e1c2ab9ef0ec387abb65b0a517' OR
    NOT (COALESCE(input->'conformanceChecks','{}'::jsonb) @> '{"ubl":true,"tlv":true,"pih":true,"signature":true}'::jsonb)
  ) THEN
    RAISE EXCEPTION 'ZATCA conformance evidence is incomplete' USING ERRCODE='WX002';
  END IF;
  IF environment_value='PRODUCTION' AND NOT EXISTS (
    SELECT 1 FROM public.billing_zatca_conformance_evidence e
    WHERE e.verified_at IS NOT NULL
      AND e.fixture_version=input->>'conformanceFixtureVersion'
      AND e.fixture_hash=input->>'conformanceFixtureHash'
      AND e.checks=input->'conformanceChecks'
    ORDER BY e.verified_at DESC LIMIT 1
  ) THEN
    RAISE EXCEPTION 'ZATCA production activation requires current conformance evidence' USING ERRCODE='WX001';
  END IF;
  UPDATE public.billing_zatca_documents SET state='REPLACED',updated_at=now() WHERE state='SIGNED';
  UPDATE public.billing_zatca SET environment=environment_value,branch=COALESCE(input->>'branch',branch),industry=COALESCE(input->>'industry',industry),
    connection_id=(input->>'connectionId')::uuid,secret_reference=input->>'secretReference',
    started_at=CASE WHEN environment_value='OFF' THEN NULL WHEN previous.environment=environment_value THEN previous.started_at ELSE now() END,
    certificate_expires_at=(input->>'certificateExpiresAt')::timestamptz,last_counter=0,last_hash=NULL,
    lease_token=NULL,lease_until=NULL,version=version+1,updated_at=now();
  IF environment_value<>'OFF' THEN
    INSERT INTO public.billing_zatca_conformance_evidence(environment,fixture_version,fixture_hash,checks,operator_subject,request_id)
    VALUES(environment_value,input->>'conformanceFixtureVersion',input->>'conformanceFixtureHash',input->'conformanceChecks',actor_subject,audit_request_id);
  END IF;
  INSERT INTO public.platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,CASE environment_value WHEN 'OFF' THEN 'billing.zatca_disconnected' ELSE 'billing.zatca_connected' END,
    'billing_settings','platform',jsonb_build_object('environment',environment_value,'previous_environment',previous.environment,
      'conformance_required',environment_value='PRODUCTION'),audit_request_id);
  RETURN app.operator_billing_zatca()||jsonb_build_object('previousSecretReference',previous.secret_reference);
END $$;

CREATE OR REPLACE FUNCTION app.claim_billing_zatca() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE z public.billing_zatca;attempt public.billing_zatca_documents;next_document record;
BEGIN
  UPDATE public.billing_zatca SET lease_token=gen_random_uuid(),lease_until=now()+interval '2 minutes'
   WHERE environment<>'OFF' AND (lease_until IS NULL OR lease_until<=now()) RETURNING * INTO z;
  IF z.lease_token IS NULL THEN RETURN '{"document":null}'::jsonb; END IF;
  IF z.environment='PRODUCTION' AND NOT EXISTS (
    SELECT 1 FROM public.billing_zatca_conformance_evidence e
    WHERE e.verified_at IS NOT NULL
      AND e.fixture_version='zatca-phase2-conformance-v1'
      AND e.fixture_hash='400cf62137514d643b3f0440147c4f3ac8f7b8e1c2ab9ef0ec387abb65b0a517'
      AND e.checks @> '{"ubl":true,"tlv":true,"pih":true,"signature":true}'::jsonb
    ORDER BY e.verified_at DESC LIMIT 1
  ) THEN
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    SELECT 'system','billing.zatca_submission_blocked_conformance','billing_settings','platform','{}'::jsonb,'zatca-conformance-block'
    WHERE NOT EXISTS (SELECT 1 FROM public.platform_operations_audit_events a
      WHERE a.action='billing.zatca_submission_blocked_conformance' AND a.target_id='platform'
        AND a.created_at>now()-interval '1 day');
    UPDATE public.billing_zatca SET lease_token=NULL,lease_until=NULL;
    RETURN '{"document":null}'::jsonb;
  END IF;
  IF z.certificate_expires_at IS NOT NULL AND z.certificate_expires_at<=now()+interval '30 days' THEN
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    SELECT 'system','billing.zatca_certificate_expiring','billing_settings','platform',
      jsonb_build_object('certificate_expires_at',z.certificate_expires_at),'zatca-expiry-alert'
    WHERE NOT EXISTS (SELECT 1 FROM public.platform_operations_audit_events a
      WHERE a.action='billing.zatca_certificate_expiring' AND a.target_id='platform'
        AND a.created_at>now()-interval '1 day');
  END IF;
  IF z.environment='PRODUCTION' AND (z.certificate_expires_at IS NULL OR z.certificate_expires_at<=now()+interval '7 days') THEN
    INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    SELECT 'system','billing.zatca_submission_blocked_certificate_expiry','billing_settings','platform',
      jsonb_build_object('certificate_expires_at',z.certificate_expires_at),'zatca-expiry-block'
    WHERE NOT EXISTS (SELECT 1 FROM public.platform_operations_audit_events a
      WHERE a.action='billing.zatca_submission_blocked_certificate_expiry' AND a.target_id='platform'
        AND a.created_at>now()-interval '1 day');
    UPDATE public.billing_zatca SET lease_token=NULL,lease_until=NULL;
    RETURN '{"document":null}'::jsonb;
  END IF;
  SELECT * INTO attempt FROM public.billing_zatca_documents WHERE connection_id=z.connection_id AND state='SIGNED';
  IF attempt.id IS NULL THEN SELECT * INTO next_document FROM app.billing_zatca_queue() ORDER BY issued_at,document_id LIMIT 1; END IF;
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

REVOKE ALL ON FUNCTION app.operator_billing_zatca(),app.operator_connect_zatca(jsonb,text,text),app.claim_billing_zatca()
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.operator_billing_zatca(),app.operator_connect_zatca(jsonb,text,text),app.claim_billing_zatca()
  TO wasalx_platform_operations_client;
