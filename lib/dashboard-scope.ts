/** How much of the dashboard a view reads. Each scope holds everything the one before it does. */
export type DashboardScope = "shell" | "home" | "full";
export const DASHBOARD_VIEW_HEADER = "x-wasalx-dashboard-view";

const RANK: Record<DashboardScope, number> = { shell: 0, home: 1, full: 2 };
const FULL_VIEWS = new Set([
  "audit",
  "connections",
  "deliveries",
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
  if (view && FULL_VIEWS.has(view)) return "full";
  return view && SHELL_VIEWS.has(view) ? "shell" : "home";
}

/** Data without a scope is complete. */
export const dashboardCovers = (
  loaded: DashboardScope | undefined,
  needed: DashboardScope,
) => RANK[loaded ?? "full"] >= RANK[needed];

const isProblem = (row: Record<string, unknown>) =>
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
  return {
    ...data,
    scope,
    // Home counts the groups that are on.
    groups:
      scope === "home"
        ? data.groups.map(({ id, enabled }) => ({ id, enabled }))
        : [],
    rules: [],
    // The first row tells Home that the workspace has sent something.
    deliveries: data.deliveries.filter(
      (row, index) => index === 0 || isProblem(row),
    ),
    audit: scope === "home" ? data.audit.slice(0, 4) : [],
  };
}
