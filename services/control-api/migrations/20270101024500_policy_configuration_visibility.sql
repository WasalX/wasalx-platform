-- Only the non-login owner of the resolver and save functions may see global
-- rows. Platform writes run without a tenant, so an unset context must match
-- no tenant rows without preventing the writer from reaching SYSTEM and PLAN.
ALTER POLICY policy_configuration_versions_visible ON public.policy_configuration_versions
  USING ((tenant_id IS NULL AND CURRENT_USER = 'wasalx_policy_writer')
         OR tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ((tenant_id IS NULL AND CURRENT_USER = 'wasalx_policy_writer')
              OR tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER POLICY policy_configuration_heads_visible ON public.policy_configuration_heads
  USING ((tenant_id IS NULL AND CURRENT_USER = 'wasalx_policy_writer')
         OR tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ((tenant_id IS NULL AND CURRENT_USER = 'wasalx_policy_writer')
              OR tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
