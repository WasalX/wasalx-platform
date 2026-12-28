-- claim_delivery_jobs compared every claimable delivery with every unfinished delivery on its
-- connection, so one claim grew with the square of the backlog. Rank each destination once instead.
-- Only the ordering check changed since 0157: who may be claimed, and in which order, is the same.
CREATE OR REPLACE FUNCTION app.claim_delivery_jobs(worker_lease uuid, claim_limit integer DEFAULT 25)
 RETURNS SETOF delivery_outbox
 LANGUAGE plpgsql
AS $function$
DECLARE unknown_delivery record;
BEGIN
  IF worker_lease IS NULL OR claim_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid delivery claim' USING ERRCODE = '22023';
  END IF;

  UPDATE delivery_attempts AS attempt
     SET state = 'OUTCOME_UNKNOWN',
         safe_error = 'Provider outcome is unknown; verify the WhatsApp destination before retrying.',
         finished_at = now()
    FROM delivery_outbox AS delivery
   WHERE delivery.tenant_id = app.current_tenant_id()
     AND delivery.state = 'SENDING'
     AND delivery.lease_expires_at < now()
     AND attempt.tenant_id = delivery.tenant_id
     AND attempt.delivery_id = delivery.id
     AND attempt.attempt_number = delivery.attempts;

  FOR unknown_delivery IN
    UPDATE delivery_outbox
       SET state = 'OUTCOME_UNKNOWN',
           safe_error = 'Provider outcome is unknown; verify the WhatsApp destination before retrying.',
           lease_id = NULL,
           lease_expires_at = NULL,
           updated_at = now()
     WHERE tenant_id = app.current_tenant_id()
       AND state = 'SENDING'
       AND lease_expires_at < now()
    RETURNING id
  LOOP
    PERFORM app.project_delivery_status(
      unknown_delivery.id,
      'OUTCOME_UNKNOWN',
      NULL,
      'Provider outcome is unknown; verify the WhatsApp destination before retrying.'
    );
  END LOOP;

  -- The drain also runs for tenants whose only due work is status or bot jobs.
  IF NOT EXISTS (
    SELECT 1 FROM delivery_outbox AS due
     WHERE due.tenant_id = app.current_tenant_id()
       AND (
         (due.state IN ('QUEUED','FAILED_RETRYABLE') AND due.available_at <= now())
         OR (due.state = 'CLAIMED' AND due.lease_expires_at < now())
       )
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH destination_queue AS (
    -- Every delivery that still holds its destination, ranked once per destination.
    -- delivery_outbox_one_route gives a row either a direct chat or one group, never both.
    -- Parts of one batch share its first created_at and id, so batch_sequence orders them.
    SELECT waiting.id,
           rank() OVER (
             PARTITION BY waiting.connection_id,waiting.external_chat_id,
               COALESCE(waiting.group_workspace_group_id,waiting_binding.whatsapp_group_id)
             ORDER BY COALESCE((
                 SELECT min(part.created_at)
                   FROM delivery_outbox AS part
                  WHERE part.tenant_id=waiting.tenant_id
                    AND part.batch_id=waiting.batch_id
               ),waiting.created_at),
               COALESCE(waiting.batch_id,waiting.id),
               waiting.batch_sequence
           ) AS queue_position
      FROM delivery_outbox AS waiting
      LEFT JOIN group_bindings AS waiting_binding
        ON waiting_binding.tenant_id=waiting.tenant_id
       AND waiting_binding.id=waiting.group_binding_id
     WHERE waiting.tenant_id = app.current_tenant_id()
       -- A connection that is not working can claim nothing, however long its backlog.
       AND waiting.connection_id IN (
         SELECT connection.id FROM connections AS connection
          WHERE connection.tenant_id = app.current_tenant_id()
            AND connection.state = 'WORKING'
       )
       AND waiting.state NOT IN ('SENT','DELIVERED','READ','PRIVACY_CANCELLED')
       AND NOT (waiting.state IN ('OUTCOME_UNKNOWN','BLOCKED') AND app.delivery_no_further_attempts(waiting.tenant_id,waiting.id))
       AND (waiting.state<>'FAILED_TERMINAL' OR waiting.manual_retry_allowed)
       AND NOT (
         waiting.state='BLOCKED'
         AND EXISTS (
           SELECT 1
             FROM delivery_outbox AS blocker
            WHERE blocker.tenant_id=waiting.tenant_id
              AND blocker.id=waiting.blocked_by_delivery_id
              AND blocker.state='FAILED_TERMINAL'
              AND NOT blocker.manual_retry_allowed
         )
       )
  ), candidates AS (
    SELECT delivery.id
      FROM destination_queue
      JOIN delivery_outbox AS delivery ON delivery.id=destination_queue.id
     WHERE delivery.tenant_id = app.current_tenant_id()
       AND destination_queue.queue_position = 1
       AND (
         (delivery.state IN ('QUEUED','FAILED_RETRYABLE') AND delivery.available_at <= now())
         OR (delivery.state = 'CLAIMED' AND delivery.lease_expires_at < now())
       )
       AND (delivery.lease_expires_at IS NULL OR delivery.lease_expires_at < now())
       AND EXISTS (
         SELECT 1 FROM connections AS connection
          WHERE connection.id = delivery.connection_id
            AND connection.tenant_id = delivery.tenant_id
            AND connection.state = 'WORKING'
       )
       AND (
         (delivery.group_binding_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM group_bindings AS binding
            WHERE binding.id=delivery.group_binding_id
              AND binding.tenant_id=delivery.tenant_id
              AND binding.state='ACTIVE'
         ))
         OR
         (delivery.bot_conversation_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM bot_conversations AS conversation
            WHERE conversation.id=delivery.bot_conversation_id
              AND conversation.tenant_id=delivery.tenant_id
              AND conversation.external_chat_id=delivery.external_chat_id
         ))
         OR
         (delivery.group_workspace_group_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM whatsapp_groups AS workspace_group
           JOIN tenant_settings AS tenant ON tenant.tenant_id=workspace_group.tenant_id
           JOIN group_workspace_settings AS workspace ON workspace.tenant_id=workspace_group.tenant_id
             AND workspace.whatsapp_group_id=workspace_group.id
            WHERE workspace_group.tenant_id=delivery.tenant_id
              AND workspace_group.id=delivery.group_workspace_group_id
              AND tenant.group_workspace_enabled AND workspace.capture_enabled
         ))
       )
       AND EXISTS (
         SELECT 1 FROM provider_sessions AS session
          WHERE session.connection_id = delivery.connection_id
            AND session.tenant_id = delivery.tenant_id
            AND session.ownership_state = 'ACTIVE'
            AND session.state = 'WORKING'
       )
       AND EXISTS (
         SELECT 1 FROM zammad_instances AS zammad
          WHERE zammad.tenant_id = delivery.tenant_id
            AND zammad.state = 'WORKING'
       )
     ORDER BY delivery.available_at, delivery.created_at, delivery.id
     FOR UPDATE OF delivery SKIP LOCKED
     LIMIT claim_limit
  )
  UPDATE delivery_outbox AS delivery
     SET lease_id = worker_lease,
         lease_expires_at = now() + interval '60 seconds',
         state = 'CLAIMED',
         attempts = delivery.attempts + 1,
         safe_error = NULL,
         updated_at = now()
    FROM candidates
   WHERE delivery.id = candidates.id
  RETURNING delivery.*;
END;
$function$;
