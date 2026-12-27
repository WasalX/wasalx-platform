-- wasalx:non-transactional
-- app.resolve_oidc_memberships looks up one person's workspaces on every sign-in check.
CREATE INDEX CONCURRENTLY IF NOT EXISTS tenant_memberships_user_idx
  ON tenant_memberships (user_id);

-- wasalx:statement-break
-- app.pending_native_membership_tenants: how long each workspace has waited.
CREATE INDEX CONCURRENTLY IF NOT EXISTS native_membership_projections_pending_idx
  ON native_membership_projections (tenant_id, updated_at)
  WHERE sync_state='PENDING';

-- wasalx:statement-break
-- app.waiting_invitation_teams checks for a later invitation of the same person.
CREATE INDEX CONCURRENTLY IF NOT EXISTS tenant_invitations_accepted_person_idx
  ON tenant_invitations (tenant_id, accepted_by, accepted_at)
  WHERE accepted_by IS NOT NULL;

-- wasalx:statement-break
-- app.expire_meta_signup_attempts: attempts that can still expire.
CREATE INDEX CONCURRENTLY IF NOT EXISTS meta_signup_attempts_open_expiry_idx
  ON meta_signup_attempts (expires_at)
  WHERE connection_id IS NULL
    AND status IN ('AWAITING_AUTHORIZATION','SELECTION_REQUIRED','NUMBER_REQUIRED','ACTION_REQUIRED');

-- wasalx:statement-break
-- app.expire_meta_signup_attempts: finished attempts whose details are not removed yet.
CREATE INDEX CONCURRENTLY IF NOT EXISTS meta_signup_attempts_retained_idx
  ON meta_signup_attempts (created_at)
  WHERE status IN ('COMPLETED','CANCELLED','EXPIRED','FAILED')
    AND (name<>'[removed]' OR choices<>'[]'::jsonb OR credential_metadata IS NOT NULL);

-- wasalx:statement-break
-- app.resolve_meta_lifecycle_routes and app.resolve_meta_routing_routes
CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_sessions_meta_account_idx
  ON provider_sessions ((provider_state_data->>'wabaId'))
  WHERE provider_state_data->>'wabaId' IS NOT NULL;

-- wasalx:statement-break
-- app.purge_expired_unmatched_events runs under row-level security, where the planner
-- may search an index on CASE but not on COALESCE.
CREATE INDEX CONCURRENTLY IF NOT EXISTS event_inbox_unmatched_retention_idx
  ON event_inbox (tenant_id, (CASE WHEN processed_at IS NULL THEN received_at ELSE processed_at END))
  WHERE status IN ('UNMATCHED','IGNORED','DUPLICATE','REDACTED');

-- wasalx:statement-break
-- app.purge_expired_unmatched_events, and the foreign key check for each deleted event.
CREATE INDEX CONCURRENTLY IF NOT EXISTS normalized_messages_event_idx
  ON normalized_messages (tenant_id, event_inbox_id);

-- wasalx:statement-break
-- The foreign key check for each deleted event.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_receipts_event_idx
  ON delivery_receipts (tenant_id, event_inbox_id);

-- wasalx:statement-break
-- The foreign key check for each deleted event. Few deliveries have a source event.
CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_outbox_source_event_idx
  ON delivery_outbox (tenant_id, meta_routing_source_event_id)
  WHERE meta_routing_source_event_id IS NOT NULL;

-- wasalx:statement-break
-- The foreign key check for each deleted event.
CREATE INDEX CONCURRENTLY IF NOT EXISTS bot_action_jobs_source_event_idx
  ON bot_action_jobs (tenant_id, source_event_id)
  WHERE source_event_id IS NOT NULL;
