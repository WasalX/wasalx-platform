-- One durable operation per connection. The unique index arbitrates across
-- tenants without granting any role a cross-tenant lookup.
CREATE TABLE public.messaging_provider_identities (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL, -- parent connection, also the redacted audit target
  provider text NOT NULL CHECK (provider IN ('slack','telegram')),
  identity_digest text CHECK (identity_digest ~ '^[0-9a-f]{64}$'),
  connection_version bigint NOT NULL CHECK (connection_version>0),
  claim_id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_claim_id uuid,
  action text NOT NULL CHECK (action IN ('BIND','UNBIND')),
  confirmed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  CHECK ((action='UNBIND')=(owner_claim_id IS NOT NULL)),
  CHECK ((confirmed AND action='UNBIND')=(identity_digest IS NULL)),
  UNIQUE (provider,identity_digest)
);
ALTER TABLE public.messaging_provider_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_provider_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.messaging_provider_identities
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.messaging_provider_identities
  FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;

-- Connection privacy deletion removes only an already released replay fence.
-- A cascade must never stand in for a provider-confirmed unbind.
CREATE FUNCTION app.guard_messaging_identity_cleanup() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF OLD.identity_digest IS NOT NULL THEN
    RAISE EXCEPTION 'Messaging installation requires unbind' USING ERRCODE='55000';
  END IF;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION app.guard_messaging_identity_cleanup() FROM PUBLIC;
CREATE TRIGGER messaging_identity_cleanup BEFORE DELETE ON public.messaging_provider_identities
  FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_identity_cleanup();
CREATE TRIGGER messaging_identity_privacy BEFORE INSERT OR UPDATE OR DELETE ON public.messaging_provider_identities
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER messaging_identity_audit AFTER INSERT OR UPDATE OR DELETE ON public.messaging_provider_identities
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='wasalx_messaging_identity_executor') THEN
    CREATE ROLE wasalx_messaging_identity_executor NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE wasalx_messaging_identity_executor NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public,app TO wasalx_messaging_identity_executor;
GRANT EXECUTE ON FUNCTION app.current_tenant_id(),app.lock_current_active_tenant_for_event_admission(),
  app.messaging_privacy_hold_active(uuid,text,uuid) TO wasalx_messaging_identity_executor;
GRANT SELECT,INSERT,UPDATE ON public.messaging_provider_identities TO wasalx_messaging_identity_executor;
-- Row locking requires UPDATE privilege on at least one column of each parent.
GRANT SELECT (tenant_id,id,version,channel_type_id,provider_adapter_id,legacy_connection_id,state,active_revision_id),
  UPDATE (id) ON public.messaging_connections TO wasalx_messaging_identity_executor;
GRANT SELECT (tenant_id,id,connection_id,state),UPDATE (id)
  ON public.messaging_connection_revisions TO wasalx_messaging_identity_executor;
GRANT SELECT (tenant_id,id,channel_type_id,provider_key,state),UPDATE (id)
  ON public.messaging_provider_adapters TO wasalx_messaging_identity_executor;
GRANT SELECT (tenant_id,id,channel_key,state),UPDATE (id)
  ON public.messaging_channel_types TO wasalx_messaging_identity_executor;

-- Only the control API supplies verified evidence. No caller may select a
-- claim ID on creation or turn an absent confirmation into a release.
CREATE FUNCTION app.transition_messaging_identity(
  tenant_value uuid, connection_value uuid, version_value text, revision_value uuid,
  provider_value text, digest_value text, action_value text, owner_value uuid, confirmation uuid
) RETURNS TABLE(claim uuid,status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE
  prior public.messaging_provider_identities%ROWTYPE;
  current_version bigint;
  connection_state text;
  same_operation boolean;
BEGIN
  IF tenant_value IS DISTINCT FROM app.current_tenant_id()
     OR NULLIF(current_setting('app.actor_id',true),'') IS NULL
     OR NULLIF(current_setting('app.request_id',true),'') IS NULL
     OR provider_value IS NULL OR provider_value NOT IN ('telegram','slack')
     OR digest_value IS NULL OR digest_value !~ '^[0-9a-f]{64}$'
     OR action_value IS NULL OR action_value NOT IN ('BIND','UNBIND')
     OR (action_value='UNBIND')<>(owner_value IS NOT NULL)
     OR app.lock_current_active_tenant_for_event_admission() IS NOT TRUE THEN RETURN; END IF;

  -- A legal hold takes the exclusive tenant lock. Fence both unbind checks
  -- through commit, before row locks and before the write trigger runs.
  IF action_value='UNBIND' AND NOT pg_try_advisory_xact_lock_shared(
       hashtextextended('privacy:'||tenant_value::text,0)) THEN RETURN; END IF;

  SELECT c.version,c.state INTO current_version,connection_state
    FROM public.messaging_connections c
    JOIN public.messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
      AND a.channel_type_id=c.channel_type_id AND a.provider_key=provider_value AND a.state='ACTIVE'
    JOIN public.messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
      AND t.channel_key=upper(provider_value) AND t.state='ACTIVE'
    WHERE c.tenant_id=tenant_value AND c.id=connection_value AND c.version::text=version_value
      AND c.legacy_connection_id IS NULL AND c.active_revision_id IS NOT DISTINCT FROM revision_value
    FOR UPDATE OF c FOR SHARE OF a,t;
  IF NOT FOUND THEN RETURN; END IF;
  IF revision_value IS NULL THEN
    -- Version one is an unconsumed stage. Only the reserved version can bind.
    IF connection_state<>'PROVISIONING' OR current_version<2 THEN RETURN; END IF;
  ELSE
    PERFORM FROM public.messaging_connection_revisions
      WHERE tenant_id=tenant_value AND id=revision_value AND connection_id=connection_value
        AND state='ACTIVE' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;

  SELECT * INTO prior FROM public.messaging_provider_identities
    WHERE tenant_id=tenant_value AND id=connection_value FOR UPDATE;
  IF NOT FOUND THEN
    IF action_value<>'BIND' OR confirmation IS NOT NULL
       OR connection_state NOT IN ('PROVISIONING','CONNECTING','WORKING','DEGRADED') THEN RETURN; END IF;
    INSERT INTO public.messaging_provider_identities
      (tenant_id,id,provider,identity_digest,connection_version,action)
      VALUES (tenant_value,connection_value,provider_value,digest_value,current_version,action_value)
      ON CONFLICT DO NOTHING RETURNING claim_id INTO claim;
    IF FOUND THEN status:='STARTED'; RETURN NEXT; END IF;
    RETURN;
  END IF;

  IF prior.provider<>provider_value OR prior.connection_version>current_version
     OR (prior.identity_digest IS NOT NULL AND prior.identity_digest<>digest_value) THEN RETURN; END IF;
  same_operation := prior.action=action_value AND prior.owner_claim_id IS NOT DISTINCT FROM owner_value;
  claim := prior.claim_id;
  IF confirmation IS NOT NULL THEN
    IF NOT same_operation OR confirmation<>claim OR prior.connection_version<>current_version THEN RETURN; END IF;
    IF NOT prior.confirmed THEN
      IF action_value='UNBIND' AND app.messaging_privacy_hold_active(
           tenant_value,'MESSAGING_CONNECTION',connection_value) THEN RETURN; END IF;
      UPDATE public.messaging_provider_identities
        SET confirmed=true,updated_at=clock_timestamp(),
            identity_digest=CASE WHEN action_value='BIND' THEN digest_value END
        WHERE tenant_id=tenant_value AND id=connection_value;
    END IF;
    status:='CONFIRMED'; RETURN NEXT; RETURN;
  END IF;

  IF same_operation AND prior.connection_version=current_version THEN
    status:=CASE WHEN prior.confirmed THEN 'CONFIRMED' ELSE 'PENDING' END;
    RETURN NEXT; RETURN;
  END IF;
  IF NOT prior.confirmed THEN
    -- A pause/version change while a request was in flight invalidates its
    -- completion token. Reconcile with fresh evidence, never start a second call.
    IF NOT same_operation THEN RETURN; END IF;
    status:='PENDING';
  ELSIF action_value='UNBIND' THEN
    IF prior.action<>'BIND' OR prior.claim_id<>owner_value
       OR app.messaging_privacy_hold_active(tenant_value,'MESSAGING_CONNECTION',connection_value)
       THEN RETURN; END IF;
    status:='STARTED';
  ELSE
    IF prior.connection_version>=current_version
       OR connection_state NOT IN ('PROVISIONING','CONNECTING','WORKING','DEGRADED') THEN RETURN; END IF;
    status:='STARTED';
  END IF;
  BEGIN
    UPDATE public.messaging_provider_identities
      SET claim_id=gen_random_uuid(),owner_claim_id=owner_value,identity_digest=digest_value,
          action=action_value,confirmed=false,connection_version=current_version,updated_at=clock_timestamp()
      WHERE tenant_id=tenant_value AND id=connection_value RETURNING claim_id INTO claim;
  EXCEPTION WHEN unique_violation THEN
    -- Reacquisition can lose to a new owner. Suppress all constraint details.
    RETURN;
  END;
  RETURN NEXT;
END $$;
ALTER FUNCTION app.transition_messaging_identity(uuid,uuid,text,uuid,text,text,text,uuid,uuid)
  OWNER TO wasalx_messaging_identity_executor;
REVOKE ALL ON FUNCTION app.transition_messaging_identity(uuid,uuid,text,uuid,text,text,text,uuid,uuid)
  FROM PUBLIC,wasalx_provisioner,wasalx_connector_worker;
GRANT EXECUTE ON FUNCTION app.transition_messaging_identity(uuid,uuid,text,uuid,text,text,text,uuid,uuid)
  TO wasalx_app;
