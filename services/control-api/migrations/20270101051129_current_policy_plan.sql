-- Resolve just the current plan. The application cannot read billing tables,
-- and the billing overview would also compute usage and load the entire catalog.
GRANT SELECT (tenant_id, plan_version_id, state) ON public.tenant_subscriptions TO wasalx_policy_writer;
GRANT SELECT (id, plan_id) ON public.billing_plan_versions TO wasalx_policy_writer;

CREATE FUNCTION app.current_policy_plan_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
  SELECT version.plan_id
    FROM public.tenant_subscriptions subscription
    JOIN public.billing_plan_versions version ON version.id = subscription.plan_version_id
   WHERE subscription.tenant_id = app.current_tenant_id()
     AND subscription.state <> 'CANCELLED'
$$;
ALTER FUNCTION app.current_policy_plan_id() OWNER TO wasalx_policy_writer;
REVOKE ALL ON FUNCTION app.current_policy_plan_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.current_policy_plan_id() TO wasalx_app;
