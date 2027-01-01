-- A creator may leave before another member edits or revokes a role or binding.
-- Revalidate the creator only on new attribution, including a change of tenant.
-- Keep the shared guard strict for every other table and for every updater.
CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT ON public.custom_roles
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by', 'updated_by');

CREATE TRIGGER tenant_creator_membership_guard
BEFORE UPDATE ON public.custom_roles
FOR EACH ROW WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.created_by IS DISTINCT FROM NEW.created_by)
EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');

CREATE TRIGGER tenant_updater_membership_guard
BEFORE UPDATE ON public.custom_roles
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('updated_by');

CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT ON public.scoped_role_bindings
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by', 'updated_by');

CREATE TRIGGER tenant_creator_membership_guard
BEFORE UPDATE ON public.scoped_role_bindings
FOR EACH ROW WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.created_by IS DISTINCT FROM NEW.created_by)
EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');

CREATE TRIGGER tenant_updater_membership_guard
BEFORE UPDATE ON public.scoped_role_bindings
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('updated_by');
