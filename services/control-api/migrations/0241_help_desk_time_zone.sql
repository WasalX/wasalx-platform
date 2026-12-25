BEGIN;

-- The time zone each workspace's help desk last accepted. tenant_settings.time_zone is the wanted one.
CREATE TABLE help_desk_time_zones (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  zammad_instance_id uuid NOT NULL,
  time_zone text CHECK (length(time_zone) BETWEEN 1 AND 64),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,zammad_instance_id) REFERENCES zammad_instances(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE help_desk_time_zones ENABLE ROW LEVEL SECURITY;
ALTER TABLE help_desk_time_zones FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON help_desk_time_zones
  USING (tenant_id=app.current_tenant_id())
  WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON help_desk_time_zones FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON help_desk_time_zones TO wasalx_app;
GRANT SELECT ON help_desk_time_zones TO wasalx_tenant_admin_writer;
GRANT SELECT (id,tenant_id,state) ON zammad_instances TO wasalx_tenant_admin_writer;

-- Discovery returns only tenant UUIDs, never names or credentials.
CREATE FUNCTION app.pending_help_desk_time_zone_tenants() RETURNS SETOF uuid
LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT settings.tenant_id
    FROM tenant_settings settings
    JOIN tenants tenant ON tenant.id=settings.tenant_id AND tenant.state='ACTIVE'
    JOIN zammad_instances instance ON instance.tenant_id=settings.tenant_id AND instance.state='WORKING'
    LEFT JOIN help_desk_time_zones applied ON applied.tenant_id=settings.tenant_id
   WHERE settings.time_zone IS NOT NULL
     AND (applied.tenant_id IS NULL OR applied.next_attempt_at<=now())
     AND (applied.time_zone IS DISTINCT FROM settings.time_zone
       OR applied.zammad_instance_id IS DISTINCT FROM instance.id)
   ORDER BY applied.next_attempt_at NULLS FIRST,settings.tenant_id
   LIMIT 25
$$;
ALTER FUNCTION app.pending_help_desk_time_zone_tenants() OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.pending_help_desk_time_zone_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pending_help_desk_time_zone_tenants() TO wasalx_app;

COMMIT;
