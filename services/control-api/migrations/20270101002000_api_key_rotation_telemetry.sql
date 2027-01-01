-- API key successor rotation, tenant policy and bounded operational counters.
ALTER TABLE tenant_settings
  ADD COLUMN api_key_non_expiring_allowed boolean NOT NULL DEFAULT true,
  ADD COLUMN api_key_rotation_grace_seconds integer NOT NULL DEFAULT 3600
    CHECK (api_key_rotation_grace_seconds BETWEEN 0 AND 604800);

ALTER TABLE api_keys
  ADD COLUMN successor_id uuid,
  ADD COLUMN overlap_expires_at timestamptz,
  ADD COLUMN rate_limit_per_minute integer
    CHECK (rate_limit_per_minute IS NULL OR rate_limit_per_minute BETWEEN 1 AND 100000),
  ADD COLUMN request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  ADD COLUMN error_count bigint NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  ADD COLUMN quota_exceeded_count bigint NOT NULL DEFAULT 0 CHECK (quota_exceeded_count >= 0),
  ADD CONSTRAINT api_keys_successor_same_tenant_fk
    FOREIGN KEY (tenant_id, successor_id) REFERENCES api_keys(tenant_id, id),
  ADD CONSTRAINT api_keys_overlap_requires_successor
    CHECK (overlap_expires_at IS NULL OR successor_id IS NOT NULL);

CREATE INDEX api_keys_successor_idx ON api_keys (tenant_id, successor_id)
  WHERE successor_id IS NOT NULL;

GRANT SELECT (rate_limit_per_minute,successor_id,overlap_expires_at,request_count,error_count,quota_exceeded_count)
  ON api_keys TO wasalx_app;
GRANT UPDATE (successor_id,overlap_expires_at,rate_limit_per_minute,request_count,error_count,quota_exceeded_count)
  ON api_keys TO wasalx_app;

GRANT SELECT (rate_limit_per_minute,successor_id,overlap_expires_at)
  ON api_keys TO wasalx_developer_executor;

DROP FUNCTION app.resolve_api_key(text);
CREATE FUNCTION app.resolve_api_key(key_digest text)
RETURNS TABLE(tenant_id uuid,api_key_id uuid,scopes text[],touch_due boolean,rate_limit_per_minute integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
  SELECT api_key.tenant_id,api_key.id,api_key.scopes,
         api_key.last_used_at IS NULL OR api_key.last_used_at<now()-interval '5 minutes',
         api_key.rate_limit_per_minute
    FROM public.api_keys api_key
    JOIN public.tenants tenant ON tenant.id=api_key.tenant_id
   WHERE api_key.key_sha256=key_digest
     AND (api_key.revoked_at IS NULL OR
          (api_key.successor_id IS NOT NULL AND api_key.overlap_expires_at>now()))
     AND (api_key.expires_at IS NULL OR api_key.expires_at>now())
     AND tenant.state='ACTIVE'
$$;
GRANT CREATE ON SCHEMA app TO wasalx_developer_executor;
ALTER FUNCTION app.resolve_api_key(text) OWNER TO wasalx_developer_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_developer_executor;
REVOKE ALL ON FUNCTION app.resolve_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_api_key(text) TO wasalx_app;
