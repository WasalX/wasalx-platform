import {
  AUDIT_ACTOR_GROUPS,
  auditArea,
  isAuditArea,
  type AuditArea,
} from "../packages/core/src/audit-areas.ts";

/** What the audit page, its API routes and its export filter by. Times are UTC instants; `to` is exclusive. */
export type AuditFilter = {
  area?: AuditArea;
  actor?: string;
  action?: string;
  outcome?: "SUCCESS" | "DENIED" | "FAILED";
  targetType?: string;
  targetId?: string;
  from?: string;
  to?: string;
};
export type AuditPerson = { id: string; display_name: string };

const USER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const isAuditActor = (value: string) =>
  AUDIT_ACTOR_GROUPS.some((group) => group === value) || USER_ID.test(value);

/** Reads `area` and `actor`, and the dates when the caller has no rules of its own for them. */
export function parseAuditFilter(
  query: URLSearchParams,
  dates = true,
): AuditFilter {
  const filter: AuditFilter = {};
  const area = query.get("area");
  const actor = query.get("actor");
  if (area !== null) {
    if (!isAuditArea(area)) throw new Error("Audit area is invalid");
    filter.area = area;
  }
  if (actor !== null) {
    if (!isAuditActor(actor)) throw new Error("Audit actor is invalid");
    filter.actor = actor.toLowerCase();
  }
  const exactText = (key: "action" | "targetType" | "targetId") => {
    const value = query.get(key);
    if (value === null) return;
    if (!value || value.length > 255 || /[\p{Cc}\p{Cf}]/u.test(value))
      throw new Error(`Audit ${key} is invalid`);
    filter[key] = value;
  };
  exactText("action");
  exactText("targetType");
  exactText("targetId");
  const outcome = query.get("outcome");
  if (outcome !== null) {
    if (!["SUCCESS", "DENIED", "FAILED"].includes(outcome))
      throw new Error("Audit outcome is invalid");
    filter.outcome = outcome as AuditFilter["outcome"];
  }
  if (!dates) return filter;
  for (const key of ["from", "to"] as const) {
    const value = query.get(key);
    if (value === null) continue;
    const time = new Date(value);
    if (value.length > 40 || !Number.isFinite(time.getTime()))
      throw new Error("Audit date is invalid");
    filter[key] = time.toISOString();
  }
  if (filter.from && filter.to && filter.from >= filter.to)
    throw new Error("Audit start must be earlier than its end");
  return filter;
}

function actorMatches(row: Record<string, unknown>, actor: string) {
  const type = String(row.actor_type ?? "");
  const helpdesk = type === "WORKSPACE_USER" || type === "WORKSPACE_AGENT";
  if (actor === "support") return type === "PLATFORM_OPERATOR";
  if (actor === "helpdesk") return helpdesk;
  if (actor === "automation")
    return type !== "USER" && type !== "PLATFORM_OPERATOR" && !helpdesk;
  return type === "USER" && String(row.actor_id ?? "").toLowerCase() === actor;
}

export function matchesAuditFilter(
  row: Record<string, unknown>,
  filter: AuditFilter,
) {
  const time = new Date(String(row.created_at)).getTime();
  return (
    (!filter.area || auditArea(row.action) === filter.area) &&
    (!filter.actor || actorMatches(row, filter.actor)) &&
    (!filter.action || String(row.action ?? "") === filter.action) &&
    (!filter.outcome || String(row.outcome ?? "SUCCESS") === filter.outcome) &&
    (!filter.targetType || String(row.target_type ?? "") === filter.targetType) &&
    (!filter.targetId || String(row.target_id ?? row.target ?? "") === filter.targetId) &&
    (!filter.from || time >= Date.parse(filter.from)) &&
    (!filter.to || time < Date.parse(filter.to))
  );
}
