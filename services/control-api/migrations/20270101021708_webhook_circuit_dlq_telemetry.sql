ALTER TABLE webhook_endpoints
  ADD COLUMN circuit_state text NOT NULL DEFAULT 'CLOSED' CHECK (circuit_state IN ('CLOSED','OPEN','HALF_OPEN')),
  ADD COLUMN circuit_opened_at timestamptz,
  ADD COLUMN circuit_retry_at timestamptz,
  ADD COLUMN failure_threshold integer NOT NULL DEFAULT 10 CHECK (failure_threshold BETWEEN 3 AND 100),
  ADD COLUMN circuit_cooldown_seconds integer NOT NULL DEFAULT 300 CHECK (circuit_cooldown_seconds BETWEEN 30 AND 86400),
  ADD COLUMN delivered_count bigint NOT NULL DEFAULT 0 CHECK (delivered_count>=0),
  ADD COLUMN failed_count bigint NOT NULL DEFAULT 0 CHECK (failed_count>=0),
  ADD COLUMN last_duration_ms integer CHECK (last_duration_ms>=0);

-- 0246 used unnamed checks. Match their exact column sets, preserving the lease invariant.
DO $$
DECLARE state_col smallint; completed_col smallint; state_check name; completion_check name;
BEGIN
  SELECT attnum INTO STRICT state_col FROM pg_attribute WHERE attrelid='webhook_deliveries'::regclass AND attname='state';
  SELECT attnum INTO STRICT completed_col FROM pg_attribute WHERE attrelid='webhook_deliveries'::regclass AND attname='completed_at';
  SELECT conname INTO STRICT state_check FROM pg_constraint WHERE conrelid='webhook_deliveries'::regclass
    AND contype='c' AND conkey=ARRAY[state_col];
  SELECT conname INTO STRICT completion_check FROM pg_constraint WHERE conrelid='webhook_deliveries'::regclass
    AND contype='c' AND cardinality(conkey)=2 AND conkey @> ARRAY[state_col,completed_col];
  EXECUTE format('ALTER TABLE webhook_deliveries DROP CONSTRAINT %I, DROP CONSTRAINT %I',state_check,completion_check);
END $$;

ALTER TABLE webhook_deliveries
  ADD COLUMN dead_lettered_at timestamptz,
  ADD COLUMN dead_letter_reason text CHECK (dead_letter_reason IS NULL OR dead_letter_reason ~ '^[A-Z0-9_]{1,60}$'),
  ADD CONSTRAINT webhook_deliveries_state_check CHECK (state IN ('PENDING','SENDING','SUCCEEDED','FAILED','DEAD_LETTER')),
  ADD CONSTRAINT webhook_deliveries_completed_check CHECK ((state IN ('SUCCEEDED','FAILED','DEAD_LETTER'))=(completed_at IS NOT NULL)),
  ADD CONSTRAINT webhook_deliveries_dead_letter_check CHECK ((state='DEAD_LETTER')=(dead_lettered_at IS NOT NULL));
CREATE INDEX webhook_deliveries_dlq_idx ON webhook_deliveries (tenant_id,endpoint_id,dead_lettered_at DESC,id DESC)
  WHERE state='DEAD_LETTER';

GRANT UPDATE (consecutive_failures,last_success_at,last_failure_at,circuit_state,circuit_opened_at,circuit_retry_at,
  delivered_count,failed_count,last_duration_ms) ON webhook_endpoints TO wasalx_connector_worker;
GRANT UPDATE (state,attempts,available_at,lease_id,lease_expires_at,response_status,error_code,duration_ms,last_attempt_at,
  completed_at,dead_lettered_at,dead_letter_reason) ON webhook_deliveries TO wasalx_connector_worker;
GRANT UPDATE (state,attempts,available_at,completed_at,dead_lettered_at,dead_letter_reason) ON webhook_deliveries TO wasalx_app;
GRANT SELECT (circuit_state,circuit_retry_at) ON webhook_endpoints TO wasalx_developer_executor;

GRANT CREATE ON SCHEMA app TO wasalx_developer_executor;
CREATE OR REPLACE FUNCTION app.list_due_webhook_tenants(scan_limit integer) RETURNS TABLE(tenant_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off SET jit=off AS $$
BEGIN
  IF scan_limit IS NULL OR scan_limit<1 OR scan_limit>1000 THEN
    RAISE EXCEPTION 'scan limit must be between 1 and 1000' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT due.tenant_id FROM (
    SELECT delivery.tenant_id,delivery.available_at FROM public.webhook_deliveries delivery
      JOIN public.webhook_endpoints endpoint ON endpoint.tenant_id=delivery.tenant_id AND endpoint.id=delivery.endpoint_id
     WHERE endpoint.state='ACTIVE'
       AND (endpoint.circuit_state='CLOSED' OR (endpoint.circuit_retry_at<=now() AND NOT EXISTS (
         SELECT 1 FROM public.webhook_deliveries active WHERE active.tenant_id=endpoint.tenant_id
           AND active.endpoint_id=endpoint.id AND active.state='SENDING' AND active.lease_expires_at>now()
       )))
       AND ((delivery.state='PENDING' AND delivery.available_at<=now())
       OR (delivery.state='SENDING' AND delivery.lease_expires_at<=now()))
    UNION ALL
    SELECT delivery.tenant_id,delivery.completed_at FROM public.webhook_deliveries delivery
     WHERE delivery.completed_at<now()-interval '30 days'
  ) due JOIN public.tenants tenant ON tenant.id=due.tenant_id AND tenant.state='ACTIVE'
  GROUP BY due.tenant_id ORDER BY min(due.available_at),due.tenant_id LIMIT scan_limit;
END $$;
ALTER FUNCTION app.list_due_webhook_tenants(integer) OWNER TO wasalx_developer_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_developer_executor;
REVOKE ALL ON FUNCTION app.list_due_webhook_tenants(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_due_webhook_tenants(integer) TO wasalx_connector_worker;
