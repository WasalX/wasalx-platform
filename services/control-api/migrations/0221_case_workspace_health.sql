-- A probe result is separate from the lifecycle state used to admit case work.
ALTER TABLE public.zammad_instances
  ADD COLUMN health_check_started_at timestamptz,
  ADD COLUMN health_check_failed_at timestamptz,
  ADD COLUMN health_check_lease_id uuid,
  ADD COLUMN health_check_lease_expires_at timestamptz,
  ADD CONSTRAINT zammad_health_check_lease_pair CHECK (
    (health_check_lease_id IS NULL) = (health_check_lease_expires_at IS NULL)
  );

-- Discovery crosses tenant boundaries for scheduling and returns IDs only.
GRANT SELECT (id, last_healthy_at, health_check_started_at, health_check_lease_expires_at)
  ON public.zammad_instances TO wasalx_scheduler_reader;
CREATE FUNCTION app.due_zammad_health_checks(after_tenant uuid, interval_seconds integer, page_size integer)
RETURNS TABLE (tenant_id uuid, instance_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET row_security = off
AS $$
  SELECT z.tenant_id, z.id
    FROM public.zammad_instances z JOIN public.tenants t ON t.id=z.tenant_id
   WHERE t.state='ACTIVE' AND z.state='WORKING'
     AND (after_tenant IS NULL OR z.tenant_id>after_tenant)
     AND COALESCE(GREATEST(z.health_check_started_at, z.last_healthy_at), '-infinity')
       <= statement_timestamp() - make_interval(secs => interval_seconds)
     AND (z.health_check_lease_expires_at IS NULL OR z.health_check_lease_expires_at<=statement_timestamp())
   ORDER BY z.tenant_id
   LIMIT LEAST(GREATEST(page_size, 1), 100)
$$;
GRANT CREATE ON SCHEMA app TO wasalx_scheduler_reader;
ALTER FUNCTION app.due_zammad_health_checks(uuid,integer,integer) OWNER TO wasalx_scheduler_reader;
REVOKE CREATE ON SCHEMA app FROM wasalx_scheduler_reader;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='wasalx_zammad_health_writer') THEN
    CREATE ROLE wasalx_zammad_health_writer NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE wasalx_zammad_health_writer NOLOGIN NOBYPASSRLS;
GRANT USAGE, CREATE ON SCHEMA app TO wasalx_zammad_health_writer;
GRANT USAGE ON SCHEMA public TO wasalx_zammad_health_writer;
GRANT EXECUTE ON FUNCTION app.current_tenant_id(), app.lock_current_active_tenant_for_event_admission()
  TO wasalx_zammad_health_writer;
GRANT SELECT (id, tenant_id, state, base_url, service_secret_reference, last_healthy_at,
              health_check_started_at, health_check_lease_id, health_check_lease_expires_at),
      UPDATE (last_healthy_at, health_check_started_at, health_check_failed_at,
              health_check_lease_id, health_check_lease_expires_at)
  ON public.zammad_instances TO wasalx_zammad_health_writer;

CREATE FUNCTION app.claim_zammad_health_check(instance_value uuid, lease_value uuid, interval_seconds integer)
RETURNS TABLE (base_url text, service_secret_reference text, lease_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET row_security = on
AS $$
BEGIN
  IF lease_value IS NULL OR interval_seconds IS NULL OR interval_seconds<1
     OR NOT app.lock_current_active_tenant_for_event_admission() THEN
    RETURN;
  END IF;
  RETURN QUERY
  UPDATE public.zammad_instances z
     SET health_check_started_at=clock_timestamp(), health_check_lease_id=lease_value,
         health_check_lease_expires_at=clock_timestamp()+interval '60 seconds'
   WHERE z.tenant_id=app.current_tenant_id() AND z.id=instance_value AND z.state='WORKING'
     AND COALESCE(GREATEST(z.health_check_started_at, z.last_healthy_at), '-infinity')
       <= statement_timestamp() - make_interval(secs => interval_seconds)
     AND (z.health_check_lease_expires_at IS NULL OR z.health_check_lease_expires_at<=statement_timestamp())
  RETURNING z.base_url, z.service_secret_reference, z.health_check_lease_expires_at;
END
$$;

CREATE FUNCTION app.complete_zammad_health_check(instance_value uuid, lease_value uuid, healthy boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET row_security = on
AS $$
BEGIN
  IF healthy IS NULL OR NOT app.lock_current_active_tenant_for_event_admission() THEN
    RETURN false;
  END IF;
  UPDATE public.zammad_instances z
     SET last_healthy_at=CASE WHEN healthy THEN clock_timestamp() ELSE z.last_healthy_at END,
         health_check_failed_at=CASE WHEN healthy THEN NULL ELSE z.health_check_started_at END,
         health_check_lease_id=NULL, health_check_lease_expires_at=NULL
   WHERE z.tenant_id=app.current_tenant_id() AND z.id=instance_value AND z.state='WORKING'
     AND z.health_check_lease_id=lease_value AND z.health_check_lease_expires_at>clock_timestamp()
     AND (z.last_healthy_at IS NULL OR z.last_healthy_at<=z.health_check_started_at);
  RETURN FOUND;
END
$$;
ALTER FUNCTION app.claim_zammad_health_check(uuid,uuid,integer) OWNER TO wasalx_zammad_health_writer;
ALTER FUNCTION app.complete_zammad_health_check(uuid,uuid,boolean) OWNER TO wasalx_zammad_health_writer;
REVOKE CREATE ON SCHEMA app FROM wasalx_zammad_health_writer;

REVOKE ALL ON FUNCTION app.due_zammad_health_checks(uuid,integer,integer),
  app.claim_zammad_health_check(uuid,uuid,integer), app.complete_zammad_health_check(uuid,uuid,boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_zammad_health_checks(uuid,integer,integer),
  app.claim_zammad_health_check(uuid,uuid,integer), app.complete_zammad_health_check(uuid,uuid,boolean)
  TO wasalx_app;
