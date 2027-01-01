-- Privacy erasure is complete before suspension. Waiting for storage removal
-- must not reopen the workspace or replace its suspended provisioning task.
CREATE OR REPLACE FUNCTION app.guard_closed_workspace_resume()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.workspace_closures
    WHERE tenant_id=NEW.tenant_id AND state IN ('STOPPING','STORAGE_REMOVAL_BLOCKED','REMOVING','CLOSED')) THEN
    RAISE EXCEPTION 'a closed workspace cannot be reactivated' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
