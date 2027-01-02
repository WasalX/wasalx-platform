-- One outstanding redirect or spent replay fence per connection. The binding
-- commits to the membership incarnation, provider policy, version and revision.
CREATE TABLE public.messaging_oauth_attempts (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  state_hash text NOT NULL CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  binding_hash text NOT NULL CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz(3) NOT NULL CHECK (isfinite(expires_at)),
  consumed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,connection_id),
  UNIQUE (tenant_id,state_hash),
  FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,actor_id)
    REFERENCES public.tenant_memberships(tenant_id,user_id) ON DELETE CASCADE
);
CREATE INDEX messaging_oauth_actor ON public.messaging_oauth_attempts(tenant_id,actor_id);
CREATE INDEX messaging_oauth_expiry ON public.messaging_oauth_attempts(tenant_id,expires_at,connection_id);
ALTER TABLE public.messaging_oauth_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_oauth_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.messaging_oauth_attempts
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.messaging_oauth_attempts FROM PUBLIC,wasalx_provisioner,wasalx_connector_worker,wasalx_app;
GRANT SELECT,INSERT,UPDATE (consumed) ON public.messaging_oauth_attempts TO wasalx_app;

CREATE FUNCTION app.guard_messaging_oauth_attempt() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.consumed OR NEW.expires_at<=clock_timestamp()
       OR NEW.expires_at>clock_timestamp()+interval '10 minutes' THEN
      RAISE EXCEPTION 'Invalid messaging authorization window' USING ERRCODE='22023';
    END IF;
  ELSIF OLD.consumed OR NOT NEW.consumed OR OLD.expires_at<=clock_timestamp() THEN
    RAISE EXCEPTION 'Invalid messaging authorization transition' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.guard_messaging_oauth_attempt() FROM PUBLIC;
CREATE TRIGGER messaging_oauth_single_use BEFORE INSERT OR UPDATE OF consumed
  ON public.messaging_oauth_attempts FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_oauth_attempt();

-- Only expiration or parent removal can clear the fence. Reclaim this slot on
-- issue even if the hourly sweep has a backlog. No app DELETE privilege.
GRANT SELECT (tenant_id,connection_id,expires_at),DELETE,UPDATE (consumed)
  ON public.messaging_oauth_attempts TO wasalx_tenant_admin_writer;
CREATE FUNCTION app.prune_messaging_oauth_attempts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
      RAISE EXCEPTION 'Invalid tenant' USING ERRCODE='42501';
    END IF;
    DELETE FROM public.messaging_oauth_attempts
      WHERE tenant_id=NEW.tenant_id AND connection_id=NEW.connection_id
        AND expires_at<=statement_timestamp();
  ELSE
    DELETE FROM public.messaging_oauth_attempts
      WHERE tenant_id=NEW.tenant_id AND connection_id IN (
        SELECT expired.connection_id FROM public.messaging_oauth_attempts expired
        WHERE expired.tenant_id=NEW.tenant_id AND expired.expires_at<=statement_timestamp()
        ORDER BY expired.expires_at,expired.connection_id LIMIT 100 FOR UPDATE SKIP LOCKED
      );
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION app.prune_messaging_oauth_attempts() OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.prune_messaging_oauth_attempts() FROM PUBLIC;
CREATE TRIGGER messaging_oauth_issue_cleanup BEFORE INSERT ON public.messaging_oauth_attempts
  FOR EACH ROW EXECUTE FUNCTION app.prune_messaging_oauth_attempts();
CREATE TRIGGER messaging_oauth_expiry_cleanup AFTER UPDATE OF next_sweep_at ON public.retention_policies
  FOR EACH ROW WHEN (NEW.next_sweep_at IS DISTINCT FROM OLD.next_sweep_at)
  EXECUTE FUNCTION app.prune_messaging_oauth_attempts();
