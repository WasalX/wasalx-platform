-- Tells staff when their data will be deleted, and ends the alert when the
-- grace period ends or the closing is cancelled. Closings move without a
-- workspace context, so this queues the alert for the closing's own workspace.
CREATE FUNCTION app.alert_workspace_closing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp
SET row_security=off AS $$
BEGIN
  INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key,params)
  VALUES (NEW.tenant_id,CASE WHEN NEW.state='GRACE' THEN 'RAISE' ELSE 'RESOLVE' END,
    'workspace.closing',NEW.id::text,CASE WHEN NEW.state='GRACE'
      THEN jsonb_build_object('date',to_char(NEW.delete_after AT TIME ZONE 'UTC','YYYY-MM-DD'))
      ELSE '{}'::jsonb END);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.alert_workspace_closing() FROM PUBLIC;

CREATE TRIGGER workspace_closures_alert_staff
AFTER UPDATE OF state ON public.workspace_closures
FOR EACH ROW WHEN (NEW.state<>OLD.state AND 'GRACE' IN (NEW.state,OLD.state))
EXECUTE FUNCTION app.alert_workspace_closing();
