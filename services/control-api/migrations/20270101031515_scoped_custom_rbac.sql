CREATE TABLE custom_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80), permissions text[] NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','ARCHIVED')), revision bigint NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES users(id), updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (tenant_id,name), UNIQUE (tenant_id,id),
  CHECK (permissions <@ ARRAY['team:read','team:write','team:invite','settings:read','settings:write']::text[])
);
CREATE TABLE scoped_role_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
  user_id uuid NOT NULL, role_id uuid NOT NULL, scope text NOT NULL CHECK (scope IN ('TENANT','TEAM','MAILBOX')),
  scope_id text, state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','REVOKED')), revision bigint NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES users(id), updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,user_id) REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,role_id) REFERENCES custom_roles(tenant_id,id) ON DELETE CASCADE,
  CHECK ((scope='TENANT' AND scope_id IS NULL) OR (scope <> 'TENANT' AND scope_id IS NOT NULL AND length(btrim(scope_id)) BETWEEN 1 AND 128 AND scope_id=btrim(scope_id)))
);
ALTER TABLE custom_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_roles USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
ALTER TABLE scoped_role_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE scoped_role_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON scoped_role_bindings USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
CREATE INDEX scoped_role_bindings_effective_idx ON scoped_role_bindings(tenant_id,user_id,scope,scope_id) WHERE state='ACTIVE';
CREATE UNIQUE INDEX scoped_role_bindings_active ON scoped_role_bindings(tenant_id,user_id,role_id,scope,scope_id) NULLS NOT DISTINCT WHERE state='ACTIVE';
-- Cancel the default table privileges from 0008. Provisioning does not manage grants.
REVOKE ALL ON custom_roles, scoped_role_bindings FROM wasalx_provisioner;
GRANT SELECT, INSERT, UPDATE ON custom_roles, scoped_role_bindings TO wasalx_app;
