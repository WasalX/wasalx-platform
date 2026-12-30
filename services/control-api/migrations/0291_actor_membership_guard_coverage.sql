-- Restore actor-membership enforcement for user foreign keys added without
-- the canonical tenant guard in earlier migrations.
CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT OR UPDATE OF user_id ON public.platform_notice_acknowledgements
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('user_id');

CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT OR UPDATE OF created_by ON public.messaging_connection_revisions
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');
