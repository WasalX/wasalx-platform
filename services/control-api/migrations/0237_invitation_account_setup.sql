-- An invitee who has no sign-in account creates one from the invitation link.
-- Both functions run before any workspace context exists. The SHA-256 of the
-- 256-bit single-use token is the only accepted proof, so neither function
-- takes a tenant argument.
CREATE FUNCTION app.preview_tenant_invitation(token_hash_value text)
RETURNS TABLE (invited_email text,invited_name text,tenant_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
  SELECT invitation.email,invitation.display_name,tenant.name
    FROM tenant_invitations invitation
    JOIN tenants tenant ON tenant.id=invitation.tenant_id
   WHERE invitation.token_hash=token_hash_value
     AND invitation.state='PENDING' AND invitation.expires_at>now()
     AND tenant.state='ACTIVE'
$$;

-- Locks the invitation until the caller's transaction ends, so two submissions
-- of one link cannot create the account twice, and records the audit event in
-- the same transaction. The caller rolls back if the account was not created.
CREATE FUNCTION app.begin_invitation_account(token_hash_value text)
RETURNS TABLE (invited_email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE invitation tenant_invitations%ROWTYPE;
BEGIN
  SELECT candidate.* INTO invitation
    FROM tenant_invitations candidate
    JOIN tenants tenant ON tenant.id=candidate.tenant_id
   WHERE candidate.token_hash=token_hash_value
     AND candidate.state='PENDING' AND candidate.expires_at>now()
     AND tenant.state='ACTIVE'
   FOR UPDATE OF candidate;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invitation is invalid or expired' USING ERRCODE='P0002';
  END IF;
  INSERT INTO audit_events (
    tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id
  ) VALUES (
    invitation.tenant_id,'SYSTEM','invitation-account-setup',
    'account.sign_in_created','tenant_invitation',invitation.id::text,
    jsonb_build_object('source','INVITATION'),
    'invitation-account-'||invitation.id::text
  );
  RETURN QUERY SELECT invitation.email;
END;
$$;

ALTER FUNCTION app.preview_tenant_invitation(text) OWNER TO wasalx_tenant_admin_writer;
ALTER FUNCTION app.begin_invitation_account(text) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.preview_tenant_invitation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.begin_invitation_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.preview_tenant_invitation(text) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.begin_invitation_account(text) TO wasalx_app;
