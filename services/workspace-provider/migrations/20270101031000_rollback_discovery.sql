-- The provider can run in a separate database. Discovery needs neither a
-- control-plane scheduler role nor a role that can bypass forced RLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'wasalx_provider_rollback_reader') THEN
    CREATE ROLE wasalx_provider_rollback_reader NOLOGIN NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'wasalx_provider_rollback_reader'
      AND (rolcanlogin OR rolbypassrls OR rolsuper)
  ) OR pg_has_role('wasalx_workspace_provider_runtime', 'wasalx_provider_rollback_reader', 'MEMBER') THEN
    RAISE EXCEPTION 'unsafe provider rollback reader';
  END IF;
END
$$;

-- The original PUBLIC policy calls current_tenant_id() even for a scheduler.
-- Keep its USING and WITH CHECK predicates intact for the runtime.
ALTER POLICY tenant_isolation ON workspace_provider.operations
TO wasalx_workspace_provider_runtime;
CREATE POLICY rollback_discovery ON workspace_provider.operations
FOR SELECT TO wasalx_provider_rollback_reader
USING (state = 'ROLLBACK_PENDING');
GRANT USAGE,
CREATE ON SCHEMA workspace_provider TO wasalx_provider_rollback_reader;
GRANT SELECT (tenant_id, state, claim_expires_at, updated_at)
ON workspace_provider.operations TO wasalx_provider_rollback_reader;

CREATE FUNCTION workspace_provider.due_rollback_tenants(batch_size integer)
RETURNS TABLE (tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'invalid rollback batch size' USING ERRCODE = '22023';
  END IF;
  -- One ID per due slot, including abandoned final attempts for terminalization.
  RETURN QUERY
    SELECT op.tenant_id
    FROM workspace_provider.operations AS op
    WHERE op.state = 'ROLLBACK_PENDING'
      AND (op.claim_expires_at IS NULL OR op.claim_expires_at <= statement_timestamp())
    ORDER BY op.updated_at, op.tenant_id
    LIMIT batch_size;
END
$$;

REVOKE ALL ON FUNCTION workspace_provider.due_rollback_tenants(
    integer
) FROM public;
GRANT EXECUTE ON FUNCTION workspace_provider.due_rollback_tenants(integer)
TO wasalx_workspace_provider_runtime;
ALTER FUNCTION workspace_provider.due_rollback_tenants(integer)
OWNER TO wasalx_provider_rollback_reader;
REVOKE CREATE ON SCHEMA workspace_provider FROM wasalx_provider_rollback_reader;
