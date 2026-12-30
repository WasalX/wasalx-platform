-- Keep the remote team-grant outcome durable so a partial grant is visible to
-- operators and can be retried after the missing help-desk teams are restored.
ALTER TABLE public.tenant_invitations
  ADD COLUMN teams_result jsonb
    CHECK (teams_result IS NULL OR (
      jsonb_typeof(teams_result)='object'
      AND teams_result->>'state' IN ('APPLIED','PARTIAL')
      AND jsonb_typeof(teams_result->'requested_team_ids')='array'
      AND jsonb_typeof(teams_result->'applied_team_ids')='array'
      AND jsonb_typeof(teams_result->'missing_team_ids')='array'
    ));
GRANT SELECT (teams_result),UPDATE (teams_result)
  ON public.tenant_invitations TO wasalx_app;

-- The release table must apply its policies to its owner as well as callers.
ALTER TABLE public.platform_releases FORCE ROW LEVEL SECURITY;
