-- A workspace whose alerts keep failing stayed the longest waiting, so 100 of them held every
-- place in app.pending_notification_tenants. Each failure now makes that workspace wait longer.

-- One row only while a workspace is failing. No row means no waiting, as before.
CREATE TABLE notification_dispatch_retries (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  attempts integer NOT NULL CHECK (attempts > 0),
  next_attempt_at timestamptz NOT NULL
);
ALTER TABLE notification_dispatch_retries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_dispatch_retries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notification_dispatch_retries
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
-- Migrations 0005 and 0008 grant broad defaults on every new table.
REVOKE ALL ON notification_dispatch_retries FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT SELECT,INSERT,DELETE ON notification_dispatch_retries TO wasalx_app;
GRANT UPDATE (attempts,next_attempt_at) ON notification_dispatch_retries TO wasalx_app;
GRANT SELECT ON notification_dispatch_retries TO wasalx_tenant_admin_writer;

-- CREATE OR REPLACE keeps the function's owner and its grants. Only the last SELECT changed.
CREATE OR REPLACE FUNCTION app.pending_notification_tenants()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
AS $function$
  -- Steps through notification_events_tenant_idx: the first event of each workspace.
  WITH RECURSIVE queued AS (
    (SELECT event.tenant_id,event.created_at FROM public.notification_events event
      ORDER BY event.tenant_id,event.id LIMIT 1)
    UNION ALL
    SELECT following.tenant_id,following.created_at FROM queued
     CROSS JOIN LATERAL (SELECT event.tenant_id,event.created_at FROM public.notification_events event
       WHERE event.tenant_id>queued.tenant_id ORDER BY event.tenant_id,event.id LIMIT 1) following
  )
  SELECT pending.tenant_id FROM (
    SELECT queued.tenant_id,queued.created_at AS waiting_since FROM queued
    UNION ALL
    SELECT old.tenant_id,min(old.raised_at)+interval '90 days' FROM public.notifications old
     WHERE old.raised_at < now()-interval '90 days' GROUP BY old.tenant_id
  ) pending LEFT JOIN public.notification_dispatch_retries retry ON retry.tenant_id=pending.tenant_id
   WHERE retry.next_attempt_at IS NULL OR retry.next_attempt_at<=now()
   GROUP BY pending.tenant_id,retry.next_attempt_at
   -- A failed workspace waits its turn from the moment it is due again, so any number of
   -- failing ones cannot stay ahead of the rest. GREATEST skips a missing value.
   ORDER BY greatest(min(pending.waiting_since),retry.next_attempt_at),pending.tenant_id LIMIT 100;
$function$;
