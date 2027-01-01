-- A target's events can be widely spaced in the append-only log. Keep its
-- list fields together without the chain hashes and request security metadata.
-- Block concurrent appends until both the backfill and its trigger are visible.
SET LOCAL row_security = off;
LOCK TABLE public.audit_events IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE public.audit_target_events AS
  SELECT tenant_id, id, created_at, chain_seq, actor_type, actor_id, action,
         target_type, target_id, previous_value, new_value, request_id, outcome
    FROM public.audit_events
   WHERE octet_length(app.audit_target_lookup_key(target_id)) <= 2048;

ALTER TABLE public.audit_target_events
  ADD PRIMARY KEY (tenant_id, chain_seq),
  ADD FOREIGN KEY (tenant_id, chain_seq) REFERENCES public.audit_events (tenant_id, chain_seq) ON DELETE CASCADE;
CREATE INDEX audit_target_events_key_time_idx ON public.audit_target_events (
  tenant_id, (app.audit_target_lookup_key(target_id) COLLATE "C"), created_at DESC, id DESC
);

ANALYZE public.audit_target_events;
ALTER TABLE public.audit_target_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_target_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.audit_target_events
  FOR SELECT USING (tenant_id = app.current_tenant_id());
REVOKE ALL ON public.audit_target_events FROM PUBLIC, wasalx_provisioner, wasalx_app;
GRANT SELECT ON public.audit_target_events TO wasalx_app;

-- Only copy accepted rows, including for multi-row inserts and ON CONFLICT.
CREATE FUNCTION app.project_audit_targets() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = off AS $$
BEGIN
  INSERT INTO public.audit_target_events
    SELECT tenant_id, id, created_at, chain_seq, actor_type, actor_id, action,
           target_type, target_id, previous_value, new_value, request_id, outcome
      FROM appended
     WHERE octet_length(app.audit_target_lookup_key(target_id)) <= 2048;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.project_audit_targets() FROM PUBLIC;
CREATE TRIGGER audit_events_project_targets AFTER INSERT ON public.audit_events
  REFERENCING NEW TABLE AS appended FOR EACH STATEMENT EXECUTE FUNCTION app.project_audit_targets();
