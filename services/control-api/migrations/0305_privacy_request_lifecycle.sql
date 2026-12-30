-- Extend the privacy request lifecycle without rewriting existing requests.
-- Existing rows retain their admission time and receive the default statutory
-- response window.  Future requests snapshot the tenant policy at admission.

ALTER TABLE public.retention_policies
  ADD COLUMN privacy_request_due_days integer NOT NULL DEFAULT 30
    CHECK (privacy_request_due_days BETWEEN 1 AND 90);

DO $$
DECLARE constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
      FROM pg_constraint con
     WHERE con.conrelid='public.privacy_requests'::regclass
       AND con.contype='c'
       AND (pg_get_constraintdef(con.oid) LIKE '%request_type%'
         OR pg_get_constraintdef(con.oid) LIKE '%disposition%')
  LOOP
    EXECUTE format('ALTER TABLE public.privacy_requests DROP CONSTRAINT %I',constraint_name);
  END LOOP;
  FOR constraint_name IN
    SELECT con.conname
      FROM pg_constraint con
     WHERE con.conrelid='public.privacy_jobs'::regclass
       AND con.contype='c'
       AND (pg_get_constraintdef(con.oid) LIKE '%job_type%'
         OR pg_get_constraintdef(con.oid) LIKE '%disposition%')
  LOOP
    EXECUTE format('ALTER TABLE public.privacy_jobs DROP CONSTRAINT %I',constraint_name);
  END LOOP;
END $$;

ALTER TABLE public.privacy_requests
  ADD COLUMN received_at timestamptz,
  ADD COLUMN due_days integer,
  ADD COLUMN due_day_source text,
  ADD COLUMN due_at timestamptz;

UPDATE public.privacy_requests
   SET received_at=COALESCE(received_at,created_at),
       due_days=COALESCE(due_days,30),
       due_day_source=COALESCE(due_day_source,'LEGACY_DEFAULT'),
       due_at=COALESCE(due_at,created_at+make_interval(days=>30));

ALTER TABLE public.privacy_requests
  ALTER COLUMN received_at SET DEFAULT now(),
  ALTER COLUMN received_at SET NOT NULL,
  -- Workspace-closure producers predate the lifecycle columns and intentionally
  -- insert the old column set. Defaults keep those durable producers valid while
  -- preserving a deterministic legacy statutory window until they are migrated.
  ALTER COLUMN due_days SET DEFAULT 30,
  ALTER COLUMN due_days SET NOT NULL,
  ALTER COLUMN due_day_source SET DEFAULT 'LEGACY_DEFAULT',
  ALTER COLUMN due_day_source SET NOT NULL,
  ALTER COLUMN due_at SET DEFAULT (now()+make_interval(days=>30)),
  ALTER COLUMN due_at SET NOT NULL,
  ADD CONSTRAINT privacy_requests_request_type_check CHECK (request_type IN ('EXPORT','DELETE','CORRECTION')),
  ADD CONSTRAINT privacy_requests_due_days_check CHECK (due_days BETWEEN 1 AND 3650),
  ADD CONSTRAINT privacy_requests_due_day_source_check CHECK (
    due_day_source IN ('TENANT_POLICY','LEGACY_DEFAULT','EXTENSION')
  ),
  ADD CONSTRAINT privacy_requests_due_at_check CHECK (due_at>=received_at),
  ADD CONSTRAINT privacy_requests_request_disposition_check CHECK (
    (request_type='EXPORT' AND disposition='EXPORT_ONLY' AND scope_type<>'ZAMMAD_USER')
    OR (request_type='DELETE' AND disposition='DELETE_TICKETS' AND scope_type<>'ZAMMAD_USER')
    OR (request_type='DELETE' AND disposition='ZAMMAD_USER_DATA_PRIVACY' AND scope_type='ZAMMAD_USER')
    OR (request_type='CORRECTION' AND disposition='CORRECTION')
  );

ALTER TABLE public.bot_flow_operations DROP CONSTRAINT IF EXISTS bot_flow_operations_action_check;
ALTER TABLE public.bot_flow_operations ADD CONSTRAINT bot_flow_operations_action_check CHECK (action IN (
  'CREATE','CLONE','ACTIVATE','ASSIGN','ASSIGNMENT_STATE','ASSIGNMENT_ATTRIBUTION','CONVERSATION_COMMAND',
  'ROUTING_CREATE','ROUTING_ACTIVATE','ROUTING_SYNC','ACTION_SAVE','GROUP_WORKSPACE_DEFAULTS','GROUP_WORKSPACE_CAPTURE',
  'GROUP_WORKSPACE_GRANT','GROUP_WORKSPACE_REVOKE','GROUP_BINDING_SAVE','GROUP_BINDING_TOGGLE','DELIVERY_RETRY','DELIVERY_STOP_RETRY',
  'WAHA_OUTBOUND_TENANT_CONTROL','WAHA_OUTBOUND_CONNECTION_POLICY','PRIVACY_REQUEST_RETRY','TICKET_EVENT_BIND',
  'PRIVACY_EXPORT_CREATE','PRIVACY_DELETE_CREATE','PRIVACY_HOLD_CREATE','PRIVACY_CORRECTION_CREATE','PRIVACY_REQUEST_EXTEND'
));

ALTER TABLE public.privacy_jobs
  ADD CONSTRAINT privacy_jobs_job_type_check CHECK (job_type IN ('RETENTION_SWEEP','EXPORT','DELETE','CORRECTION')),
  ADD CONSTRAINT privacy_jobs_disposition_check CHECK (
    disposition IN ('RETENTION_DELETE','EXPORT_ONLY','DELETE_TICKETS','ZAMMAD_USER_DATA_PRIVACY','CORRECTION')
  );

CREATE TABLE public.privacy_request_extensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  previous_due_at timestamptz NOT NULL,
  extended_due_at timestamptz NOT NULL,
  extension_days integer NOT NULL CHECK (extension_days BETWEEN 1 AND 30),
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
  operation_key text NOT NULL CHECK (
    length(operation_key) BETWEEN 1 AND 255 AND operation_key=btrim(operation_key)
    AND operation_key !~ '[[:cntrl:][:space:]]'
  ),
  extended_by uuid REFERENCES public.users(id),
  extended_by_operator text CHECK (extended_by_operator IS NULL OR length(extended_by_operator) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,operation_key),
  FOREIGN KEY (tenant_id,request_id) REFERENCES public.privacy_requests(tenant_id,id) ON DELETE CASCADE,
  CHECK (extended_due_at>previous_due_at),
  CHECK (num_nonnulls(extended_by,extended_by_operator)=1)
);

ALTER TABLE public.privacy_request_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_request_extensions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.privacy_request_extensions
  USING (tenant_id=app.current_tenant_id())
  WITH CHECK (tenant_id=app.current_tenant_id());

CREATE OR REPLACE FUNCTION app.guard_privacy_request_extension_append_only()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off AS $$
BEGIN
  RAISE EXCEPTION 'privacy request extension history is append-only' USING ERRCODE='55000';
END;
$$;
REVOKE ALL ON FUNCTION app.guard_privacy_request_extension_append_only() FROM PUBLIC;
CREATE TRIGGER privacy_request_extension_append_only
BEFORE UPDATE OR DELETE ON public.privacy_request_extensions
FOR EACH ROW EXECUTE FUNCTION app.guard_privacy_request_extension_append_only();

CREATE INDEX privacy_requests_due_idx
  ON public.privacy_requests (tenant_id,due_at,id)
  WHERE state NOT IN ('SUCCEEDED','FAILED_TERMINAL');
CREATE INDEX privacy_request_extensions_request_idx
  ON public.privacy_request_extensions (tenant_id,request_id,created_at DESC);

GRANT SELECT,INSERT ON public.privacy_request_extensions TO wasalx_app;
GRANT UPDATE (privacy_request_due_days) ON public.retention_policies TO wasalx_app;
