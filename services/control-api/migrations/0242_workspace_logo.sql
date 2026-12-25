BEGIN;

-- One small PNG for each workspace. The portal shrinks the chosen picture before it is sent.
CREATE TABLE workspace_logos (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  image bytea NOT NULL CHECK (octet_length(image) BETWEEN 1 AND 200000),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE workspace_logos ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_logos FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workspace_logos
  USING (tenant_id=app.current_tenant_id())
  WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON workspace_logos FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON workspace_logos TO wasalx_app;

-- Closing a workspace keeps its row, so what names or pictures it for members goes when the closing ends.
CREATE FUNCTION app.remove_closed_workspace_presentation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  DELETE FROM public.workspace_logos WHERE tenant_id=NEW.tenant_id;
  UPDATE public.tenant_settings SET contact_email=NULL WHERE tenant_id=NEW.tenant_id AND contact_email IS NOT NULL;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.remove_closed_workspace_presentation() FROM PUBLIC;
CREATE TRIGGER workspace_closures_remove_presentation
AFTER UPDATE OF state ON workspace_closures
FOR EACH ROW WHEN (NEW.state='CLOSED' AND OLD.state<>'CLOSED')
EXECUTE FUNCTION app.remove_closed_workspace_presentation();

COMMIT;
