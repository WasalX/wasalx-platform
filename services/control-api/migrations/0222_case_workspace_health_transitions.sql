-- Keep the 0221 UUID cursor available to rolling API replicas. New replicas
-- request the oldest eligible checks, excluding IDs already seen this sweep.
CREATE FUNCTION app.next_zammad_health_checks(seen uuid[], interval_seconds integer, page_size integer)
RETURNS TABLE (tenant_id uuid, instance_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET row_security = off
AS $$
  SELECT z.tenant_id, z.id
    FROM public.zammad_instances z JOIN public.tenants t ON t.id=z.tenant_id
   WHERE t.state='ACTIVE' AND z.state='WORKING'
     AND cardinality(seen)<=100 AND z.tenant_id<>ALL(seen)
     AND COALESCE(GREATEST(z.health_check_started_at, z.last_healthy_at), '-infinity')
       <= statement_timestamp() - make_interval(secs => interval_seconds)
     AND (z.health_check_lease_expires_at IS NULL OR z.health_check_lease_expires_at<=statement_timestamp())
   ORDER BY GREATEST(z.health_check_started_at, z.last_healthy_at) NULLS FIRST, z.tenant_id
   LIMIT LEAST(GREATEST(page_size, 1), 100)
$$;
GRANT CREATE ON SCHEMA app TO wasalx_scheduler_reader;
ALTER FUNCTION app.next_zammad_health_checks(uuid[],integer,integer) OWNER TO wasalx_scheduler_reader;
REVOKE CREATE ON SCHEMA app FROM wasalx_scheduler_reader;
REVOKE ALL ON FUNCTION app.next_zammad_health_checks(uuid[],integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.next_zammad_health_checks(uuid[],integer,integer) TO wasalx_app;

GRANT SELECT (health_check_failed_at) ON public.zammad_instances TO wasalx_zammad_health_writer;
GRANT INSERT (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
  ON public.audit_events TO wasalx_zammad_health_writer;

CREATE OR REPLACE FUNCTION app.complete_zammad_health_check(instance_value uuid, lease_value uuid, healthy boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET row_security = on
AS $$
DECLARE
  was_degraded boolean;
BEGIN
  IF healthy IS NULL OR NOT app.lock_current_active_tenant_for_event_admission() THEN
    RETURN false;
  END IF;
  SELECT z.health_check_failed_at IS NOT NULL
         AND (z.last_healthy_at IS NULL OR z.health_check_failed_at>=z.last_healthy_at)
    INTO was_degraded
    FROM public.zammad_instances z
   WHERE z.tenant_id=app.current_tenant_id() AND z.id=instance_value AND z.state='WORKING'
     AND z.health_check_lease_id=lease_value
     AND (z.last_healthy_at IS NULL OR z.last_healthy_at<=z.health_check_started_at)
   FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  -- Check expiry after taking the row lock, including time spent waiting for it.
  UPDATE public.zammad_instances z
     SET last_healthy_at=CASE WHEN healthy THEN clock_timestamp() ELSE z.last_healthy_at END,
         health_check_failed_at=CASE WHEN healthy THEN NULL ELSE z.health_check_started_at END,
         health_check_lease_id=NULL, health_check_lease_expires_at=NULL
   WHERE z.tenant_id=app.current_tenant_id() AND z.id=instance_value
     AND z.health_check_lease_id=lease_value AND z.health_check_lease_expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;

  IF was_degraded IS DISTINCT FROM (NOT healthy) THEN
    INSERT INTO public.audit_events
      (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id)
    VALUES (app.current_tenant_id(),'SYSTEM',instance_value::text,'workspace.health_changed',
      'zammad_instance',instance_value::text,
      jsonb_build_object('state',CASE WHEN was_degraded THEN 'DEGRADED' ELSE 'WORKING' END),
      jsonb_build_object('state',CASE WHEN healthy THEN 'WORKING' ELSE 'DEGRADED' END),
      lease_value::text);
  END IF;
  RETURN true;
END
$$;
