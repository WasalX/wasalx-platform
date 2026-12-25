-- The support teams an invited person joins, with the access chosen for each. The help desk
-- gives them once the person has an account there and keeps a receipt for the invitation, so a
-- later manual change is never overwritten.
ALTER TABLE public.tenant_invitations
  ADD COLUMN teams jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(teams)='array' AND jsonb_array_length(teams)<=20),
  ADD COLUMN teams_attempted_at timestamptz,
  ADD COLUMN teams_applied_at timestamptz,
  -- Owners and administrators already manage every team, and an auditor has no help desk account.
  ADD CONSTRAINT tenant_invitations_teams_role
    CHECK (teams='[]' OR role IN ('supervisor','agent'));
GRANT SELECT (teams,teams_attempted_at,teams_applied_at),INSERT (teams),UPDATE (teams_attempted_at,teams_applied_at)
  ON public.tenant_invitations TO wasalx_app;
CREATE INDEX tenant_invitations_waiting_teams ON public.tenant_invitations (teams_attempted_at)
  WHERE state='ACCEPTED' AND teams_applied_at IS NULL AND teams<>'[]';

-- Invitations whose person has an active help desk account and still waits for their teams.
-- One attempt every five minutes and none after 30 days. Only the last invitation a person
-- accepted counts, so one from before they left gives nothing when they come back.
CREATE FUNCTION app.waiting_invitation_teams() RETURNS TABLE (tenant_id uuid,invitation_id uuid,attempted_at timestamptz)
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  SELECT invitation.tenant_id,invitation.id,invitation.teams_attempted_at
    FROM tenant_invitations invitation
    JOIN native_membership_projections person
      ON person.tenant_id=invitation.tenant_id AND person.user_id=invitation.accepted_by
   WHERE invitation.state='ACCEPTED' AND invitation.teams_applied_at IS NULL AND invitation.teams<>'[]'
     AND invitation.accepted_at>now()-interval '30 days'
     AND (invitation.teams_attempted_at IS NULL OR invitation.teams_attempted_at<now()-interval '5 minutes')
     AND person.sync_state='READY' AND person.member_state='ACTIVE' AND person.role IN ('supervisor','agent')
     AND person.native_user_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM tenant_invitations later
       WHERE later.tenant_id=invitation.tenant_id AND later.accepted_by=invitation.accepted_by
         AND later.accepted_at>invitation.accepted_at)
$$;
REVOKE ALL ON FUNCTION app.waiting_invitation_teams() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.waiting_invitation_teams() TO wasalx_app,wasalx_tenant_admin_writer;

-- Discovery returns only tenant UUIDs, never identities.
CREATE FUNCTION app.pending_invitation_team_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT waiting.tenant_id FROM app.waiting_invitation_teams() waiting
   GROUP BY waiting.tenant_id
   ORDER BY min(waiting.attempted_at) NULLS FIRST,waiting.tenant_id LIMIT 25
$$;
ALTER FUNCTION app.pending_invitation_team_tenants() OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.pending_invitation_team_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pending_invitation_team_tenants() TO wasalx_app;
