// Compare the complete ordered stream, independent of generated IDs and timestamps.
export function auditIdentity({
  tenant_id,
  actor_type,
  actor_id,
  action,
  target_type,
  target_id,
  request_id,
  outcome,
}) {
  return {
    tenant_id,
    actor_type,
    actor_id,
    action,
    target_type,
    target_id,
    request_id,
    outcome,
  };
}

// tenant_settings_policy_sync runs on both initial creation and subsequent updates.
export function settingsAudit(tenantId) {
  return {
    tenant_id: tenantId,
    actor_type: "SYSTEM",
    actor_id: "SYSTEM",
    action: "policy.configuration_updated",
    target_type: "policy_configuration",
    target_id: "workspace.settings",
    request_id: "tenant-settings-compatibility",
    outcome: "SUCCESS",
  };
}
