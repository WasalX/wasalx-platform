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

COMMIT;
