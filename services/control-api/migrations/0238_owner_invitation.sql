-- A new workspace's first owner joins through an emailed invitation. Platform
-- operators are not rows in users, so an invitation they send has no inviter.
ALTER TABLE public.tenant_invitations ALTER COLUMN invited_by DROP NOT NULL;

GRANT SELECT,INSERT,UPDATE ON public.tenant_invitations,
  public.tenant_invitation_email_outbox TO wasalx_provisioning_executor;
GRANT INSERT ON public.platform_operations_audit_events TO wasalx_provisioning_executor;

-- Same contract as app.operator_create_tenant, except that the owner becomes a
-- member by accepting the invitation. The mailer admits only active workspaces,
-- so the email leaves when setup completes.
CREATE FUNCTION app.operator_create_tenant_inviting_owner(
  request_key text,
  request_hash text,
  tenant_name text,
  tenant_slug text,
  retention_days_value integer,
  provisioning_spec jsonb,
  owner_email text,
  owner_display_name text,
  actor_subject text,
  audit_request_id text,
  token_hash_value text,
  token_ciphertext_value bytea,
  token_key_version_value text,
  expires_in_days integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
DECLARE
  replayed jsonb;
  inserted_request uuid;
  tenant_value uuid:=gen_random_uuid();
  operation_value uuid:=gen_random_uuid();
  invitation_value uuid;
  response_value jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(8724591307);
  IF request_key IS NULL OR length(request_key) NOT BETWEEN 1 AND 255 OR request_key ~ '[[:cntrl:]]'
     OR request_hash !~ '^[0-9a-f]{64}$' OR jsonb_typeof(provisioning_spec)<>'object'
     OR expires_in_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'invalid provisioning request' USING ERRCODE='22023';
  END IF;
  INSERT INTO provisioning_operator_requests (idempotency_key,request_sha256,action,actor_subject)
  VALUES (request_key,request_hash,'CREATE',actor_subject)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO inserted_request;
  IF inserted_request IS NULL THEN
    replayed:=app.replay_tenant_create_request(request_key,request_hash,actor_subject);
    IF replayed IS NULL THEN
      RAISE EXCEPTION 'idempotency key was already used for a different request' USING ERRCODE='23505';
    END IF;
    RETURN replayed;
  END IF;

  INSERT INTO tenants (id,name,slug,state,retention_days)
  VALUES (tenant_value,tenant_name,tenant_slug,'PROVISIONING',retention_days_value);
  INSERT INTO provisioning_operations
    (tenant_id,operation_id,status,action,spec,completed_steps,step_results,requested_by)
  VALUES
    (tenant_value,operation_value,'PENDING','PROVISION',provisioning_spec,'[]'::jsonb,'{}'::jsonb,actor_subject);
  INSERT INTO tenant_invitations
    (tenant_id,email,display_name,role,token_hash,expires_at,create_idempotency_key,create_request_sha256)
  VALUES
    (tenant_value,lower(owner_email),owner_display_name,'tenant_owner',token_hash_value,
     now()+make_interval(days=>expires_in_days),request_key,request_hash)
  RETURNING id INTO invitation_value;
  INSERT INTO tenant_invitation_email_outbox
    (tenant_id,invitation_id,action,recipient_email,token_ciphertext,token_key_version,idempotency_key,request_sha256)
  VALUES
    (tenant_value,invitation_value,'INVITE',lower(owner_email),token_ciphertext_value,
     token_key_version_value,request_key,request_hash);

  response_value:=jsonb_build_object(
    'tenant_id',tenant_value,'operation_id',operation_value,
    'tenant_state','PROVISIONING','status','PENDING','duplicate',false
  );
  UPDATE provisioning_operator_requests SET tenant_id=tenant_value,response=response_value
   WHERE id=inserted_request;
  INSERT INTO audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
  VALUES
    (tenant_value,'PLATFORM_OPERATOR',actor_subject,'tenant.provisioning_created','tenant',tenant_value::text,
     jsonb_build_object('operation_id',operation_value,'slug',tenant_slug,'status','PENDING'),audit_request_id),
    (tenant_value,'PLATFORM_OPERATOR',actor_subject,'team.invitation_created','tenant_invitation',invitation_value::text,
     jsonb_build_object('role','tenant_owner','state','PENDING'),audit_request_id);
  RETURN response_value;
END;
$$;

-- The invitation an operator sent to a workspace's first owner, or NULL.
CREATE FUNCTION app.operator_owner_invitation(
  tenant_value uuid,
  actor_subject text,
  audit_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
DECLARE result_value jsonb;
BEGIN
  SELECT jsonb_build_object(
    'email',invitation.email,'display_name',invitation.display_name,
    'state',CASE WHEN invitation.state='PENDING' AND invitation.expires_at<=now()
      THEN 'EXPIRED' ELSE invitation.state END,
    'expires_at',invitation.expires_at,
    'delivery_state',delivery.state,'workspace_active',tenant.state='ACTIVE'
  ) INTO result_value
  FROM tenant_invitations invitation
  JOIN tenants tenant ON tenant.id=invitation.tenant_id
  LEFT JOIN LATERAL (
    SELECT job.state FROM tenant_invitation_email_outbox job
     WHERE job.tenant_id=invitation.tenant_id AND job.invitation_id=invitation.id
     ORDER BY job.created_at DESC,job.id DESC LIMIT 1
  ) delivery ON true
  WHERE invitation.tenant_id=tenant_value AND invitation.invited_by IS NULL
    AND invitation.role='tenant_owner';
  IF result_value IS NOT NULL THEN
    INSERT INTO platform_operations_audit_events
      (operator_subject,action,target_type,target_id,request_id)
    VALUES (actor_subject,'tenant.owner_invitation_viewed','tenant',tenant_value::text,audit_request_id);
  END IF;
  RETURN result_value;
END;
$$;

CREATE FUNCTION app.operator_resend_owner_invitation(
  tenant_value uuid,
  request_key text,
  request_hash text,
  actor_subject text,
  audit_request_id text,
  token_hash_value text,
  token_ciphertext_value bytea,
  token_key_version_value text,
  expires_in_days integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app
SET row_security=off
AS $$
DECLARE
  invitation tenant_invitations%ROWTYPE;
  replayed_hash text;
BEGIN
  IF expires_in_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'invalid invitation request' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM tenants WHERE id=tenant_value AND state='ACTIVE' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the workspace is not active' USING ERRCODE='55000';
  END IF;
  SELECT candidate.* INTO invitation FROM tenant_invitations candidate
   WHERE candidate.tenant_id=tenant_value AND candidate.invited_by IS NULL
     AND candidate.role='tenant_owner'
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'owner invitation not found' USING ERRCODE='P0002';
  END IF;
  SELECT job.request_sha256 INTO replayed_hash FROM tenant_invitation_email_outbox job
   WHERE job.tenant_id=tenant_value AND job.idempotency_key=request_key;
  IF FOUND THEN
    IF replayed_hash<>request_hash THEN
      RAISE EXCEPTION 'idempotency key was already used for a different request' USING ERRCODE='23505';
    END IF;
    RETURN;
  END IF;
  IF invitation.state NOT IN ('PENDING','EXPIRED') OR EXISTS (
    SELECT 1 FROM tenant_invitation_email_outbox job
     WHERE job.tenant_id=tenant_value AND job.invitation_id=invitation.id AND job.state='SENDING'
  ) THEN
    RAISE EXCEPTION 'the owner invitation cannot be sent again now' USING ERRCODE='55000';
  END IF;

  UPDATE tenant_invitations
     SET token_hash=token_hash_value,state='PENDING',
         expires_at=now()+make_interval(days=>expires_in_days),version=version+1,updated_at=now()
   WHERE tenant_id=tenant_value AND id=invitation.id;
  UPDATE tenant_invitation_email_outbox
     SET state='CANCELLED',updated_at=now()
   WHERE tenant_id=tenant_value AND invitation_id=invitation.id
     AND state IN ('PENDING','FAILED_RETRYABLE');
  INSERT INTO tenant_invitation_email_outbox
    (tenant_id,invitation_id,action,recipient_email,token_ciphertext,token_key_version,idempotency_key,request_sha256)
  VALUES
    (tenant_value,invitation.id,'RESEND',invitation.email,token_ciphertext_value,
     token_key_version_value,request_key,request_hash);
  INSERT INTO platform_operations_audit_events
    (operator_subject,action,target_type,target_id,request_id)
  VALUES (actor_subject,'tenant.owner_invitation_resent','tenant',tenant_value::text,audit_request_id);
  INSERT INTO audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
  VALUES
    (tenant_value,'PLATFORM_OPERATOR',actor_subject,'team.invitation_resent','tenant_invitation',
     invitation.id::text,jsonb_build_object('state','PENDING'),audit_request_id);
END;
$$;

DO $$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'app.operator_create_tenant_inviting_owner(text,text,text,text,integer,jsonb,text,text,text,text,text,bytea,text,integer)',
    'app.operator_owner_invitation(uuid,text,text)',
    'app.operator_resend_owner_invitation(uuid,text,text,text,text,text,bytea,text,integer)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO wasalx_provisioning_executor',signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,wasalx_app,wasalx_provisioner',signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO wasalx_provisioning_client',signature);
  END LOOP;
END;
$$;
