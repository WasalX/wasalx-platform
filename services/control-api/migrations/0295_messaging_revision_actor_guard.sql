-- Messaging revisions were added after the generic actor guard sweep. Bind
-- their author identity to the same tenant membership invariant explicitly.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.messaging_connection_revisions revision
     WHERE revision.created_by IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.tenant_memberships membership
          WHERE membership.tenant_id=revision.tenant_id
            AND membership.user_id=revision.created_by
       )
  ) THEN
    RAISE EXCEPTION 'cross-tenant actor attribution exists in messaging_connection_revisions'
      USING ERRCODE='23503';
  END IF;
END
$$;

CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT OR UPDATE OF tenant_id,created_by
ON public.messaging_connection_revisions
FOR EACH ROW
EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');
