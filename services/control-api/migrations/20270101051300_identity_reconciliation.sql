-- A job survives both directions. Only the Keycloak extension can attest that
-- this installation actually changed an enabled account to disabled.
ALTER TABLE public.identity_offboarding_jobs
  ADD COLUMN authority uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  ADD COLUMN logout_required boolean NOT NULL DEFAULT false,
  ADD COLUMN restore_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN last_outcome text;

GRANT SELECT (subject,user_id,revision,restore_requested,state),
  UPDATE (restore_requested,state,attempts,available_at,lease_until,
  claim_token,completed_at,last_error_code,updated_at,revision)
  ON public.identity_offboarding_jobs TO wasalx_tenant_admin_writer;

-- Invitation inserts already hold the identity lock from 0298. Take it for
-- state changes as well. A rollback publishes neither membership nor work.
CREATE FUNCTION app.reconcile_restored_membership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET row_security=off AS $$
DECLARE identity_subject text;
BEGIN
  IF TG_OP='UPDATE' AND OLD.state='ACTIVE' THEN RETURN NEW; END IF;
  SELECT oidc_subject INTO STRICT identity_subject FROM public.users WHERE id=NEW.user_id;
  PERFORM app.lock_identity_membership_writes(identity_subject);
  -- Re-arm once per loss, including a bulk grant of several memberships.
  -- Preserve any pending logout across this change of direction.
  UPDATE public.identity_offboarding_jobs
     SET state='PENDING',revision=revision+1,attempts=0,available_at=now(),restore_requested=true,
         claim_token=NULL,lease_until=NULL,completed_at=NULL,last_error_code=NULL,updated_at=now()
   WHERE subject=identity_subject AND user_id=NEW.user_id
     AND (NOT restore_requested OR state='FAILED_TERMINAL');
  RETURN NEW;
END;
$$;
ALTER FUNCTION app.reconcile_restored_membership() OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.reconcile_restored_membership() FROM PUBLIC;
CREATE TRIGGER tenant_memberships_identity_restore
AFTER INSERT OR UPDATE OF state ON public.tenant_memberships
FOR EACH ROW WHEN (NEW.state='ACTIVE') EXECUTE FUNCTION app.reconcile_restored_membership();
