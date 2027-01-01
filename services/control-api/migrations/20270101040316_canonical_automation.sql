-- One durable receipt per canonical message. Its ID is the message ID, including
-- for the existing redacted messaging audit trigger. No payload or error text.
CREATE TABLE public.messaging_automation_work (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  revision_id uuid NOT NULL,
  connection_version bigint NOT NULL CHECK (connection_version > 0),
  route_id uuid NOT NULL,
  route_version bigint NOT NULL CHECK (route_version > 0),
  identity_digest bytea NOT NULL CHECK (octet_length(identity_digest)=32),
  state text NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING','COMPLETED','DISCARDED','FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  due_at timestamptz DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id)
    REFERENCES public.messaging_messages(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,revision_id)
    REFERENCES public.messaging_connection_revisions(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,route_id)
    REFERENCES public.messaging_webhook_routes(tenant_id,id) ON DELETE CASCADE,
  CHECK ((state='PENDING') = (due_at IS NOT NULL))
);
CREATE INDEX messaging_automation_due_idx
  ON public.messaging_automation_work (tenant_id,due_at,id) WHERE state='PENDING';
CREATE INDEX messaging_automation_revision_idx
  ON public.messaging_automation_work (tenant_id,revision_id);
CREATE INDEX messaging_automation_route_idx
  ON public.messaging_automation_work (tenant_id,route_id);

ALTER TABLE public.messaging_automation_work ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_automation_work FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.messaging_automation_work
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.messaging_automation_work FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT SELECT, INSERT (tenant_id,id,revision_id,connection_version,route_id,route_version,identity_digest),
  UPDATE (state,attempts,due_at,updated_at)
  ON public.messaging_automation_work TO wasalx_connector_worker;
CREATE TRIGGER messaging_automation_work_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.messaging_automation_work
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

-- FOR SHARE needs UPDATE privilege. Keep catalog writes out of the worker
-- role while fencing adapter and channel retirement through worker commit.
CREATE FUNCTION app.lock_automation_channel(channel_id uuid,adapter_id uuid)
RETURNS TABLE (channel_key text,provider_key text) LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  SELECT t.channel_key,a.provider_key
    FROM public.messaging_channel_types t
    JOIN public.messaging_provider_adapters a
      ON a.tenant_id=t.tenant_id AND a.channel_type_id=t.id
   WHERE t.tenant_id=app.current_tenant_id() AND t.id=channel_id AND a.id=adapter_id
     AND t.state='ACTIVE' AND a.state='ACTIVE'
   FOR SHARE OF t,a
$$;
REVOKE ALL ON FUNCTION app.lock_automation_channel(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_automation_channel(uuid,uuid) TO wasalx_connector_worker;
