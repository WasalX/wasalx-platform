import type { GroupAboutDetails } from "./group-about";
import {
  type RecordRow,
  type TenantTranslator,
  isOpaqueIdentifier,
} from "../tenant-ui";

const GROUP_ACTIVATION_CODES = new Set([
  "CONFIGURATION_REQUIRED",
  "CONNECTION_NOT_WORKING",
  "CONNECTION_OPERATION_PENDING",
  "WEBHOOK_ROUTE_NOT_ACTIVE",
  "PROVIDER_SESSION_NOT_WORKING",
  "WAHA_WORKER_NOT_READY",
  "GROUP_SYNC_STALE",
  "ZAMMAD_NOT_WORKING",
  "RULE_SET_NOT_ACTIVE",
  "NO_ENABLED_RULES",
  "ZAMMAD_ROUTING_NOT_READY",
  "GROUP_BOT_ALREADY_DESIGNATED",
]);
export const GROUP_ACTIVATION_COPY: Record<string, string> = {
  CONFIGURATION_REQUIRED: "tenant.group.configuration.blockers.configuration",
  CONNECTION_NOT_WORKING: "tenant.group.configuration.blockers.connection",
  CONNECTION_OPERATION_PENDING:
    "tenant.group.configuration.blockers.pendingOperation",
  WEBHOOK_ROUTE_NOT_ACTIVE: "tenant.group.configuration.blockers.webhook",
  PROVIDER_SESSION_NOT_WORKING: "tenant.group.configuration.blockers.session",
  WAHA_WORKER_NOT_READY: "tenant.group.configuration.blockers.worker",
  GROUP_SYNC_STALE: "tenant.group.configuration.blockers.syncStale",
  ZAMMAD_NOT_WORKING: "tenant.group.configuration.blockers.caseWorkspace",
  RULE_SET_NOT_ACTIVE: "tenant.group.configuration.blockers.ruleInactive",
  NO_ENABLED_RULES: "tenant.group.configuration.blockers.noTriggers",
  ZAMMAD_ROUTING_NOT_READY:
    "tenant.group.configuration.blockers.routingUnverified",
  GROUP_BOT_ALREADY_DESIGNATED:
    "tenant.group.configuration.blockers.designatedBot",
  READINESS_UNAVAILABLE:
    "tenant.group.configuration.blockers.readinessUnavailable",
};
export function groupActivationCodes(row: RecordRow) {
  const raw = Array.isArray(row.activation_blocker_codes)
    ? row.activation_blocker_codes
    : [];
  const codes = raw
    .map(String)
    .map((code) =>
      GROUP_ACTIVATION_CODES.has(code) ? code : "READINESS_UNAVAILABLE",
    );
  if (row.activation_ready !== true && !codes.length)
    codes.push("READINESS_UNAVAILABLE");
  return [...new Set(codes)];
}

export type GroupRuleSetOption = {
  id: string;
  name: string;
  version: number;
  state: string;
  enabled_rule_count: number;
};

export type GroupConfigurationDetail = RecordRow & {
  id: string;
  display_name?: string;
  provider_display_name?: string;
  external_group_id?: string;
  provider?: string;
  phone_e164?: string;
  connection_state?: string;
  zammad_state?: string | null;
  working_session_count?: number;
  rule_set_id?: string | null;
  zammad_group_id?: string | null;
  default_priority?: string | null;
  assignment_mode?: string | null;
  fixed_owner_id?: string | null;
  sla_policy_id?: string | null;
  business_hours_mode?: string | null;
  business_hours_calendar_id?: string | null;
  after_hours_zammad_group_id?: string | null;
  after_hours_acknowledgement_template?: string | null;
  ticket_events_managed?: {
    reference_received: boolean;
    before_agent_reply: boolean;
  };
  acknowledgement_template?: string | null;
  agent_prefix?: string | null;
  agent_identity_placement?: "HEADER" | "FOOTER" | "OFF" | null;
  max_identifiers?: number | null;
  media_enabled?: boolean | null;
  retention_days?: number | null;
  binding_state?: string | null;
  binding_revision?: number | null;
  available_rule_sets?: GroupRuleSetOption[];
};

export type GroupConfigurationForm = {
  displayName: string;
  ruleSetId: string;
  zammadGroupId: string;
  defaultPriority: "low" | "normal" | "high";
  assignmentMode: "zammad_auto" | "fixed_owner" | "unassigned";
  fixedOwnerId: string;
  slaPolicyId: string;
  businessHoursMode: "ALWAYS" | "ZAMMAD_CALENDAR";
  businessHoursCalendarId: string;
  afterHoursZammadGroupId: string;
  afterHoursAcknowledgementTemplate: string;
  acknowledgementTemplate: string;
  agentPrefix: string;
  agentIdentityPlacement: "HEADER" | "FOOTER" | "OFF";
  maxIdentifiers: string;
  mediaEnabled: boolean;
  retentionDays: string;
  state: "DRAFT" | "ACTIVE" | "PAUSED";
};

export type GroupHistoryDetail = {
  capture_enabled: boolean;
  enabled_at: string | null;
  retention_days: number;
  visibility: "RESTRICTED" | "ALL_AGENTS";
  agent_prefix: string;
  agent_identity_placement: "HEADER" | "FOOTER" | "OFF";
  version: number;
  group_workspace_enabled: boolean;
  grants: Array<{
    id: string;
    subject_type: "USER" | "TEAM";
    subject_external_id: string;
  }>;
  /** Only for people who may change groups, and only from servers that keep it. */
  details?: GroupAboutDetails;
};
export type GroupHistoryForm = {
  captureEnabled: boolean;
  retentionDays: string;
  visibility: "RESTRICTED" | "ALL_AGENTS";
  agentPrefix: string;
  agentIdentityPlacement: "HEADER" | "FOOTER" | "OFF";
};

export function groupHistoryFormFromDetail(
  detail: Partial<GroupHistoryDetail>,
): GroupHistoryForm | null {
  const retentionDays = Number(detail.retention_days);
  if (
    typeof detail.capture_enabled !== "boolean" ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 3650 ||
    !["RESTRICTED", "ALL_AGENTS"].includes(String(detail.visibility)) ||
    typeof detail.agent_prefix !== "string" ||
    !["HEADER", "FOOTER", "OFF"].includes(
      String(detail.agent_identity_placement),
    )
  )
    return null;
  return {
    captureEnabled: detail.capture_enabled,
    retentionDays: String(retentionDays),
    visibility: detail.visibility as GroupHistoryForm["visibility"],
    agentPrefix: detail.agent_prefix,
    agentIdentityPlacement:
      detail.agent_identity_placement as GroupHistoryForm["agentIdentityPlacement"],
  };
}

export type ZammadRoutingCatalog = {
  instanceId: string;
  fetchedAt: string;
  expiresAt: string;
  groups: Array<{
    id: string;
    name: string;
    active: boolean;
    serviceIdentityCanCreate: boolean;
  }>;
  owners: Array<{
    id: string;
    name: string;
    login: string;
    active: boolean;
    groupIds: string[];
  }>;
  slas: Array<{
    id: string;
    name: string;
    active: boolean;
    calendarId?: string;
  }>;
  calendars: Array<{
    id: string;
    name: string;
    active: boolean;
    timezone?: string;
  }>;
};

export function groupFormFromDetail(
  detail: GroupConfigurationDetail,
): GroupConfigurationForm {
  return {
    displayName: String(
      detail.display_name ?? detail.provider_display_name ?? "",
    ),
    ruleSetId: String(detail.rule_set_id ?? ""),
    zammadGroupId: String(detail.zammad_group_id ?? ""),
    defaultPriority: (["low", "normal", "high"].includes(
      String(detail.default_priority),
    )
      ? String(detail.default_priority)
      : "normal") as GroupConfigurationForm["defaultPriority"],
    assignmentMode: (["zammad_auto", "fixed_owner", "unassigned"].includes(
      String(detail.assignment_mode),
    )
      ? String(detail.assignment_mode)
      : "zammad_auto") as GroupConfigurationForm["assignmentMode"],
    fixedOwnerId: String(detail.fixed_owner_id ?? ""),
    slaPolicyId: String(detail.sla_policy_id ?? ""),
    businessHoursMode:
      detail.business_hours_mode === "ZAMMAD_CALENDAR"
        ? "ZAMMAD_CALENDAR"
        : "ALWAYS",
    businessHoursCalendarId: String(detail.business_hours_calendar_id ?? ""),
    afterHoursZammadGroupId: String(detail.after_hours_zammad_group_id ?? ""),
    afterHoursAcknowledgementTemplate: String(
      detail.after_hours_acknowledgement_template ?? "",
    ),
    acknowledgementTemplate: String(
      detail.acknowledgement_template ??
        "Case {{tickets}} is now being tracked by WasalX.",
    ),
    agentPrefix: String(detail.agent_prefix ?? "Support"),
    agentIdentityPlacement: (["HEADER", "FOOTER", "OFF"].includes(
      String(detail.agent_identity_placement),
    )
      ? String(detail.agent_identity_placement)
      : "HEADER") as GroupConfigurationForm["agentIdentityPlacement"],
    maxIdentifiers: String(detail.max_identifiers ?? 20),
    mediaEnabled:
      detail.media_enabled == null ? true : Boolean(detail.media_enabled),
    retentionDays: String(detail.retention_days ?? 30),
    state: (["DRAFT", "ACTIVE", "PAUSED"].includes(String(detail.binding_state))
      ? String(detail.binding_state)
      : "DRAFT") as GroupConfigurationForm["state"],
  };
}

/** A group needs a team before it can open a case. */
export function groupHasTeam(row: RecordRow) {
  const destination = String(row.zammad_group ?? "").trim();
  return Boolean(destination) && destination !== "Not configured";
}

export function groupHasRule(row: RecordRow) {
  const rule = String(row.rule_name ?? "").trim();
  return Boolean(rule) && rule !== "Not configured";
}

const SETUP_CODES = new Set([
  "CONFIGURATION_REQUIRED",
  "RULE_SET_NOT_ACTIVE",
  "NO_ENABLED_RULES",
]);

/** Something an administrator has to choose, as opposed to a number or server that is down. */
export function groupNeedsSetup(row: RecordRow) {
  return (
    !groupHasTeam(row) ||
    !groupHasRule(row) ||
    (!row.enabled &&
      groupActivationCodes(row).some((code) => SETUP_CODES.has(code)))
  );
}

/** The team's name; ids are looked up in the team list and never shown. */
export function groupDestination(
  value: unknown,
  t: TenantTranslator,
  teamNames?: ReadonlyMap<string, string>,
) {
  const destination = String(value ?? "").trim();
  if (!destination || destination === "Not configured")
    return t("tenant.group.destinationNotConfigured");
  return (
    teamNames?.get(destination) ??
    (isOpaqueIdentifier(destination) || /^\d+$/u.test(destination)
      ? t("tenant.group.destinationConfigured")
      : destination)
  );
}

export type RuleSetVersion = { id: string; rules?: GroupRule[] };
export type GroupRule = {
  id?: string;
  name: string;
  matcherType?: string;
  pattern?: string;
  prefix?: string | null;
  digitLength?: number | null;
  enabled?: boolean;
};
