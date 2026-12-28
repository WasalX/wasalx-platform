-- wasalx:non-transactional
-- Pending membership claims scan per-tenant queue order without touching steady-state READY rows.
CREATE INDEX CONCURRENTLY IF NOT EXISTS native_membership_projections_pending_idx
  ON public.native_membership_projections (tenant_id, updated_at, user_id)
  WHERE sync_state = 'PENDING';

-- wasalx:statement-break
-- Team invitation list fetches the latest email delivery per invitation without sorting the tenant outbox.
CREATE INDEX CONCURRENTLY IF NOT EXISTS tenant_invitation_email_outbox_latest_idx
  ON public.tenant_invitation_email_outbox (tenant_id, invitation_id, created_at DESC, id DESC);

-- wasalx:statement-break
-- Rule-set activation locks and migrates bindings by (tenant_id, rule_set_id) without scanning all tenants.
CREATE INDEX CONCURRENTLY IF NOT EXISTS group_bindings_tenant_rule_set_idx
  ON public.group_bindings (tenant_id, rule_set_id, whatsapp_group_id);
