-- Keep invitation acceptance and membership owner changes on one lock path.
CREATE OR REPLACE FUNCTION app.accept_tenant_invitation(
  token_hash_value text,
  oidc_subject_value text,
  email_value text,
  display_name_value text
)
RETURNS TABLE (tenant_id uuid,tenant_name text,tenant_slug text,user_id uuid,membership_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE invitation tenant_invitations%ROWTYPE;
DECLARE tenant_record tenants%ROWTYPE;
DECLARE tenant_value uuid;
DECLARE user_value uuid;
DECLARE existing_email text;
DECLARE email_normalized text;
DECLARE display_name_normalized text;
BEGIN
  IF token_hash_value IS NULL OR token_hash_value !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invitation token is invalid' USING ERRCODE='22023'; END IF;
  IF oidc_subject_value IS NULL OR char_length(oidc_subject_value) NOT BETWEEN 1 AND 320 OR oidc_subject_value<>btrim(oidc_subject_value) OR oidc_subject_value ~ '[[:cntrl:]]' THEN RAISE EXCEPTION 'invitation subject is invalid' USING ERRCODE='22023'; END IF;
  IF email_value IS NULL OR char_length(email_value) NOT BETWEEN 3 AND 320 OR email_value<>btrim(email_value) OR email_value ~ '[[:cntrl:][:space:]]' THEN RAISE EXCEPTION 'invitation email is invalid' USING ERRCODE='22023'; END IF;
  display_name_normalized:=btrim(display_name_value);
  IF display_name_normalized IS NULL OR char_length(display_name_normalized) NOT BETWEEN 1 AND 160 OR display_name_normalized ~ '[[:cntrl:]]' THEN RAISE EXCEPTION 'invitation display name is invalid' USING ERRCODE='22023'; END IF;
  email_normalized:=lower(email_value);

  -- Membership changes acquire this advisory lock before the tenant row.
  SELECT tenant.id INTO tenant_value FROM tenants tenant JOIN tenant_invitations pending ON pending.tenant_id=tenant.id WHERE pending.token_hash=token_hash_value;
  IF NOT FOUND THEN RAISE EXCEPTION 'invitation is invalid or expired' USING ERRCODE='P0002'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('native-membership:'||tenant_value::text,0));
  SELECT tenant.* INTO tenant_record FROM tenants tenant JOIN tenant_invitations pending ON pending.tenant_id=tenant.id WHERE pending.token_hash=token_hash_value FOR SHARE OF tenant;
  IF NOT FOUND OR tenant_record.state<>'ACTIVE' THEN RAISE EXCEPTION 'invitation is invalid or expired' USING ERRCODE='P0002'; END IF;

  SELECT candidate.* INTO invitation FROM tenant_invitations candidate WHERE candidate.tenant_id=tenant_record.id AND candidate.token_hash=token_hash_value FOR UPDATE OF candidate;
  IF NOT FOUND THEN RAISE EXCEPTION 'invitation is invalid or expired' USING ERRCODE='P0002'; END IF;
  IF invitation.email<>email_normalized THEN RAISE EXCEPTION 'invitation identity does not match' USING ERRCODE='42501'; END IF;
  IF invitation.expires_at<=now() OR invitation.state<>'PENDING' THEN RAISE EXCEPTION 'invitation is invalid or expired' USING ERRCODE='P0002'; END IF;

  SELECT existing.id,lower(existing.email) INTO user_value,existing_email FROM users existing WHERE existing.oidc_subject=oidc_subject_value FOR UPDATE OF existing;
  IF FOUND AND existing_email<>email_normalized THEN RAISE EXCEPTION 'identity is linked to another email' USING ERRCODE='23505'; END IF;
  IF EXISTS (SELECT 1 FROM users existing WHERE lower(existing.email)=email_normalized AND existing.oidc_subject<>oidc_subject_value) THEN RAISE EXCEPTION 'email is linked to another identity' USING ERRCODE='23505'; END IF;
  IF user_value IS NULL THEN
    INSERT INTO users (oidc_subject,email,display_name) VALUES (oidc_subject_value,email_normalized,display_name_normalized) ON CONFLICT (oidc_subject) DO NOTHING;
    SELECT existing.id,lower(existing.email) INTO user_value,existing_email FROM users existing WHERE existing.oidc_subject=oidc_subject_value FOR UPDATE OF existing;
    IF user_value IS NULL OR existing_email<>email_normalized THEN RAISE EXCEPTION 'identity is linked to another email' USING ERRCODE='23505'; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM tenant_memberships member WHERE member.tenant_id=invitation.tenant_id AND member.user_id=user_value) THEN RAISE EXCEPTION 'membership already exists' USING ERRCODE='23505'; END IF;
  INSERT INTO tenant_memberships (tenant_id,user_id,role,state,updated_by) VALUES (invitation.tenant_id,user_value,invitation.role,'ACTIVE',user_value);
  UPDATE tenant_invitations SET state='ACCEPTED',accepted_by=user_value,accepted_at=now(),version=version+1,updated_at=now() WHERE id=invitation.id;
  UPDATE tenant_invitation_email_outbox SET state='CANCELLED',lease_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE tenant_id=invitation.tenant_id AND invitation_id=invitation.id AND state IN ('PENDING','FAILED_RETRYABLE');
  INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id) VALUES (invitation.tenant_id,'USER',user_value::text,'team.invitation_accepted','tenant_invitation',invitation.id::text,jsonb_build_object('state','PENDING'),jsonb_build_object('state','ACCEPTED','role',invitation.role),'invitation-accept-'||invitation.id::text);
  RETURN QUERY SELECT tenant_record.id,tenant_record.name,tenant_record.slug,user_value,invitation.role;
END;
$$;
ALTER FUNCTION app.accept_tenant_invitation(text,text,text,text) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.accept_tenant_invitation(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.accept_tenant_invitation(text,text,text,text) TO wasalx_app;

-- Finished operation history is retained per workspace and removed in small,
-- retry-safe batches. A referenced operation is skipped until its owner no
-- longer needs it, while an unreferenced row can be deleted immediately.
ALTER TABLE retention_policies ADD COLUMN connection_operation_days integer NOT NULL DEFAULT 90
  CHECK (connection_operation_days BETWEEN 1 AND 3650);
CREATE INDEX connection_operations_finished_retention_idx
  ON connection_operations (tenant_id,completed_at,id)
  WHERE state IN ('SUCCEEDED','FAILED_TERMINAL','CANCELLED') AND completed_at IS NOT NULL;

CREATE OR REPLACE FUNCTION app.cleanup_connection_operations(tenant_value uuid,batch_size integer DEFAULT 100)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET row_security=off AS $$
DECLARE retention_days integer;
DECLARE candidate uuid;
DECLARE deleted_count integer:=0;
BEGIN
  IF batch_size<1 OR batch_size>500 THEN RAISE EXCEPTION 'cleanup batch size must be between 1 and 500' USING ERRCODE='22023'; END IF;
  SELECT policy.connection_operation_days INTO retention_days FROM retention_policies policy WHERE policy.tenant_id=tenant_value;
  IF retention_days IS NULL THEN RETURN 0; END IF;
  FOR candidate IN
    SELECT operation.id FROM connection_operations operation
     WHERE operation.tenant_id=tenant_value
       AND operation.state IN ('SUCCEEDED','FAILED_TERMINAL','CANCELLED')
       AND operation.completed_at<clock_timestamp()-make_interval(days=>retention_days)
     ORDER BY operation.completed_at,operation.id
     LIMIT batch_size
     FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      DELETE FROM connection_operations WHERE tenant_id=tenant_value AND id=candidate;
      deleted_count:=deleted_count+1;
    EXCEPTION WHEN foreign_key_violation THEN
      -- A live reference is a retention requirement. Leave the row for a later scan.
      NULL;
    END;
  END LOOP;
  RETURN deleted_count;
END;
$$;
ALTER FUNCTION app.cleanup_connection_operations(uuid,integer) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.cleanup_connection_operations(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cleanup_connection_operations(uuid,integer) TO wasalx_connector_worker;

-- Blocked destinations remain discoverable for operator review, but do not
-- occupy the delivery page ahead of a workspace that can actually claim work.
CREATE OR REPLACE FUNCTION app.list_due_worker_tenants(scan_limit integer DEFAULT 200)
RETURNS TABLE (tenant_id uuid,work_type text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET row_security=off SET jit=off AS $$
BEGIN
  IF scan_limit<1 OR scan_limit>1000 THEN RAISE EXCEPTION 'scan limit must be between 1 and 1000' USING ERRCODE='22023';END IF;
  RETURN QUERY WITH RECURSIVE inbound_tenants AS (
    (SELECT inbox.tenant_id AS id FROM event_inbox inbox
      WHERE inbox.status IN ('ACCEPTED','FAILED_RETRYABLE','PROCESSING') ORDER BY inbox.tenant_id LIMIT 1)
    UNION ALL
    SELECT (SELECT inbox.tenant_id FROM event_inbox inbox
      WHERE inbox.status IN ('ACCEPTED','FAILED_RETRYABLE','PROCESSING') AND inbox.tenant_id>previous.id ORDER BY inbox.tenant_id LIMIT 1)
      FROM inbound_tenants previous WHERE previous.id IS NOT NULL
  ), queued_tenants AS (
    (SELECT delivery.tenant_id AS id FROM delivery_outbox delivery
      WHERE delivery.state IN ('QUEUED','FAILED_RETRYABLE') ORDER BY delivery.tenant_id LIMIT 1)
    UNION ALL
    SELECT (SELECT delivery.tenant_id FROM delivery_outbox delivery
      WHERE delivery.state IN ('QUEUED','FAILED_RETRYABLE') AND delivery.tenant_id>previous.id ORDER BY delivery.tenant_id LIMIT 1)
      FROM queued_tenants previous WHERE previous.id IS NOT NULL
  )
  SELECT candidate.tenant_id,candidate.work_type FROM (
    SELECT tenant.id AS tenant_id,'inbound'::text AS work_type,due.available_at
      FROM inbound_tenants JOIN tenants tenant ON tenant.id=inbound_tenants.id
      CROSS JOIN LATERAL (
        SELECT inbox.available_at FROM event_inbox inbox
         WHERE inbox.tenant_id=inbound_tenants.id AND inbox.status IN ('ACCEPTED','FAILED_RETRYABLE','PROCESSING') AND
           ((inbox.status IN ('ACCEPTED','FAILED_RETRYABLE') AND inbox.available_at<=now()) OR (inbox.status='PROCESSING' AND inbox.lease_expires_at<now()))
         ORDER BY inbox.available_at LIMIT 1) due
     WHERE tenant.state IN ('PROVISIONING','ACTIVE')
    UNION ALL
    SELECT pending.tenant_id,'delivery'::text,min(pending.available_at) FROM (
      SELECT tenant.id AS tenant_id,due.available_at
        FROM queued_tenants JOIN tenants tenant ON tenant.id=queued_tenants.id
        CROSS JOIN LATERAL (
          SELECT waiting.available_at FROM (
            -- OFFSET 0 keeps the checks below out of the index choice, so this reads oldest first and
            -- stops at the first usable message. The outer query keeps this order; repeating ORDER BY
            -- there would hide LIMIT 1 from this read, which could then sort the whole queue.
            SELECT delivery.tenant_id,delivery.connection_id,delivery.group_binding_id,delivery.bot_conversation_id,delivery.group_workspace_group_id,delivery.available_at
              FROM delivery_outbox delivery
             WHERE delivery.tenant_id=queued_tenants.id AND delivery.state IN ('QUEUED','FAILED_RETRYABLE') AND delivery.available_at<=now()
               AND NOT EXISTS (SELECT 1 FROM delivery_outbox blocked
                 WHERE blocked.tenant_id=delivery.tenant_id AND blocked.connection_id=delivery.connection_id
                   AND blocked.state='OUTCOME_UNKNOWN'
                   AND ((delivery.group_workspace_group_id IS NOT NULL AND blocked.group_workspace_group_id=delivery.group_workspace_group_id)
                     OR (delivery.group_binding_id IS NOT NULL AND blocked.group_binding_id=delivery.group_binding_id)
                     OR (delivery.bot_conversation_id IS NOT NULL AND blocked.bot_conversation_id=delivery.bot_conversation_id)
                     OR (delivery.external_chat_id IS NOT NULL AND blocked.external_chat_id=delivery.external_chat_id))
                   AND (blocked.created_at,blocked.id)<=(delivery.created_at,delivery.id))
               -- Names no column of this queue, so it is checked once, before the first message is read. As a
               -- condition beside the help desk and retention ones, it could run after the whole queue was read.
               AND EXISTS (SELECT 1 FROM connections connection WHERE connection.tenant_id=queued_tenants.id AND connection.state='WORKING'
                 AND EXISTS (SELECT 1 FROM provider_sessions session WHERE session.tenant_id=connection.tenant_id AND session.connection_id=connection.id AND session.ownership_state='ACTIVE' AND session.state='WORKING'))
             ORDER BY delivery.available_at OFFSET 0) waiting
           -- The workspace's usable connections are read once, not once per message.
           WHERE waiting.connection_id=ANY(ARRAY(
               SELECT connection.id FROM connections connection
                WHERE connection.tenant_id=queued_tenants.id AND connection.state='WORKING'
                  AND EXISTS (SELECT 1 FROM provider_sessions session WHERE session.tenant_id=connection.tenant_id AND session.connection_id=connection.id AND session.ownership_state='ACTIVE' AND session.state='WORKING')))
             AND (EXISTS (SELECT 1 FROM group_bindings binding WHERE binding.tenant_id=waiting.tenant_id AND binding.id=waiting.group_binding_id AND binding.state='ACTIVE')
               OR EXISTS (SELECT 1 FROM bot_conversations conversation WHERE conversation.tenant_id=waiting.tenant_id AND conversation.id=waiting.bot_conversation_id)
               OR EXISTS (SELECT 1 FROM group_workspace_settings workspace WHERE workspace.tenant_id=waiting.tenant_id AND workspace.whatsapp_group_id=waiting.group_workspace_group_id AND workspace.capture_enabled))
           LIMIT 1) due
       WHERE tenant.state IN ('PROVISIONING','ACTIVE')
         AND EXISTS (SELECT 1 FROM zammad_instances zammad WHERE zammad.tenant_id=queued_tenants.id AND zammad.state='WORKING')
         AND EXISTS (SELECT 1 FROM retention_policies policy WHERE policy.tenant_id=queued_tenants.id)
      UNION ALL
      -- Expired leases only, so there are few of these.
      SELECT delivery.tenant_id,delivery.available_at FROM delivery_outbox delivery JOIN tenants tenant ON tenant.id=delivery.tenant_id
       WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND delivery.state IN ('CLAIMED','SENDING') AND delivery.lease_expires_at<now() AND
         (delivery.state='SENDING' OR
          (EXISTS (SELECT 1 FROM connections connection WHERE connection.tenant_id=delivery.tenant_id AND connection.id=delivery.connection_id AND connection.state='WORKING')
           AND (EXISTS (SELECT 1 FROM group_bindings binding WHERE binding.tenant_id=delivery.tenant_id AND binding.id=delivery.group_binding_id AND binding.state='ACTIVE')
             OR EXISTS (SELECT 1 FROM bot_conversations conversation WHERE conversation.tenant_id=delivery.tenant_id AND conversation.id=delivery.bot_conversation_id)
             OR EXISTS (SELECT 1 FROM group_workspace_settings workspace WHERE workspace.tenant_id=delivery.tenant_id AND workspace.whatsapp_group_id=delivery.group_workspace_group_id AND workspace.capture_enabled))
           AND EXISTS (SELECT 1 FROM provider_sessions session WHERE session.tenant_id=delivery.tenant_id AND session.connection_id=delivery.connection_id AND session.ownership_state='ACTIVE' AND session.state='WORKING')
           AND EXISTS (SELECT 1 FROM zammad_instances zammad WHERE zammad.tenant_id=delivery.tenant_id AND zammad.state='WORKING')
           AND EXISTS (SELECT 1 FROM retention_policies policy WHERE policy.tenant_id=delivery.tenant_id)))
      UNION ALL
      SELECT status.tenant_id,status.available_at FROM zammad_status_outbox status JOIN tenants tenant ON tenant.id=status.tenant_id
       WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND status.completed_at IS NULL AND status.available_at<=now()
         AND (status.lease_expires_at IS NULL OR status.lease_expires_at<now())
      UNION ALL
      SELECT state_job.tenant_id,state_job.available_at FROM zammad_conversation_state_outbox state_job JOIN tenants tenant ON tenant.id=state_job.tenant_id
       WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND state_job.completed_at IS NULL AND state_job.available_at<=now()
         AND (state_job.lease_expires_at IS NULL OR state_job.lease_expires_at<now())
      UNION ALL
      SELECT action.tenant_id,action.available_at FROM bot_action_jobs action JOIN tenants tenant ON tenant.id=action.tenant_id
       WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND ((action.state IN ('QUEUED','FAILED_RETRYABLE') AND action.available_at<=now()) OR (action.state='RUNNING' AND action.lease_expires_at<now()))
      UNION ALL
      SELECT handoff.tenant_id,handoff.available_at FROM bot_handoff_jobs handoff JOIN tenants tenant ON tenant.id=handoff.tenant_id
       WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND ((handoff.state IN ('QUEUED','FAILED_RETRYABLE') AND handoff.available_at<=now()) OR (handoff.state='RUNNING' AND handoff.lease_expires_at<now()))
    ) pending GROUP BY pending.tenant_id
    UNION ALL
    SELECT operation.tenant_id,'connection'::text,min(operation.available_at) FROM connection_operations operation JOIN tenants tenant ON tenant.id=operation.tenant_id
     WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND ((operation.state IN ('QUEUED','FAILED_RETRYABLE') AND operation.available_at<=now()) OR (operation.state='RUNNING' AND operation.lease_expires_at<now())) GROUP BY operation.tenant_id
    UNION ALL
    SELECT policy.tenant_id,'connection'::text,now() FROM retention_policies policy JOIN tenants tenant ON tenant.id=policy.tenant_id
     WHERE tenant.state IN ('PROVISIONING','ACTIVE') AND EXISTS (
       SELECT 1 FROM connection_operations operation
        WHERE operation.tenant_id=policy.tenant_id AND operation.state IN ('SUCCEEDED','FAILED_TERMINAL','CANCELLED')
          AND operation.completed_at<now()-make_interval(days=>policy.connection_operation_days))
    UNION ALL
    SELECT due.tenant_id,'privacy'::text,min(due.available_at) FROM (
      SELECT policy.tenant_id,policy.next_sweep_at AS available_at FROM retention_policies policy JOIN tenants tenant ON tenant.id=policy.tenant_id
       WHERE tenant.state='ACTIVE' AND policy.next_sweep_at<=now()
      UNION ALL
      SELECT job.tenant_id,job.available_at FROM privacy_jobs job JOIN tenants tenant ON tenant.id=job.tenant_id
       WHERE tenant.state='ACTIVE' AND ((job.state IN ('QUEUED','FAILED_RETRYABLE') AND job.available_at<=now()) OR (job.state='RUNNING' AND job.lease_expires_at<now()))
    ) due GROUP BY due.tenant_id
    UNION ALL
    SELECT routing.tenant_id,'routing'::text,min(routing.available_at) FROM client_routing_sync_jobs routing JOIN tenants tenant ON tenant.id=routing.tenant_id
     WHERE tenant.state='ACTIVE' AND ((routing.state IN ('QUEUED','FAILED_RETRYABLE') AND routing.available_at<=now()) OR (routing.state='RUNNING' AND routing.lease_expires_at<now())) GROUP BY routing.tenant_id
  ) candidate ORDER BY candidate.available_at,candidate.tenant_id,candidate.work_type LIMIT scan_limit;
END
$$;
ALTER FUNCTION app.list_due_worker_tenants(integer) OWNER TO wasalx_scheduler_reader;
REVOKE ALL ON FUNCTION app.list_due_worker_tenants(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_due_worker_tenants(integer) TO wasalx_app;
