-- Signed outgoing webhooks. Events hold record IDs and states only, never message
-- text, names or phone numbers; the receiver reads details through the API.
CREATE TABLE webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  url text NOT NULL CHECK (length(url) BETWEEN 12 AND 2000 AND url ~ '^https://[^[:space:]]+$'),
  description text NOT NULL DEFAULT '' CHECK (length(description)<=200 AND description !~ '[[:cntrl:]]'),
  event_types text[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 50),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','PAUSED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures>=0),
  last_success_at timestamptz,
  last_failure_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id)
);
CREATE TRIGGER tenant_actor_membership_guard BEFORE INSERT OR UPDATE OF created_by ON webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');
CREATE TABLE webhook_signing_secrets (
  id uuid PRIMARY KEY,
  -- The stored secret must be deleted from the secret manager before the row goes.
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  -- No foreign key: a deleted endpoint leaves the row as the instruction to delete the secret.
  endpoint_id uuid NOT NULL,
  secret_reference text NOT NULL UNIQUE,
  -- Set when replaced. Until then both secrets sign, so receivers can switch without a gap.
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (secret_reference='secret://tenants/'||tenant_id||'/webhook-endpoints/'||endpoint_id||'/'||id)
);
CREATE INDEX webhook_signing_secrets_endpoint_idx ON webhook_signing_secrets (tenant_id,endpoint_id);
CREATE INDEX webhook_signing_secrets_expiry_idx ON webhook_signing_secrets (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 100),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text)<=16384),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','SENDING','SUCCEEDED','FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_expires_at timestamptz,
  response_status integer CHECK (response_status BETWEEN 100 AND 599),
  error_code text CHECK (error_code ~ '^[A-Z_]{1,60}$'),
  duration_ms integer CHECK (duration_ms>=0),
  last_attempt_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,endpoint_id) REFERENCES webhook_endpoints(tenant_id,id) ON DELETE CASCADE,
  CHECK ((state='SENDING')=(lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((state IN ('SUCCEEDED','FAILED'))=(completed_at IS NOT NULL))
);
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (tenant_id,endpoint_id,created_at DESC,id DESC);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (tenant_id,available_at) WHERE state IN ('PENDING','SENDING');
CREATE INDEX webhook_deliveries_retention_idx ON webhook_deliveries (completed_at) WHERE completed_at IS NOT NULL;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['webhook_endpoints','webhook_signing_secrets','webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',table_name);
    EXECUTE format('REVOKE ALL ON %I FROM wasalx_app',table_name);
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON webhook_endpoints TO wasalx_app;
GRANT SELECT,INSERT ON webhook_signing_secrets TO wasalx_app;
GRANT UPDATE (expires_at) ON webhook_signing_secrets TO wasalx_app;
GRANT SELECT,INSERT ON webhook_deliveries TO wasalx_app;
GRANT UPDATE (state,attempts,available_at,completed_at) ON webhook_deliveries TO wasalx_app;
GRANT SELECT ON webhook_endpoints,webhook_signing_secrets TO wasalx_connector_worker;
GRANT UPDATE (consecutive_failures,last_success_at,last_failure_at) ON webhook_endpoints TO wasalx_connector_worker;
GRANT SELECT,DELETE ON webhook_deliveries TO wasalx_connector_worker;
GRANT UPDATE (state,attempts,available_at,lease_id,lease_expires_at,response_status,error_code,duration_ms,last_attempt_at,completed_at)
  ON webhook_deliveries TO wasalx_connector_worker;
GRANT SELECT (id,tenant_id,event_types,state) ON webhook_endpoints TO wasalx_developer_executor;
GRANT SELECT (tenant_id,endpoint_id,state,available_at,lease_expires_at,completed_at),
  INSERT (tenant_id,endpoint_id,event_id,event_type,payload) ON webhook_deliveries TO wasalx_developer_executor;
GRANT SELECT,DELETE ON webhook_signing_secrets TO wasalx_developer_executor;

-- Runs inside the change it reports, so an event exists exactly when the change commits.
-- Definer rights: the change can come from any service role. The workspace is the changed row's own.
CREATE FUNCTION app.capture_webhook_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE event_name text;event_data jsonb;event_value uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.webhook_endpoints endpoint
    WHERE endpoint.tenant_id=NEW.tenant_id AND endpoint.state='ACTIVE') THEN RETURN NULL;END IF;
  IF TG_TABLE_NAME='delivery_outbox' THEN
    event_name:='delivery.updated';
    event_data:=jsonb_build_object('id',NEW.id,'status',app.public_delivery_status(NEW.state),
      'connection_id',NEW.connection_id,'ticket_id',NEW.zammad_ticket_id);
  ELSIF TG_TABLE_NAME='case_correlations' THEN
    event_name:=CASE TG_OP WHEN 'INSERT' THEN 'case.created' ELSE 'case.updated' END;
    event_data:=jsonb_build_object('id',NEW.id,'status',lower(NEW.state),
      'ticket_id',NEW.zammad_ticket_id,'ticket_number',NEW.zammad_ticket_number);
  ELSE
    event_name:='connection.updated';
    event_data:=jsonb_build_object('id',NEW.id,'status',lower(NEW.state));
  END IF;
  event_value:=gen_random_uuid();
  INSERT INTO public.webhook_deliveries(tenant_id,endpoint_id,event_id,event_type,payload)
  SELECT NEW.tenant_id,endpoint.id,event_value,event_name,
         jsonb_build_object('id',event_value,'type',event_name,
           'created_at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'data',event_data)
    FROM public.webhook_endpoints endpoint
   WHERE endpoint.tenant_id=NEW.tenant_id AND endpoint.state='ACTIVE' AND event_name=ANY(endpoint.event_types);
  RETURN NULL;
END $$;

-- Lists only which workspaces have work, like app.list_due_worker_tenants.
CREATE FUNCTION app.list_due_webhook_tenants(scan_limit integer) RETURNS TABLE(tenant_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off SET jit=off AS $$
BEGIN
  IF scan_limit IS NULL OR scan_limit<1 OR scan_limit>1000 THEN
    RAISE EXCEPTION 'scan limit must be between 1 and 1000' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT due.tenant_id FROM (
    SELECT delivery.tenant_id,delivery.available_at FROM public.webhook_deliveries delivery
      JOIN public.webhook_endpoints endpoint ON endpoint.tenant_id=delivery.tenant_id AND endpoint.id=delivery.endpoint_id
     WHERE endpoint.state='ACTIVE' AND ((delivery.state='PENDING' AND delivery.available_at<=now())
       OR (delivery.state='SENDING' AND delivery.lease_expires_at<now()))
    UNION ALL
    SELECT delivery.tenant_id,delivery.completed_at FROM public.webhook_deliveries delivery
     WHERE delivery.completed_at<now()-interval '30 days'
  ) due JOIN public.tenants tenant ON tenant.id=due.tenant_id AND tenant.state='ACTIVE'
  GROUP BY due.tenant_id ORDER BY min(due.available_at),due.tenant_id LIMIT scan_limit;
END $$;

-- Secrets no endpoint signs with any more: replaced and past the overlap, or their endpoint
-- or workspace is going away. The caller deletes the stored secret, then the row.
CREATE FUNCTION app.list_unused_webhook_secrets(scan_limit integer) RETURNS TABLE(id uuid,secret_reference text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT secret.id,secret.secret_reference FROM public.webhook_signing_secrets secret
    JOIN public.tenants tenant ON tenant.id=secret.tenant_id
   WHERE secret.expires_at<now() OR tenant.state='DELETING' OR NOT EXISTS (
     SELECT 1 FROM public.webhook_endpoints endpoint WHERE endpoint.tenant_id=secret.tenant_id AND endpoint.id=secret.endpoint_id)
   ORDER BY secret.created_at,secret.id LIMIT least(greatest(scan_limit,1),100)
$$;
CREATE FUNCTION app.forget_unused_webhook_secret(secret_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  DELETE FROM public.webhook_signing_secrets secret USING public.tenants tenant
   WHERE secret.id=secret_id AND tenant.id=secret.tenant_id AND (secret.expires_at<now() OR tenant.state='DELETING' OR NOT EXISTS (
     SELECT 1 FROM public.webhook_endpoints endpoint WHERE endpoint.tenant_id=secret.tenant_id AND endpoint.id=secret.endpoint_id))
$$;

GRANT CREATE ON SCHEMA app TO wasalx_developer_executor;
ALTER FUNCTION app.capture_webhook_event() OWNER TO wasalx_developer_executor;
ALTER FUNCTION app.list_due_webhook_tenants(integer) OWNER TO wasalx_developer_executor;
ALTER FUNCTION app.list_unused_webhook_secrets(integer) OWNER TO wasalx_developer_executor;
ALTER FUNCTION app.forget_unused_webhook_secret(uuid) OWNER TO wasalx_developer_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_developer_executor;
REVOKE ALL ON FUNCTION app.capture_webhook_event(),app.list_due_webhook_tenants(integer),
  app.list_unused_webhook_secrets(integer),app.forget_unused_webhook_secret(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_due_webhook_tenants(integer) TO wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.list_unused_webhook_secrets(integer),app.forget_unused_webhook_secret(uuid) TO wasalx_secret_cleanup_client;

CREATE TRIGGER webhook_event_delivery AFTER UPDATE OF state ON delivery_outbox FOR EACH ROW
  WHEN (app.public_delivery_status(OLD.state) IS DISTINCT FROM app.public_delivery_status(NEW.state)
    AND app.public_delivery_status(NEW.state)<>'queued') EXECUTE FUNCTION app.capture_webhook_event();
CREATE TRIGGER webhook_event_case_created AFTER INSERT ON case_correlations FOR EACH ROW
  EXECUTE FUNCTION app.capture_webhook_event();
CREATE TRIGGER webhook_event_case_updated AFTER UPDATE OF state ON case_correlations FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION app.capture_webhook_event();
CREATE TRIGGER webhook_event_connection AFTER UPDATE OF state ON connections FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION app.capture_webhook_event();
