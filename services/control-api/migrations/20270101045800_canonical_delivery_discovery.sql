-- Skip directly to the next workspace, then seek its oldest runnable delivery.
CREATE INDEX delivery_outbox_canonical_due_idx
  ON public.delivery_outbox (tenant_id,available_at,created_at,id)
  WHERE connection_id IS NULL AND messaging_conversation_record_id IS NOT NULL
    AND state IN ('QUEUED','FAILED_RETRYABLE') AND content_redacted_at IS NULL
    AND lease_id IS NULL AND lease_expires_at IS NULL AND external_message_id IS NULL;

-- A predecessor can block a conversation even when it is not due yet.
CREATE INDEX delivery_outbox_canonical_order_idx
  ON public.delivery_outbox (tenant_id,messaging_conversation_record_id,created_at,
                             (COALESCE(batch_id,id)),batch_sequence)
  WHERE messaging_conversation_record_id IS NOT NULL
    AND state IN ('QUEUED','FAILED_RETRYABLE','CLAIMED','SENDING','OUTCOME_UNKNOWN','BLOCKED');

GRANT SELECT (messaging_conversation_record_id,content_redacted_at,external_message_id,
              batch_id,batch_sequence,blocked_by_delivery_id)
  ON public.delivery_outbox TO wasalx_scheduler_reader;
GRANT SELECT (tenant_id,state) ON public.workspace_closures TO wasalx_scheduler_reader;

-- Share the disposition check from 0157 without setting a tenant context in
-- discovery. This internal predicate runs with its caller's table privileges.
CREATE FUNCTION app.delivery_stop_recorded(p_tenant uuid,p_delivery uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.delivery_outbox delivery
    JOIN public.delivery_outbox stopped ON stopped.tenant_id=delivery.tenant_id
      AND (stopped.id=delivery.id OR (delivery.state='BLOCKED' AND stopped.id=delivery.blocked_by_delivery_id
        AND stopped.batch_id=delivery.batch_id AND stopped.batch_sequence<delivery.batch_sequence))
    JOIN public.quarantine_records review ON review.tenant_id=stopped.tenant_id AND review.delivery_id=stopped.id
    WHERE delivery.tenant_id=p_tenant AND delivery.id=p_delivery
      AND delivery.lease_id IS NULL AND delivery.lease_expires_at IS NULL
      AND stopped.lease_id IS NULL AND stopped.lease_expires_at IS NULL
      AND review.reason_code='PROVIDER_OUTCOME_UNKNOWN' AND review.state='RESOLVED'
      AND review.resolution_code='DELIVERY_NO_FURTHER_ATTEMPTS'
  );
$$;
REVOKE ALL ON FUNCTION app.delivery_stop_recorded(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delivery_stop_recorded(uuid,uuid) TO wasalx_scheduler_reader;

-- Preserve the existing tenant guard, owner and grants for claims and retries.
CREATE OR REPLACE FUNCTION app.delivery_no_further_attempts(p_tenant uuid,p_delivery uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT p_tenant=app.current_tenant_id() AND app.delivery_stop_recorded(p_tenant,p_delivery);
$$;

-- Separate from 0275 so workers without a canonical registry never poll this
-- queue. Expired SENDING leases still go through 0275 and outcome quarantine.
CREATE FUNCTION app.list_due_canonical_delivery_tenants(scan_limit integer)
RETURNS TABLE (tenant_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp SET row_security=off SET jit=off AS $$
BEGIN
  IF scan_limit IS NULL OR scan_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'scan limit must be between 1 and 1000' USING ERRCODE='22023';
  END IF;
  RETURN QUERY
  WITH RECURSIVE pending AS NOT MATERIALIZED (
    SELECT d.tenant_id,d.available_at,d.messaging_conversation_record_id,
           d.created_at,d.batch_id,d.id,d.batch_sequence
      FROM public.delivery_outbox d
     WHERE d.connection_id IS NULL AND d.messaging_conversation_record_id IS NOT NULL
       AND d.state IN ('QUEUED','FAILED_RETRYABLE') AND d.content_redacted_at IS NULL
       AND d.lease_id IS NULL AND d.lease_expires_at IS NULL AND d.external_message_id IS NULL
  ), queued_tenants AS (
    (SELECT p.tenant_id AS id FROM pending p ORDER BY p.tenant_id LIMIT 1)
    UNION ALL
    SELECT (SELECT p.tenant_id FROM pending p WHERE p.tenant_id>previous.id ORDER BY p.tenant_id LIMIT 1)
      FROM queued_tenants previous WHERE previous.id IS NOT NULL
  )
  SELECT t.id
    FROM queued_tenants q JOIN public.tenants t ON t.id=q.id
    CROSS JOIN LATERAL (
      SELECT d.available_at FROM pending d
       WHERE d.tenant_id=q.id AND d.available_at<=now()
         AND NOT EXISTS (
           SELECT 1 FROM public.delivery_outbox prior
            WHERE prior.tenant_id=d.tenant_id
              AND prior.messaging_conversation_record_id=d.messaging_conversation_record_id
              AND prior.state IN ('QUEUED','FAILED_RETRYABLE','CLAIMED','SENDING','OUTCOME_UNKNOWN','BLOCKED')
              AND (prior.created_at,COALESCE(prior.batch_id,prior.id),prior.batch_sequence)
                  < (d.created_at,COALESCE(d.batch_id,d.id),d.batch_sequence)
              AND NOT (prior.state='BLOCKED' AND EXISTS (
                SELECT 1 FROM public.delivery_outbox blocker
                 WHERE blocker.tenant_id=prior.tenant_id AND blocker.id=prior.blocked_by_delivery_id
                   AND blocker.state='FAILED_TERMINAL' AND NOT blocker.manual_retry_allowed))
              AND NOT (prior.state IN ('OUTCOME_UNKNOWN','BLOCKED')
                       AND app.delivery_stop_recorded(prior.tenant_id,prior.id))
         )
       ORDER BY d.available_at LIMIT 1
    ) due
   WHERE t.state='ACTIVE'
     AND NOT EXISTS (SELECT 1 FROM public.workspace_closures closure
                      WHERE closure.tenant_id=t.id AND closure.state IN ('DELETING','STOPPING','CLOSED'))
   ORDER BY due.available_at,t.id LIMIT scan_limit;
END;
$$;
GRANT CREATE ON SCHEMA app TO wasalx_scheduler_reader;
ALTER FUNCTION app.list_due_canonical_delivery_tenants(integer) OWNER TO wasalx_scheduler_reader;
REVOKE CREATE ON SCHEMA app FROM wasalx_scheduler_reader;
REVOKE ALL ON FUNCTION app.list_due_canonical_delivery_tenants(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_due_canonical_delivery_tenants(integer) TO wasalx_connector_worker;
