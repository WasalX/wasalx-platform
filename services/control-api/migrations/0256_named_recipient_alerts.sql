-- An alert that only the named people get, once for each key. The key stays
-- used after the alert is read or over, so a repeated request changes nothing.
ALTER TABLE notification_events
  ADD COLUMN user_ids uuid[] CHECK (cardinality(user_ids) BETWEEN 1 AND 500);

CREATE FUNCTION app.raise_notification_once(
  kind_value text,key_value text,user_ids_value uuid[],params_value jsonb
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE tenant_value uuid := app.current_tenant_id();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('notification-once:'||tenant_value::text,0));
  IF EXISTS (
    SELECT 1 FROM public.notification_events event
     WHERE event.tenant_id=tenant_value AND event.action='RAISE'
       AND event.kind=kind_value AND event.dedupe_key=key_value
    UNION ALL
    SELECT 1 FROM public.notifications alert
     WHERE alert.tenant_id=tenant_value AND alert.kind=kind_value AND alert.dedupe_key=key_value
  ) THEN
    RETURN false;
  END IF;
  INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key,params,user_ids)
  VALUES (tenant_value,'RAISE',kind_value,key_value,params_value,user_ids_value);
  RETURN true;
END;
$$;
ALTER FUNCTION app.raise_notification_once(text,text,uuid[],jsonb) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.raise_notification_once(text,text,uuid[],jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.raise_notification_once(text,text,uuid[],jsonb) TO wasalx_app;

-- Finds an earlier alert of a key without reading every alert of the workspace.
CREATE INDEX notifications_key_idx ON notifications (tenant_id,kind,dedupe_key);
