-- Keep the existing scheduler-owned, aggregate-only sampler and its EXECUTE grants.
GRANT SELECT (state,available_at,lease_expires_at)
  ON public.notification_emails TO wasalx_scheduler_reader;

CREATE OR REPLACE FUNCTION app.observability_runtime_metrics()
RETURNS TABLE(metric text, dimension text, value double precision)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$
  WITH queue_names(queue) AS (
    VALUES
      ('inbound'::text),('delivery'::text),('zammad_status'::text),
      ('connection'::text),('privacy'::text),('provisioning'::text),
      ('quarantine'::text),('notification_email'::text)
  ),
  pending(queue,created_at) AS (
    SELECT 'inbound'::text,received_at FROM event_inbox
     WHERE status IN ('ACCEPTED','FAILED_RETRYABLE')
        OR (status='PROCESSING' AND lease_expires_at<now())
    UNION ALL
    SELECT 'delivery',created_at FROM delivery_outbox
     WHERE state IN ('QUEUED','FAILED_RETRYABLE')
        OR (state='SENDING' AND lease_expires_at<now())
    UNION ALL
    SELECT 'zammad_status',created_at FROM zammad_status_outbox
     WHERE completed_at IS NULL AND (lease_expires_at IS NULL OR lease_expires_at<now())
    UNION ALL
    SELECT 'connection',created_at FROM connection_operations
     WHERE state IN ('QUEUED','FAILED_RETRYABLE')
        OR (state='RUNNING' AND lease_expires_at<now())
    UNION ALL
    SELECT 'privacy',created_at FROM privacy_jobs
     WHERE state IN ('QUEUED','FAILED_RETRYABLE')
        OR (state='RUNNING' AND lease_expires_at<now())
    UNION ALL
    SELECT 'provisioning',updated_at FROM provisioning_operations
     WHERE status IN (
       'PENDING','RUNNING','FAILED_RETRYABLE','SUSPEND_PENDING','SUSPENDING',
       'RESUME_PENDING','RESUMING'
     ) AND available_at<=now()
    UNION ALL
    SELECT 'quarantine',created_at FROM quarantine_records
     WHERE state IN ('OPEN','REPROCESS_QUEUED')
    UNION ALL
    -- Match pending_notification_email_tenants. Delays and live leases are intentional.
    SELECT 'notification_email',
           CASE WHEN state='SENDING' THEN lease_expires_at ELSE available_at END
      FROM public.notification_emails
     WHERE (state IN ('PENDING','FAILED_RETRYABLE') AND available_at<=now())
        OR (state='SENDING' AND lease_expires_at<now())
  ),
  queue_rollup AS (
    SELECT names.queue,
           count(pending.created_at)::double precision AS depth,
           COALESCE(EXTRACT(epoch FROM now()-min(pending.created_at)),0)::double precision AS age
      FROM queue_names names
      LEFT JOIN pending ON pending.queue=names.queue
     GROUP BY names.queue
  ),
  connection_states(state) AS (
    VALUES
      ('PROVISIONING'::text),('AWAITING_AUTH'::text),('CONNECTING'::text),
      ('WORKING'::text),('DEGRADED'::text),('ACTION_REQUIRED'::text),
      ('FAILED'::text),('PAUSED'::text),('REVOKED'::text)
  ),
  connection_rollup AS (
    SELECT states.state,count(connections.id)::double precision AS count
      FROM connection_states states
      LEFT JOIN connections ON connections.state=states.state
     GROUP BY states.state
  )
  SELECT 'queue_depth',queue,depth FROM queue_rollup
  UNION ALL
  SELECT 'queue_age_seconds',queue,age FROM queue_rollup
  UNION ALL
  SELECT 'connection_state',lower(state),count FROM connection_rollup;
$$;
