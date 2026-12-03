CREATE FUNCTION app.audit_target_key(target text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN CASE
  WHEN target COLLATE "C" ~ '^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$'
    THEN lower(target COLLATE "C")
  ELSE target
END;

CREATE FUNCTION app.canonicalize_audit_event_target()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.target_id := app.audit_target_key(NEW.target_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app.canonicalize_audit_event_target() FROM PUBLIC;

CREATE TRIGGER audit_event_target_id_canonicalize
BEFORE INSERT ON public.audit_events
FOR EACH ROW EXECUTE FUNCTION app.canonicalize_audit_event_target();
