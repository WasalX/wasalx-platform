// Deliveries that need a person. The health total, the attention list and the review summary must agree on them.
export const DELIVERY_ATTENTION_STATES_SQL="('FAILED_RETRYABLE','FAILED_TERMINAL','OUTCOME_UNKNOWN')";

// Keep this projection aligned with app.claim_delivery_jobs destination ordering (0157).
// Each destination kind finds its own oldest delivery, so that each uses its own index of unfinished
// deliveries and stops at the first match. A delivery has one kind only (delivery_outbox_one_route).
export function deliveryOrderingPredecessorSql(alias:string){
  const groupId=`CASE WHEN ${alias}.group_workspace_group_id IS NOT NULL THEN ${alias}.group_workspace_group_id
      ELSE (SELECT destination.whatsapp_group_id FROM group_bindings destination
        WHERE destination.tenant_id=${alias}.tenant_id AND destination.id=${alias}.group_binding_id) END`;
  const oldest=(destination:string)=>`(SELECT predecessor.id,predecessor.created_at FROM delivery_outbox predecessor
  WHERE ${alias}.state='QUEUED' AND predecessor.tenant_id=${alias}.tenant_id
    AND predecessor.connection_id=${alias}.connection_id AND ${destination}
    AND ((${alias}.batch_id IS NOT NULL AND predecessor.batch_id=${alias}.batch_id
      AND predecessor.batch_sequence<${alias}.batch_sequence)
      OR ((${alias}.batch_id IS NULL OR predecessor.batch_id IS DISTINCT FROM ${alias}.batch_id)
        AND (COALESCE((SELECT min(part.created_at) FROM delivery_outbox part
          WHERE part.tenant_id=predecessor.tenant_id AND part.batch_id=predecessor.batch_id),predecessor.created_at),
          COALESCE(predecessor.batch_id,predecessor.id))
        < (COALESCE((SELECT min(part.created_at) FROM delivery_outbox part
          WHERE part.tenant_id=${alias}.tenant_id AND part.batch_id=${alias}.batch_id),${alias}.created_at),
          COALESCE(${alias}.batch_id,${alias}.id))))
    AND predecessor.state NOT IN ('SENT','DELIVERED','READ','PRIVACY_CANCELLED')
    AND NOT (predecessor.state IN ('OUTCOME_UNKNOWN','BLOCKED') AND app.delivery_no_further_attempts(predecessor.tenant_id,predecessor.id))
    AND (predecessor.state<>'FAILED_TERMINAL' OR predecessor.manual_retry_allowed)
    AND NOT (predecessor.state='BLOCKED' AND EXISTS (SELECT 1 FROM delivery_outbox blocker
      WHERE blocker.tenant_id=predecessor.tenant_id AND blocker.id=predecessor.blocked_by_delivery_id
        AND blocker.state='FAILED_TERMINAL' AND NOT blocker.manual_retry_allowed))
  ORDER BY predecessor.created_at,predecessor.id LIMIT 1)`;
  return`(
  SELECT oldest.id FROM (
    ${oldest(`predecessor.external_chat_id=${alias}.external_chat_id AND predecessor.direct_origin IN ('BOT','HUMAN')`)}
    UNION ALL ${oldest(`predecessor.group_workspace_group_id=${groupId}`)}
    UNION ALL ${oldest(`predecessor.group_binding_id=(SELECT bound.id FROM group_bindings bound
      WHERE bound.tenant_id=${alias}.tenant_id AND bound.whatsapp_group_id=${groupId})`)}
  ) oldest ORDER BY oldest.created_at,oldest.id LIMIT 1
)`}

export function deliveryHoldReasonSql(alias:string){return`CASE
  WHEN ${alias}.state<>'QUEUED' THEN NULL
  WHEN ${deliveryOrderingPredecessorSql(alias)} IS NOT NULL THEN 'WAITING_FOR_EARLIER_DELIVERY'
  WHEN ${alias}.safe_error LIKE '%(NO_RECENT_INBOUND_RESPONSE_WINDOW)%' THEN 'WAITING_FOR_INBOUND'
  WHEN ${alias}.safe_error LIKE '%(RATE_LIMITED)%' THEN 'RATE_LIMITED'
  WHEN ${alias}.safe_error LIKE '%(PLATFORM_KILL_SWITCH)%'
    OR ${alias}.safe_error LIKE '%(TENANT_KILL_SWITCH)%'
    OR ${alias}.safe_error LIKE '%(CONNECTION_POLICY_DISABLED)%' THEN 'POLICY_PAUSED'
  WHEN ${alias}.safe_error LIKE '%(NUMBER_IDENTITY_MISSING)%' THEN 'CONNECTION_NOT_READY'
  WHEN ${alias}.safe_error LIKE '%(INVALID_DELIVERY_STATE)%' THEN 'DESTINATION_UNAVAILABLE'
  WHEN ${alias}.safe_error IS NOT NULL THEN 'WAITING'
  ELSE NULL END`}

export function deliveryHoldExpiresAtSql(alias:string,policyAlias:string){return`CASE
  WHEN ${alias}.state='QUEUED' AND ${alias}.safe_error LIKE '%(NO_RECENT_INBOUND_RESPONSE_WINDOW)%'
    THEN ${alias}.created_at+make_interval(secs=>${policyAlias}.response_window_seconds)
  END`}
