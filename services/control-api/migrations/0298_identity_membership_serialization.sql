-- Serialize every membership mutation for one identity across all workspaces.
-- The tenant lock alone cannot prevent an invitation in another workspace from
-- racing the final-membership offboarding decision.
CREATE FUNCTION app.lock_identity_membership_writes(subject_value text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
BEGIN
  IF subject_value IS NULL OR length(subject_value) NOT BETWEEN 1 AND 320
    OR subject_value ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'identity subject is invalid' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('identity-membership:'||subject_value,0));
END;
$$;
ALTER FUNCTION app.lock_identity_membership_writes(text) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.lock_identity_membership_writes(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_identity_membership_writes(text) TO wasalx_app;

-- Invitation acceptance already takes the tenant membership lock. This trigger
-- takes the identity lock in that same transaction before creating the row.
CREATE FUNCTION app.lock_identity_membership_insert()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
DECLARE subject_value text;
BEGIN
  SELECT oidc_subject INTO subject_value FROM users WHERE id=NEW.user_id;
  IF subject_value IS NULL THEN
    RAISE EXCEPTION 'identity is missing' USING ERRCODE='23503';
  END IF;
  PERFORM app.lock_identity_membership_writes(subject_value);
  RETURN NEW;
END;
$$;
ALTER FUNCTION app.lock_identity_membership_insert() OWNER TO wasalx_tenant_admin_writer;
DROP TRIGGER IF EXISTS tenant_memberships_identity_serialization ON tenant_memberships;
CREATE TRIGGER tenant_memberships_identity_serialization
BEFORE INSERT ON tenant_memberships
FOR EACH ROW EXECUTE FUNCTION app.lock_identity_membership_insert();
