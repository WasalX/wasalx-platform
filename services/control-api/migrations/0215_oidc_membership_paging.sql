CREATE FUNCTION app.resolve_oidc_memberships(
    subject_value text,
    after_tenant_id uuid,
    after_name_sha256 text,
    requested_tenant_id uuid,
    current_tenant_id uuid
)
RETURNS TABLE (
    user_id uuid,
    email text,
    display_name text,
    tenant_id uuid,
    tenant_name text,
    tenant_slug text,
    tenant_state text,
    membership_role text,
    mfa_required_roles text[],
    session_timeout_minutes integer,
    boundary_valid boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    WITH account AS (
        SELECT u.id, u.email, u.display_name
        FROM public.users AS u
        WHERE u.oidc_subject = subject_value
    ), eligible AS NOT MATERIALIZED (
        SELECT t.id, t.name, t.slug, t.state, m.role
        FROM account AS a
        INNER JOIN public.tenant_memberships AS m ON m.user_id = a.id
        INNER JOIN public.tenants AS t ON t.id = m.tenant_id
        WHERE m.state = 'ACTIVE' AND t.state IN ('ACTIVE', 'PROVISIONING')
    ), boundary AS (
        SELECT e.id, e.name
        FROM eligible AS e
        WHERE e.id = after_tenant_id
          AND encode(sha256(convert_to(e.name, 'UTF8')), 'hex') = after_name_sha256
    ), page AS (
        SELECT e.id, e.name, e.slug, e.state, e.role
        FROM eligible AS e
        WHERE requested_tenant_id IS NULL
          AND e.id IS DISTINCT FROM current_tenant_id
          AND (after_tenant_id IS NULL OR (e.name, e.id) > (
              SELECT anchor.name, anchor.id
              FROM boundary AS anchor
          ))
        ORDER BY e.name, e.id
        LIMIT 101
    ), memberships AS (
        SELECT e.id, e.name, e.slug, e.state, e.role, TRUE AS selected
        FROM eligible AS e
        WHERE e.id = COALESCE(requested_tenant_id, current_tenant_id)
        UNION ALL
        SELECT p.id, p.name, p.slug, p.state, p.role, FALSE AS selected
        FROM page AS p
    )
    SELECT a.id, a.email, a.display_name, m.id, m.name, m.slug, m.state, m.role,
           s.active_mfa_required_roles, s.active_session_timeout_minutes,
           after_tenant_id IS NULL OR EXISTS (SELECT 1 FROM boundary)
    FROM account AS a
    LEFT JOIN memberships AS m ON TRUE
    LEFT JOIN public.tenant_settings AS s ON s.tenant_id = m.id
    WHERE EXISTS (
        SELECT 1
        FROM eligible AS e
        WHERE COALESCE(requested_tenant_id, current_tenant_id) IS NULL
           OR e.id = COALESCE(requested_tenant_id, current_tenant_id)
    )
    ORDER BY m.selected DESC, m.name, m.id
$$;

GRANT SELECT (tenant_id, active_mfa_required_roles, active_session_timeout_minutes)
ON public.tenant_settings TO wasalx_identity_reader;
GRANT CREATE ON SCHEMA app TO wasalx_identity_reader;
ALTER FUNCTION app.resolve_oidc_memberships(text, uuid, text, uuid, uuid) OWNER TO wasalx_identity_reader;
REVOKE CREATE ON SCHEMA app FROM wasalx_identity_reader;
REVOKE ALL ON FUNCTION app.resolve_oidc_memberships(text, uuid, text, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_oidc_memberships(text, uuid, text, uuid, uuid) TO wasalx_app;

CREATE OR REPLACE FUNCTION app.resolve_oidc_memberships(subject_value text)
RETURNS TABLE (
    user_id uuid,
    email text,
    display_name text,
    tenant_id uuid,
    tenant_name text,
    tenant_slug text,
    tenant_state text,
    membership_role text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT m.user_id, m.email, m.display_name, m.tenant_id, m.tenant_name,
           m.tenant_slug, m.tenant_state, m.membership_role
    FROM app.resolve_oidc_memberships(subject_value, NULL, NULL, NULL, NULL) AS m
    WHERE m.tenant_id IS NOT NULL
    ORDER BY m.tenant_name, m.tenant_id
    LIMIT 100
$$;
