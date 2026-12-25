-- API keys let a workspace's own systems read its data without a staff session.
-- Only a SHA-256 digest of each 256-bit random key is stored.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='wasalx_developer_executor') THEN
    CREATE ROLE wasalx_developer_executor NOLOGIN BYPASSRLS;
  ELSE
    ALTER ROLE wasalx_developer_executor NOLOGIN BYPASSRLS;
  END IF;
END $$;

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND name !~ '[[:cntrl:]]'),
  key_sha256 text NOT NULL UNIQUE CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  key_hint text NOT NULL CHECK (length(key_hint) BETWEEN 4 AND 24),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 50),
  expires_at timestamptz,
  last_used_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (tenant_id,id)
);
CREATE TRIGGER tenant_actor_membership_guard BEFORE INSERT OR UPDATE OF created_by ON api_keys
  FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id,created_at DESC,id DESC);
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON api_keys FROM wasalx_app;
GRANT INSERT ON api_keys TO wasalx_app;
-- The application can store a digest but never read one back.
GRANT SELECT (id,tenant_id,name,key_hint,scopes,expires_at,last_used_at,created_by,created_at,revoked_at) ON api_keys TO wasalx_app;
GRANT UPDATE (last_used_at,revoked_at) ON api_keys TO wasalx_app;

GRANT USAGE ON SCHEMA public,app TO wasalx_developer_executor;
GRANT SELECT (id,tenant_id,key_sha256,scopes,expires_at,last_used_at,revoked_at) ON api_keys TO wasalx_developer_executor;
GRANT SELECT (id,state) ON tenants TO wasalx_developer_executor;

-- The key itself names the workspace, so this runs before a tenant context exists.
-- It answers only for the exact digest of a usable key and returns nothing else.
CREATE FUNCTION app.resolve_api_key(key_digest text)
RETURNS TABLE(tenant_id uuid,api_key_id uuid,scopes text[],touch_due boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT api_key.tenant_id,api_key.id,api_key.scopes,
         api_key.last_used_at IS NULL OR api_key.last_used_at<now()-interval '5 minutes'
    FROM public.api_keys api_key
    JOIN public.tenants tenant ON tenant.id=api_key.tenant_id
   WHERE api_key.key_sha256=key_digest AND api_key.revoked_at IS NULL
     AND (api_key.expires_at IS NULL OR api_key.expires_at>now())
     AND tenant.state='ACTIVE'
$$;
GRANT CREATE ON SCHEMA app TO wasalx_developer_executor;
ALTER FUNCTION app.resolve_api_key(text) OWNER TO wasalx_developer_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_developer_executor;
REVOKE ALL ON FUNCTION app.resolve_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_api_key(text) TO wasalx_app;

-- One wording of a delivery's state for API answers and webhook events.
CREATE FUNCTION app.public_delivery_status(state text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE state
    WHEN 'SENT' THEN 'sent' WHEN 'DELIVERED' THEN 'delivered' WHEN 'READ' THEN 'read'
    WHEN 'FAILED_TERMINAL' THEN 'failed' WHEN 'OUTCOME_UNKNOWN' THEN 'unknown'
    WHEN 'PRIVACY_CANCELLED' THEN 'cancelled' ELSE 'queued' END
$$;
-- Pure wording with no table access. Trigger conditions run it as whichever role made the change.
GRANT EXECUTE ON FUNCTION app.public_delivery_status(text) TO PUBLIC;
