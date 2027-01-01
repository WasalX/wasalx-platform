-- One reservation per connection, even after its staged credential is erased.
CREATE TABLE public.meta_social_setups (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  connection_version bigint NOT NULL CHECK (connection_version>1),
  provider text NOT NULL CHECK (provider IN ('instagram','messenger')),
  account_key text CHECK (account_key ~ '^[a-f0-9]{64}$'),
  page_key text CHECK (page_key ~ '^[a-f0-9]{64}$'),
  secret_reference text CHECK (secret_reference ~
    ('^secret://'||tenant_id::text||'/connections/'||connection_id::text||'/meta/rotations/[0-9a-f]{64}$')),
  phase text NOT NULL DEFAULT 'STAGED' CHECK (
    phase IN ('STAGED','CLAIMED','WRITING','ADOPTED','DISCARD','CLEANING','CLEANED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
  UNIQUE (tenant_id,connection_id),
  FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  CHECK (CASE WHEN phase='CLEANED' THEN
      account_key IS NULL AND page_key IS NULL AND secret_reference IS NULL
    ELSE account_key IS NOT NULL AND secret_reference IS NOT NULL
      AND (provider='instagram' OR page_key IS NOT NULL) END)
);

-- The account digest spans both Instagram login modes. Hold a separate
-- exclusive slot for the whole Page subscription read/union/write operation.
CREATE UNIQUE INDEX meta_social_account_owner ON public.meta_social_setups(account_key)
  WHERE phase IN ('CLAIMED','WRITING','ADOPTED');
CREATE UNIQUE INDEX meta_social_page_owner ON public.meta_social_setups(page_key,provider)
  WHERE phase IN ('CLAIMED','WRITING','ADOPTED') AND page_key IS NOT NULL;
CREATE UNIQUE INDEX meta_social_page_writer ON public.meta_social_setups(page_key)
  WHERE phase IN ('CLAIMED','WRITING') AND page_key IS NOT NULL;
CREATE INDEX meta_social_cleanup ON public.meta_social_setups(expires_at,id)
  WHERE phase IN ('STAGED','CLAIMED','DISCARD','CLEANING');

ALTER TABLE public.meta_social_setups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_social_setups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.meta_social_setups
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.meta_social_setups FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT,INSERT (id,tenant_id,connection_id,connection_version,provider,account_key,page_key,secret_reference),
  UPDATE (phase) ON public.meta_social_setups TO wasalx_app;
GRANT SELECT,UPDATE (phase,expires_at,account_key,page_key,secret_reference)
  ON public.meta_social_setups TO wasalx_secret_cleanup_executor;
GRANT SELECT (tenant_id,id,secret_reference) ON public.messaging_connections TO wasalx_secret_cleanup_executor;

CREATE FUNCTION app.guard_meta_social_setup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
BEGIN
  IF TG_RELID<>'public.meta_social_setups'::regclass THEN RAISE EXCEPTION 'Invalid setup'; END IF;
  IF TG_OP='DELETE' THEN
    -- Never lose cleanup work to a parent privacy cascade.
    IF OLD.phase<>'CLEANED' THEN RAISE EXCEPTION 'Pending credential cleanup'; END IF;
    RETURN OLD;
  END IF;
  IF NOT ((OLD.phase='STAGED' AND NEW.phase='CLAIMED')
    OR (OLD.phase='CLAIMED' AND NEW.phase='WRITING' AND NEW.page_key IS NOT NULL)
    OR (OLD.phase='WRITING' AND NEW.phase='CLAIMED')
    OR (OLD.phase='CLAIMED' AND NEW.phase='ADOPTED')
    OR (OLD.phase IN ('STAGED','CLAIMED') AND NEW.phase='DISCARD')
    OR (OLD.phase IN ('STAGED','CLAIMED','DISCARD','CLEANING') AND NEW.phase='CLEANING'
        AND NEW.expires_at IS DISTINCT FROM OLD.expires_at)
    OR (OLD.phase='CLEANING' AND NEW.phase='CLEANED')) THEN
    RAISE EXCEPTION 'Invalid setup transition' USING ERRCODE='23514';
  END IF;
  -- AFTER the unique writer index has serialized contenders. The volatile
  -- trigger takes a fresh snapshot including an adoption we waited for.
  IF NEW.phase='CLAIMED' AND NEW.page_key IS NOT NULL AND (
    current_setting('transaction_isolation')<>'read committed' OR EXISTS (
      SELECT FROM public.meta_social_setups s WHERE s.page_key=NEW.page_key
        AND s.phase IN ('CLAIMED','WRITING','ADOPTED') AND s.tenant_id<>NEW.tenant_id
    )) THEN
    RAISE EXCEPTION 'Page unavailable' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER meta_social_transition AFTER UPDATE OF phase OR DELETE ON public.meta_social_setups
  FOR EACH ROW EXECUTE FUNCTION app.guard_meta_social_setup();
CREATE TRIGGER meta_social_privacy BEFORE INSERT OR UPDATE OR DELETE ON public.meta_social_setups
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER meta_social_audit AFTER INSERT OR UPDATE OR DELETE ON public.meta_social_setups
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

-- Fence adoption before returning a reference. Repeat an interrupted deletion
-- only after the lease expires. No credential or account data enters the audit.
CREATE FUNCTION app.claim_meta_social_cleanup(batch_size integer)
RETURNS TABLE(id uuid,tenant_id uuid,connection_id uuid,secret_reference text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE candidate record; prior_tenant text:=current_setting('app.tenant_id',true);
BEGIN
  FOR candidate IN
    SELECT s.id,s.tenant_id,s.connection_id,s.secret_reference
    FROM public.meta_social_setups s JOIN public.messaging_connections c
      ON c.tenant_id=s.tenant_id AND c.id=s.connection_id
    WHERE s.phase IN ('STAGED','CLAIMED','DISCARD','CLEANING')
      AND (s.phase='DISCARD' OR s.expires_at<=now())
      AND c.secret_reference IS DISTINCT FROM s.secret_reference
      AND NOT EXISTS (SELECT FROM public.privacy_legal_holds h WHERE h.tenant_id=s.tenant_id AND h.released_at IS NULL)
    ORDER BY s.expires_at,s.id LIMIT least(greatest(batch_size,1),100)
    FOR UPDATE OF s SKIP LOCKED
  LOOP
    PERFORM set_config('app.tenant_id',candidate.tenant_id::text,true);
    UPDATE public.meta_social_setups s SET phase='CLEANING',expires_at=clock_timestamp()+interval '60 seconds'
      WHERE s.id=candidate.id AND s.tenant_id=candidate.tenant_id;
    RETURN QUERY SELECT candidate.id,candidate.tenant_id,candidate.connection_id,candidate.secret_reference;
  END LOOP;
  PERFORM set_config('app.tenant_id',coalesce(prior_tenant,''),true);
END $$;

CREATE FUNCTION app.meta_social_cleanup_current(stage_id uuid,tenant_value uuid,ref text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT EXISTS (SELECT FROM public.meta_social_setups s JOIN public.messaging_connections c
    ON c.tenant_id=s.tenant_id AND c.id=s.connection_id
   WHERE s.id=stage_id AND s.tenant_id=tenant_value AND s.secret_reference=ref
     AND s.phase='CLEANING' AND s.expires_at>clock_timestamp() AND c.secret_reference IS DISTINCT FROM ref
     AND NOT EXISTS (SELECT FROM public.privacy_legal_holds h WHERE h.tenant_id=s.tenant_id AND h.released_at IS NULL))
$$;

CREATE FUNCTION app.finish_meta_social_cleanup(stage_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE tenant_value uuid; prior_tenant text:=current_setting('app.tenant_id',true);
BEGIN
  SELECT tenant_id INTO tenant_value FROM public.meta_social_setups WHERE id=stage_id AND phase='CLEANING';
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM set_config('app.tenant_id',tenant_value::text,true);
  UPDATE public.meta_social_setups SET phase='CLEANED',account_key=NULL,page_key=NULL,secret_reference=NULL
    WHERE tenant_id=tenant_value AND id=stage_id AND phase='CLEANING';
  PERFORM set_config('app.tenant_id',coalesce(prior_tenant,''),true);
END $$;

GRANT CREATE ON SCHEMA app TO wasalx_secret_cleanup_executor;
ALTER FUNCTION app.guard_meta_social_setup() OWNER TO wasalx_secret_cleanup_executor;
ALTER FUNCTION app.claim_meta_social_cleanup(integer) OWNER TO wasalx_secret_cleanup_executor;
ALTER FUNCTION app.meta_social_cleanup_current(uuid,uuid,text) OWNER TO wasalx_secret_cleanup_executor;
ALTER FUNCTION app.finish_meta_social_cleanup(uuid) OWNER TO wasalx_secret_cleanup_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_secret_cleanup_executor;
REVOKE ALL ON FUNCTION app.guard_meta_social_setup(),app.claim_meta_social_cleanup(integer),
  app.meta_social_cleanup_current(uuid,uuid,text),app.finish_meta_social_cleanup(uuid) FROM PUBLIC,wasalx_app,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.meta_social_cleanup_current(uuid,uuid,text),app.claim_meta_social_cleanup(integer),app.finish_meta_social_cleanup(uuid)
  TO wasalx_secret_cleanup_client;
