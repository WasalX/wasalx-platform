-- A whole credential set is fenced by one row. Its cleanup receipt must
-- survive privacy deletion of the connection, even during a sidecar write.
CREATE TABLE public.messaging_credential_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  connection_id uuid NOT NULL,
  owner_id uuid,
  connection_version bigint NOT NULL CHECK (connection_version > 1),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$' AND provider NOT IN ('meta','waha')),
  binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
  fields text[] NOT NULL CHECK (cardinality(fields) BETWEEN 1 AND 16),
  credential_ids uuid[] NOT NULL,
  state text NOT NULL DEFAULT 'WRITING' CHECK (state IN ('WRITING','READY','BOUND','DELETING')),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
  retry_at timestamptz NOT NULL DEFAULT '-infinity',
  UNIQUE(tenant_id,connection_id,connection_version),
  FOREIGN KEY(tenant_id,owner_id) REFERENCES public.messaging_connections(tenant_id,id)
    ON DELETE SET NULL (owner_id),
  CHECK (owner_id IS NULL OR owner_id=connection_id),
  CHECK (cardinality(fields)=cardinality(credential_ids))
);
ALTER TABLE public.messaging_credential_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_credential_stages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.messaging_credential_stages
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
CREATE INDEX messaging_credential_expiry ON public.messaging_credential_stages(expires_at,id)
  WHERE state IN ('WRITING','READY');
CREATE INDEX messaging_credential_retry ON public.messaging_credential_stages(retry_at,id)
  WHERE state='DELETING' OR owner_id IS NULL;
CREATE INDEX messaging_credential_owner ON public.messaging_credential_stages(tenant_id,owner_id);

-- Neither the writer nor the cleanup client can supply a credential UUID.
-- Deletion is irreversible, including after an interrupted cleanup attempt.
CREATE FUNCTION app.guard_messaging_credential_stage() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.owner_id := NEW.connection_id;
    NEW.credential_ids := ARRAY(SELECT gen_random_uuid() FROM unnest(NEW.fields));
  ELSIF OLD.state<>NEW.state AND NOT (
    (NEW.state='DELETING' AND current_user='wasalx_secret_cleanup_executor') OR
    (OLD.owner_id IS NOT NULL AND OLD.expires_at>clock_timestamp() AND
      ((OLD.state='WRITING' AND NEW.state='READY') OR
       (OLD.state='READY' AND NEW.state='BOUND')))
  ) THEN
    RAISE EXCEPTION 'messaging credential stage unavailable' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messaging_credential_guard BEFORE INSERT OR UPDATE OF state
  ON public.messaging_credential_stages FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_credential_stage();
CREATE TRIGGER messaging_credential_privacy BEFORE INSERT OR UPDATE OR DELETE
  ON public.messaging_credential_stages FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER messaging_credential_transition AFTER UPDATE OF state
  ON public.messaging_credential_stages FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION app.audit_messaging_change();
CREATE TRIGGER messaging_credential_audit AFTER INSERT OR DELETE
  ON public.messaging_credential_stages FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

REVOKE ALL ON public.messaging_credential_stages FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT,INSERT(tenant_id,connection_id,connection_version,provider,binding_sha256,fields),UPDATE(state)
  ON public.messaging_credential_stages TO wasalx_app;
GRANT SELECT,UPDATE(state,retry_at),DELETE ON public.messaging_credential_stages TO wasalx_secret_cleanup_executor;

-- Commit this transition before any external delete. A competing adoption
-- holds the same row lock until its active revision and binding both commit.
CREATE FUNCTION app.claim_messaging_credential_cleanup(batch_size integer)
RETURNS TABLE(id uuid,tenant_id uuid,connection_id uuid,provider text,credential_ids uuid[])
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
  UPDATE public.messaging_credential_stages s
     SET state='DELETING',retry_at=clock_timestamp()+interval '1 minute'
   WHERE s.id IN (
     SELECT c.id FROM public.messaging_credential_stages c
      -- Bound sets stay available for provider unbind until the authorized
      -- parent deletion commits. Tenant teardown cannot bypass this fence.
      WHERE c.retry_at<=now() AND (
        c.state='DELETING' OR (c.state IN ('WRITING','READY') AND c.expires_at<=now())
        OR (c.state<>'WRITING' AND c.owner_id IS NULL))
      ORDER BY c.retry_at,c.expires_at,c.id
      FOR UPDATE OF c SKIP LOCKED LIMIT least(greatest(batch_size,1),100)
   )
   RETURNING s.id,s.tenant_id,s.connection_id,s.provider,s.credential_ids
$$;

CREATE FUNCTION app.complete_messaging_credential_cleanup(stage_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
  DELETE FROM public.messaging_credential_stages WHERE id=stage_id AND state='DELETING'
$$;
GRANT CREATE ON SCHEMA app TO wasalx_secret_cleanup_executor;
ALTER FUNCTION app.claim_messaging_credential_cleanup(integer) OWNER TO wasalx_secret_cleanup_executor;
ALTER FUNCTION app.complete_messaging_credential_cleanup(uuid) OWNER TO wasalx_secret_cleanup_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_secret_cleanup_executor;
REVOKE ALL ON FUNCTION app.guard_messaging_credential_stage(),
  app.claim_messaging_credential_cleanup(integer),app.complete_messaging_credential_cleanup(uuid)
  FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.claim_messaging_credential_cleanup(integer),
  app.complete_messaging_credential_cleanup(uuid) TO wasalx_secret_cleanup_client;
