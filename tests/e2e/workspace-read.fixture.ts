import type { Page } from "@playwright/test";
import type { Availability } from "../../lib/hours-contract.ts";
import type { ReportSummary, WaitingSummary } from "../../lib/reports-contract.ts";
import type { ConversationPage } from "../../lib/conversations-contract.ts";
import type { IdentityStatus } from "../../lib/service-access-contract.ts";

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
/** Synthetic sibling-panel reads only. No native authorization or mutation evidence. */
export function workspaceReadFixture(role: string, method: string, body: unknown): { items: never[]; next_cursor: null } | { allowed: true } | ConversationPage | { items: never[]; next_cursor: null; can_create: false; mail_ready: false } | WaitingSummary | ReportSummary | Availability | IdentityStatus | null {
  if (method !== "POST" || !record(body) || Object.keys(body).sort().join() !== "input,operation" || !record(body.input)) return null;
  const input = body.input;
  if (["tenant_owner", "tenant_admin", "supervisor", "agent"].includes(role)) {
    // The shell's own reads: the Inbox count and the person's availability.
    if (body.operation === "WAITING_SUMMARY" && Object.keys(input).length === 0) return { teams: [], totals: { waiting: 0, open: 0, unassigned: 0, answered_today: 0 }, longest: [] };
    if (body.operation === "AVAILABILITY_SHOW" && Object.keys(input).length === 0) return { available: false, since: null };
    if (body.operation === "CHECK" && Object.keys(input).length === 0) return { allowed: true };
    if (body.operation === "CONVERSATION_LIST" && Object.keys(input).sort().join() === "limit,view" && input.limit === 50 && input.view === "all")
      return { items: [], next_cursor: null, counts: { waiting: 0, mine: 0, all: 0 } };
    if (body.operation === "LIST" && Object.keys(input).sort().join() === "limit,state" && input.limit === 50 && input.state === "open") return { items: [], next_cursor: null };
  }
  // Home's report numbers, for the roles that may read reports.
  if (body.operation === "REPORT_SUMMARY" && ["tenant_owner", "tenant_admin", "supervisor"].includes(role) && Object.keys(input).sort().join() === "from,to" &&
    [input.from, input.to].every(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(day)))
    return { timezone: "Asia/Riyadh", totals: { conversations: 0, answered: 0, closed: 0, first_reply_median_seconds: null, close_median_seconds: null, rating_average: null, rating_count: 0 }, by_day: [], by_team: [], by_agent: [] };
  if (body.operation === "TEAM_LIST" && Object.keys(input).join() === "limit" &&
    (input.limit === 50 && ["tenant_owner", "tenant_admin"].includes(role) || input.limit === 100 && role === "tenant_owner")) return { items: [], next_cursor: null };
  if (body.operation === "MAILBOX_LIST" && role === "tenant_owner" && Object.keys(input).length === 0) return { items: [], next_cursor: null, can_create: false, mail_ready: false };
  if (body.operation === "IDENTITY_STATUS" && role === "tenant_owner") {
    if (Object.keys(input).length !== 0) return null;
    return { mode: "FRESH", phase: "BOUND", portal_ready: true, access_required: false,
      status_version: "a".repeat(64), operation_id: "33000000-0000-4000-8000-000000000071",
      can_initialize: false, can_prepare: false, can_bind: false, can_complete: false, legacy_retirement_ready: false,
      legacy_member: null, groups: [], groups_next_cursor: null };
  }
  return null;
}
/** Conservative default for co-mounted SupportTeams/owner ServiceAccess in local UI journeys. */
export async function installWorkspaceReadFixture(page: Pick<Page, "route">, role: string) {
  await page.route("**/api/inbox", async route => {
    let body: unknown;
    try { body = route.request().postDataJSON(); } catch { return route.fallback(); }
    const value = workspaceReadFixture(role, route.request().method(), body);
    if (value === null) return route.fallback();
    return route.fulfill({ status: 200, json: value });
  });
}
