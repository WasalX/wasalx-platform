-- A person changes their own name. It is one name for every workspace they are
-- in, so linked help-desk accounts in the other workspaces are updated too.
CREATE FUNCTION app.rename_own_account(user_value uuid,subject_value text,name_value text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
BEGIN
  IF name_value IS NULL OR name_value<>btrim(name_value)
    OR length(name_value) NOT BETWEEN 1 AND 120 OR name_value ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'the name is invalid' USING ERRCODE='22023';
  END IF;
  -- Only for the signed-in person, from a workspace they are active in.
  UPDATE users person SET display_name=name_value
   WHERE person.id=user_value AND person.oidc_subject=subject_value
     AND EXISTS (
       SELECT 1 FROM tenant_memberships membership
        WHERE membership.tenant_id=app.current_tenant_id()
          AND membership.user_id=person.id AND membership.state='ACTIVE'
     );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the account is not active in this workspace' USING ERRCODE='42501';
  END IF;
  UPDATE native_membership_projections projection
     SET display_name=name_value,updated_at=now(),
         revision=projection.revision+(projection.native_user_id IS NOT NULL)::int,
         sync_state=CASE WHEN projection.native_user_id IS NOT NULL THEN 'PENDING' ELSE projection.sync_state END
   WHERE projection.user_id=user_value AND projection.member_state<>'REMOVED'
     AND projection.display_name<>name_value;
END;
$$;

GRANT SELECT ON native_membership_projections TO wasalx_tenant_admin_writer;
GRANT UPDATE (display_name,revision,sync_state,updated_at) ON native_membership_projections TO wasalx_tenant_admin_writer;
ALTER FUNCTION app.rename_own_account(uuid,text,text) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.rename_own_account(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rename_own_account(uuid,text,text) TO wasalx_app;

-- Password changes and new authenticator apps happen at the identity provider.
-- Its history is copied into the audit log of each workspace the person was in,
-- and this is how far the copy has come. It holds no tenant data.
CREATE TABLE sign_in_history_cursor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  recorded_through timestamptz NOT NULL
);
REVOKE ALL ON sign_in_history_cursor FROM PUBLIC;
GRANT SELECT ON sign_in_history_cursor TO wasalx_app;
GRANT SELECT,INSERT,UPDATE ON sign_in_history_cursor TO wasalx_tenant_admin_writer;

-- Reading the same events again adds nothing, so an interrupted copy just repeats.
CREATE FUNCTION app.record_sign_in_changes(changes jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(changes) change(id text,subject text,kind text,at timestamptz)
     WHERE change.id IS NULL OR change.subject IS NULL OR change.at IS NULL
       OR change.kind IS NULL OR change.kind NOT IN ('password_changed','authenticator_added')
  ) THEN
    RAISE EXCEPTION 'the sign-in change is invalid' USING ERRCODE='22023';
  END IF;
  INSERT INTO audit_events (id,tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
  SELECT md5(membership.tenant_id::text||':'||change.id)::uuid,membership.tenant_id,'USER',person.id::text,
         'account.'||change.kind,'user',person.id::text,change.id,change.at
    FROM jsonb_to_recordset(changes) change(id text,subject text,kind text,at timestamptz)
    JOIN users person ON person.oidc_subject=change.subject
    JOIN tenant_memberships membership ON membership.user_id=person.id
     AND membership.state='ACTIVE' AND membership.created_at<=change.at
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO sign_in_history_cursor AS history (recorded_through)
  SELECT max(change.at) FROM jsonb_to_recordset(changes) change(at timestamptz)
  HAVING max(change.at) IS NOT NULL
  ON CONFLICT (singleton) DO UPDATE
    SET recorded_through=greatest(history.recorded_through,EXCLUDED.recorded_through);
END;
$$;

ALTER FUNCTION app.record_sign_in_changes(jsonb) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.record_sign_in_changes(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_sign_in_changes(jsonb) TO wasalx_app;
