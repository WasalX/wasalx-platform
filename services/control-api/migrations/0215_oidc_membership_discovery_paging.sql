CREATE FUNCTION app.resolve_oidc_memberships(subject_value text, after_name text, after_tenant uuid, page_limit integer)
RETURNS TABLE (
  user_id uuid,email text,display_name text,tenant_id uuid,tenant_name text,
  tenant_slug text,tenant_state text,membership_role text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
  SELECT u.id,u.email,u.display_name,t.id,t.name,t.slug,t.state,m.role
    FROM public.users u
    JOIN public.tenant_memberships m ON m.user_id=u.id
    JOIN public.tenants t ON t.id=m.tenant_id
   WHERE u.oidc_subject=subject_value
     AND m.state='ACTIVE'
     AND t.state IN ('ACTIVE','PROVISIONING')
     AND (after_tenant IS NULL OR (t.name,t.id) > (after_name,after_tenant))
   ORDER BY t.name,t.id
   LIMIT LEAST(GREATEST(page_limit,1),201)
$$;
ALTER FUNCTION app.resolve_oidc_memberships(text,text,uuid,integer) OWNER TO wasalx_identity_reader;
REVOKE ALL ON FUNCTION app.resolve_oidc_memberships(text,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_oidc_memberships(text,text,uuid,integer) TO wasalx_app;

CREATE OR REPLACE FUNCTION app.resolve_oidc_memberships(subject_value text)
RETURNS TABLE (
  user_id uuid,email text,display_name text,tenant_id uuid,tenant_name text,
  tenant_slug text,tenant_state text,membership_role text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
  SELECT * FROM app.resolve_oidc_memberships(subject_value,NULL::text,NULL::uuid,100)
$$;
