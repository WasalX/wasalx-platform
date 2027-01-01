-- SMS STOP applies to the entire workspace, independently of the lifetime of
-- any gateway, conversation or address. There is deliberately no opt-in write.
CREATE TABLE public.sms_suppression_keys (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  key_bytes bytea NOT NULL DEFAULT public.gen_random_bytes(32) CHECK (octet_length(key_bytes)=32)
);
CREATE TABLE public.sms_suppressions (
  tenant_id uuid NOT NULL REFERENCES public.sms_suppression_keys(tenant_id) ON DELETE CASCADE,
  recipient_digest bytea NOT NULL CHECK (octet_length(recipient_digest)=32),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  observed_at timestamptz CHECK (isfinite(observed_at)),
  PRIMARY KEY (tenant_id,recipient_digest),
  UNIQUE (tenant_id,id)
);

ALTER TABLE public.sms_suppression_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_suppression_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sms_suppression_keys
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
ALTER TABLE public.sms_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_suppressions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sms_suppressions
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
CREATE TRIGGER sms_suppression_privacy_fence BEFORE INSERT OR UPDATE OR DELETE ON public.sms_suppressions
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='wasalx_sms_suppression_executor') THEN
    CREATE ROLE wasalx_sms_suppression_executor NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE wasalx_sms_suppression_executor NOLOGIN NOBYPASSRLS;
REVOKE ALL ON public.sms_suppressions,public.sms_suppression_keys
  FROM PUBLIC,wasalx_provisioner,wasalx_app,wasalx_connector_worker;
GRANT SELECT (tenant_id,id,observed_at) ON public.sms_suppressions TO wasalx_connector_worker;
GRANT USAGE ON SCHEMA public,app TO wasalx_sms_suppression_executor;
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO wasalx_sms_suppression_executor;
GRANT SELECT,INSERT (tenant_id) ON public.sms_suppression_keys TO wasalx_sms_suppression_executor;
GRANT SELECT,INSERT,UPDATE (observed_at,id) ON public.sms_suppressions TO wasalx_sms_suppression_executor;
GRANT EXECUTE ON FUNCTION app.lock_current_active_tenant_for_event_admission()
  TO wasalx_sms_suppression_executor;
GRANT SELECT (tenant_id,id,channel_type_id) ON public.messaging_connections TO wasalx_sms_suppression_executor;
GRANT SELECT (tenant_id,id,channel_key) ON public.messaging_channel_types TO wasalx_sms_suppression_executor;
GRANT INSERT ON public.audit_events TO wasalx_sms_suppression_executor;
GRANT SELECT (tenant_id,id,job_type,scope_type,scope_value,state,stage,lease_id,lease_expires_at,fencing_token)
  ON public.privacy_jobs TO wasalx_sms_suppression_executor;
GRANT SELECT (tenant_id,scope_type,scope_value,state,expires_at) ON public.privacy_legal_holds
  TO wasalx_sms_suppression_executor;

-- Check the canonical format at the trust boundary. Do not normalize or guess
-- the country here. A NULL lock key must never count as permission to send.
CREATE FUNCTION app.sms_recipient_lock_key(tenant_value uuid,recipient text)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,app,pg_temp AS $$
  SELECT CASE WHEN tenant_value=app.current_tenant_id()
    AND recipient COLLATE "C" ~ '^[+][1-9][0-9]{5,14}$'
    THEN hashtextextended('sms:'||tenant_value::text||':'||recipient,0) END
$$;

CREATE FUNCTION app.sms_recipient_digest(recipient text)
RETURNS bytea LANGUAGE sql STABLE SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT public.hmac(convert_to(recipient,'UTF8'),key_bytes,'sha256')
    FROM public.sms_suppression_keys WHERE tenant_id=app.current_tenant_id()
$$;
REVOKE ALL ON FUNCTION app.sms_recipient_digest(text),app.sms_recipient_lock_key(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sms_recipient_digest(text),app.sms_recipient_lock_key(uuid,text)
  TO wasalx_sms_suppression_executor;

CREATE FUNCTION app.record_sms_opt_out(tenant_value uuid,connection_value uuid,recipient text,
  verified_opt_out boolean,observed_value timestamptz,request_value uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE
  lock_key bigint := app.sms_recipient_lock_key(tenant_value,recipient);
  subject_digest bytea;
  suppression_id uuid;
BEGIN
  IF lock_key IS NULL OR verified_opt_out IS DISTINCT FROM true OR request_value IS NULL
    OR isfinite(observed_value) IS DISTINCT FROM true OR NOT EXISTS (
      SELECT 1 FROM public.messaging_connections c JOIN public.messaging_channel_types t
        ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
      WHERE c.tenant_id=tenant_value AND c.id=connection_value AND t.channel_key='SMS'
    ) THEN
    RAISE EXCEPTION 'Invalid SMS opt-out context' USING ERRCODE='23514';
  END IF;
  PERFORM pg_advisory_xact_lock(lock_key);
  INSERT INTO public.sms_suppression_keys (tenant_id) VALUES (tenant_value) ON CONFLICT DO NOTHING;
  subject_digest := app.sms_recipient_digest(recipient);
  INSERT INTO public.sms_suppressions (tenant_id,recipient_digest,observed_at)
    VALUES (tenant_value,subject_digest,observed_value)
    ON CONFLICT (tenant_id,recipient_digest) DO NOTHING RETURNING id INTO suppression_id;
  IF suppression_id IS NULL THEN
    -- NULL marks an erased observation. Replays cannot restore that detail.
    UPDATE public.sms_suppressions SET observed_at=observed_value
      WHERE tenant_id=tenant_value AND recipient_digest=subject_digest AND observed_at<observed_value;
    RETURN;
  END IF;
  INSERT INTO public.audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES (tenant_value,'SYSTEM',connection_value::text,'sms.opted_out','sms_suppression',
      suppression_id::text,'{"opted_out":true}',request_value::text);
END $$;

CREATE FUNCTION app.sms_sending_allowed(tenant_value uuid,recipient text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE
  lock_key bigint := app.sms_recipient_lock_key(tenant_value,recipient);
BEGIN
  IF lock_key IS NULL OR current_setting('transaction_isolation')<>'read committed'
    OR pg_is_in_recovery() THEN RETURN false; END IF;
  -- Hold the workspace admission lock through dispatch, including the interval
  -- between the start of workspace erasure and suspension of the tenant.
  IF app.lock_current_active_tenant_for_event_admission() IS NOT TRUE THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock_shared(lock_key);
  -- Take a fresh snapshot after the recipient lock. Resolve the key and check
  -- suppression together: another recipient may be creating the first key.
  RETURN (WITH subject AS MATERIALIZED (SELECT app.sms_recipient_digest(recipient) AS digest)
    SELECT CASE WHEN subject.digest IS NULL THEN
      NOT EXISTS (SELECT 1 FROM public.sms_suppressions WHERE tenant_id=tenant_value)
    ELSE
      NOT EXISTS (SELECT 1 FROM public.sms_suppressions
        WHERE tenant_id=tenant_value AND recipient_digest=subject.digest)
    END FROM subject);
END $$;

-- The worker can match one participant without receiving a key or digest.
CREATE FUNCTION app.sms_suppression_id(recipient text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
  SELECT id FROM public.sms_suppressions WHERE tenant_id=app.current_tenant_id()
    AND recipient_digest=app.sms_recipient_digest(recipient)
$$;

CREATE FUNCTION app.minimize_sms_suppressions(job_value uuid,lease_value uuid,fence_value bigint)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE
  tenant_value uuid := app.current_tenant_id();
  scope_kind text;
  subject_value text;
  affected integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('privacy:'||tenant_value::text,0));
  SELECT scope_type,scope_value INTO scope_kind,subject_value FROM public.privacy_jobs
    WHERE tenant_id=tenant_value AND id=job_value AND job_type='DELETE'
      AND scope_type IN ('TENANT','PARTICIPANT') AND stage='LOCAL' AND state='RUNNING'
      AND lease_id=lease_value AND fencing_token=fence_value AND lease_expires_at>=clock_timestamp();
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.privacy_legal_holds
    WHERE tenant_id=tenant_value AND state='ACTIVE' AND (expires_at IS NULL OR expires_at>now())
      AND (scope_kind='TENANT' OR scope_type='TENANT'
      OR (scope_type=scope_kind AND scope_value=subject_value))) THEN
    RAISE EXCEPTION 'SMS privacy deletion not admitted' USING ERRCODE='42501';
  END IF;
  -- Break the link to the original audit ID without re-enabling delivery.
  UPDATE public.sms_suppressions SET observed_at=NULL,id=gen_random_uuid()
    WHERE tenant_id=tenant_value AND observed_at IS NOT NULL
      AND (scope_kind='TENANT' OR recipient_digest=app.sms_recipient_digest(subject_value));
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END $$;

ALTER FUNCTION app.record_sms_opt_out(uuid,uuid,text,boolean,timestamptz,uuid) OWNER TO wasalx_sms_suppression_executor;
ALTER FUNCTION app.sms_sending_allowed(uuid,text) OWNER TO wasalx_sms_suppression_executor;
ALTER FUNCTION app.sms_suppression_id(text) OWNER TO wasalx_sms_suppression_executor;
ALTER FUNCTION app.minimize_sms_suppressions(uuid,uuid,bigint) OWNER TO wasalx_sms_suppression_executor;
REVOKE ALL ON FUNCTION app.record_sms_opt_out(uuid,uuid,text,boolean,timestamptz,uuid),
  app.sms_sending_allowed(uuid,text),app.sms_suppression_id(text),app.minimize_sms_suppressions(uuid,uuid,bigint)
  FROM PUBLIC,wasalx_provisioner,wasalx_app,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.record_sms_opt_out(uuid,uuid,text,boolean,timestamptz,uuid),
  app.sms_sending_allowed(uuid,text) TO wasalx_app,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.sms_suppression_id(text),app.minimize_sms_suppressions(uuid,uuid,bigint)
  TO wasalx_connector_worker;
