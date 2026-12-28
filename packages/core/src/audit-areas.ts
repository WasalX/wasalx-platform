/**
 * The areas an audit event can belong to, and the action roots that place it there.
 * Migration 0234 derives the same root in SQL (`app.audit_action_root`), so the audit
 * API filters by these lists and the portal labels its rows from them.
 */
export const AUDIT_AREA_ROOTS = {
  account: ["account"],
  team: ["team"],
  invitation: ["invitation"],
  support: ["support"],
  settings: ["settings"],
  billing: ["billing", "metering"],
  release: ["release"],
  platform: ["platform"],
  developer: ["developer"],
  notification: ["notification"],
  template: ["template"],
  privacy: ["privacy"],
  connection: ["connection", "meta", "waha", "whatsapp"],
  group: ["group"],
  routing: ["client", "routing"],
  rule: ["rule", "ticket"],
  bot: ["bot", "conversation"],
  plugin: ["bot_action"],
  case: ["case"],
  delivery: ["delivery"],
  review: ["review"],
  workspaceIntegration: ["zammad", "workspace_email"],
  audit: ["audit"],
  // Everything that no other area names.
  workspace: [],
} as const satisfies Record<string, readonly string[]>;

export type AuditArea = keyof typeof AUDIT_AREA_ROOTS;

export const AUDIT_AREAS = Object.keys(AUDIT_AREA_ROOTS) as AuditArea[];

export const isAuditArea = (value: unknown): value is AuditArea =>
  typeof value === "string" && Object.hasOwn(AUDIT_AREA_ROOTS, value);

const areaByRoot = new Map<string, AuditArea>(
  AUDIT_AREAS.flatMap((area) =>
    AUDIT_AREA_ROOTS[area].map((root) => [root, area] as const),
  ),
);

export const AUDIT_NAMED_ROOTS = [...areaByRoot.keys()];

/** Maximum accepted audit target identifier length across API and local fallbacks. */
export const AUDIT_TARGET_ID_MAX_LENGTH = 4096;

export function auditActionRoot(action: string) {
  return (
    /^(?:bot_action|workspace_email)(?=\.)/u.exec(action)?.[0] ??
    action.split(/[._]/u, 1)[0]!
  );
}

export function auditArea(action: unknown): AuditArea {
  return areaByRoot.get(auditActionRoot(String(action ?? ""))) ?? "workspace";
}

/** People are chosen by id; everyone who is not a member of the organization is chosen as a group. */
export const AUDIT_ACTOR_GROUPS = [
  "support",
  "helpdesk",
  "automation",
] as const;
export type AuditActorGroup = (typeof AUDIT_ACTOR_GROUPS)[number];
