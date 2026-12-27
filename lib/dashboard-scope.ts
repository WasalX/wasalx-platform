/** How much of the dashboard a view reads. Each scope holds everything the one before it does. */
export type DashboardScope = "shell" | "home" | "lists" | "full";
/** Problems of one kind that are listed one by one; the rest share one item. */
export const LISTED_PROBLEMS = 5;
export const DASHBOARD_VIEW_HEADER = "x-wasalx-dashboard-view";

const RANK: Record<DashboardScope, number> = {
  shell: 0,
  home: 1,
  lists: 2,
  full: 3,
};
// Only the message list itself reads messages that need nobody.
const FULL_VIEW = "deliveries";
const LIST_VIEWS = new Set([
  "audit",
  "connections",
  "groups",
  "library",
  "rules",
]);
// These read only what the navigation shows: numbers, problem deliveries and health.
const SHELL_VIEWS = new Set([
  "automation",
  "billing",
  "cases",
  "inbox",
  "plugins",
  "releases",
  "reports",
  "routing",
  "settings",
  "support",
  "team",
]);

export function dashboardScope(
  view: string | null | undefined,
): DashboardScope {
  if (view === FULL_VIEW) return "full";
  if (view && LIST_VIEWS.has(view)) return "lists";
  return view && SHELL_VIEWS.has(view) ? "shell" : "home";
}

/** Data without a scope is complete. */
export const dashboardCovers = (
  loaded: DashboardScope | undefined,
  needed: DashboardScope,
) => RANK[loaded ?? "full"] >= RANK[needed];

/** A message that needs a person. */
export const isProblemDelivery = (row: Record<string, unknown>) =>
  String(row.state).includes("FAILED") || row.state === "OUTCOME_UNKNOWN";

/** Leaves out the rows that no view of this scope reads. */
export function scopeDashboard<
  T extends {
    groups: Record<string, unknown>[];
    rules: unknown[];
    deliveries: Record<string, unknown>[];
    audit: unknown[];
  },
>(data: T, scope: DashboardScope): T & { scope: DashboardScope } {
  if (scope === "full") return { ...data, scope };
  // The first row tells Home that the workspace has sent something.
  const deliveries = data.deliveries.filter(
    (row, index) => index === 0 || isProblemDelivery(row),
  );
  if (scope === "lists") return { ...data, scope, deliveries };
  return {
    ...data,
    scope,
    // Home counts the groups that are on.
    groups:
      scope === "home"
        ? data.groups.map(({ id, enabled }) => ({ id, enabled }))
        : [],
    rules: [],
    deliveries,
    audit: scope === "home" ? data.audit.slice(0, 4) : [],
  };
}
