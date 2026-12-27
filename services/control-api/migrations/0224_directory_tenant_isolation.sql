-- Organizations and people are global rows, so the app role could read all of them.
-- Limit it to the current workspace. Sign-in, invitations and provisioning run
-- through definer functions whose owners bypass row-level security.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants
  USING (id = app.current_tenant_id())
  WITH CHECK (id = app.current_tenant_id());

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.users
  USING (
    EXISTS (
      SELECT 1 FROM public.tenant_memberships AS membership
      WHERE membership.tenant_id = app.current_tenant_id() AND membership.user_id = users.id
    ) OR EXISTS (
      SELECT 1 FROM public.native_membership_projections AS projection
      WHERE projection.tenant_id = app.current_tenant_id() AND projection.user_id = users.id
    )
  );

-- Audit history keeps the names of people who left the workspace. The policy
-- above hides them, so resolve a name only when this workspace's history has it.
CREATE FUNCTION app.audit_actor_display_name(actor_value text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp AS $$
  SELECT person.display_name FROM public.users AS person
  WHERE person.id = CASE
      WHEN actor_value ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN actor_value::uuid
    END
    AND EXISTS (
      SELECT 1 FROM public.audit_events AS audit
      WHERE audit.tenant_id = app.current_tenant_id() AND audit.actor_id = actor_value
    )
$$;
REVOKE ALL ON FUNCTION app.audit_actor_display_name(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_actor_display_name(text) TO wasalx_app;
