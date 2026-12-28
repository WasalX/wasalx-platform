import { setTheme } from "./shell";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { readFile } from "node:fs/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { tenantWorkspace } from "./tenant-view-ready";
import { captureViewport } from "./viewport-capture";
import { languageTag } from "../../lib/i18n/locales";
import { englishTenantMessages } from "../../lib/i18n/messages/en/tenant";
import { arabicTenantMessages } from "../../lib/i18n/messages/ar/tenant";
import { getMessages } from "../../lib/i18n/messages/index";

export function registerAuditPagingJourney(locale: "en" | "ar", role: string) {
  if (role !== "auditor") return;
  const timeZone = "America/Los_Angeles";
  const copy = locale === "ar" ? arabicTenantMessages : englishTenantMessages;

  test.describe("Audit pagination", () => {
    test.use({ timezoneId: timeZone });
    test("shows empty activity and reaches row 201 with local timestamps", { tag: "@desktop-only" }, async ({ page }) => {
      const now = new Date("2026-11-26T03:00:00.000Z");
      const rows = Array.from({ length: 201 }, (_, index) => ({
        id: "73000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
        action: "group_workspace.ticket_linked",
        detail: "Fixture audit entry " + (index + 1),
        actor_type: "SYSTEM",
        created_at: new Date(now.getTime() - (index + 1) * 60_000).toISOString(),
      }));
      const cursors: (string | null)[][] = [];
      await page.clock.setFixedTime(now);
      await page.route(url => url.pathname === "/api/audit", route => {
        const query = new URL(route.request().url()).searchParams;
        if (query.get("routine") !== "exclude") return route.fulfill({ json: [] });
        const id = query.get("cursorId");
        const offset = id ? rows.findIndex(row => row.id === id) + 1 : 0;
        cursors.push([id, query.get("cursor")]);
        return route.fulfill({ json: rows.slice(offset, offset + 100) });
      });

      await page.goto("/app?view=audit");
      const scope = page.getByRole("combobox", { name: copy["tenant.audit.scope.label"] });
      await scope.selectOption("include");
      await expect(page.getByText(copy["tenant.audit.emptyTitle"], { exact: true })).toBeVisible();
      await scope.selectOption("exclude");
      const entries = page.locator("[data-audit-row]");
      const more = page.getByRole("button", { name: copy["tenant.audit.loadOlder"], exact: true });
      for (const count of [100, 200]) {
        await expect(entries).toHaveCount(count);
        await expect(page.getByText("Fixture audit entry 201", { exact: true })).toHaveCount(0);
        await more.click();
      }
      await expect(entries).toHaveCount(201);
      await expect(entries.last()).toContainText("Fixture audit entry 201");
      await expect(more).toHaveCount(0);
      expect(cursors).toEqual([[null, null], [rows[99].id, rows[99].created_at], [rows[199].id, rows[199].created_at]]);

      const timestamp = rows[200].created_at;
      const display = new Intl.DateTimeFormat(languageTag(locale), { dateStyle: "medium", timeStyle: "short", timeZone });
      const time = entries.last().locator("time");
      await expect(time).toHaveAttribute("datetime", timestamp);
      await expect(time).toHaveAttribute("title", display.format(new Date(timestamp)));
    });
  });
}

/** Public HTTP fixtures exercise presentation and download; controller projection is tested separately. */
export async function auditWorkspaceJourney(page: Page, locale: "en" | "ar", role: string, info: TestInfo) {
  const copy: Readonly<Record<string, string>> = locale === "ar" ? arabicTenantMessages : englishTenantMessages;
  const shellCopy = getMessages(locale) as Readonly<Record<string, string>>;
  const actions = [
    ["group_workspace.ticket_linked", "groupTicketLinked"], ["group_workspace.read", "groupRead"],
    ["group_workspace.message_queued", "groupMessageQueued"], ["group_workspace.reaction_queued", "groupReactionQueued"],
    ["group_workspace.reaction_removal_queued", "groupReactionRemovalQueued"],
    ["workspace_email.route_pinned", "mailRoutePinned"], ["workspace_email.route_applied", "mailRouteApplied"],
    ["workspace_email.route_manually_overridden", "mailRouteOverridden"],
    ["delivery.retry_requested_from_workspace", "workspaceDeliveryRetry"],
    ["connection.meta_number_released", "metaNumberReleased"],
  ];
  const rows = actions.map(([action], index) => ({
    id: `audit-workspace-${index}`, action, detail: action,
    actor_type: ["WORKSPACE_USER", "WORKSPACE_AGENT", "USER", "SYSTEM", "PLATFORM_OPERATOR", "SERVICE"][index % 6],
    actor_id: `actor-reference-${index}`, actor: index % 6 === 2 ? "Maya Al-Salem" : "42",
    actor_display_name: index % 6 === 2 ? "Maya Al-Salem" : null,
    target: `ticket-reference-${index}`, request_id: `exact-request-${index}`,
    created_at: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
  }));
  const csv = '\uFEFF"actor_type","actor_id","action","request_id"\r\n"WORKSPACE_USER","actor-reference-0","group_workspace.ticket_linked","exact-request-0"\r\n';
  const requests: string[] = [];
  await page.route("**/api/audit?*", async route => {
    requests.push(route.request().method());
    await route.fulfill({ json: rows });
  });
  await page.route("**/api/audit/export?*", async route => {
    requests.push(route.request().method());
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("from")).toMatch(/T00:00:00\.000Z$/u);
    expect(query.get("to")).toMatch(/T23:59:59\.999Z$/u);
    expect(query.get("limit")).toBe("5000");
    await route.fulfill({ contentType: "text/csv; charset=utf-8", headers: { "content-disposition": 'attachment; filename="wasalx-audit-fixture.csv"' }, body: csv });
  });
  await page.goto("/app?view=audit");
  await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
  const anyExport = page.getByRole("button", { name: copy["tenant.audit.export.open"], exact: true });
  const exportButton = tenantWorkspace(page).locator("#page-actions").getByRole("button", { name: copy["tenant.audit.export.open"], exact: true });
  if (role === "agent") {
    await expect(page.getByRole("link", { name: shellCopy["shell.settings.audit"], exact: true })).toHaveCount(0);
    await expect(page.locator("[data-audit-row]")).toHaveCount(0);
    await expect(anyExport).toHaveCount(0);
    expect(requests).toEqual([]);
    return;
  }
  await expect(page.getByRole("heading", { level: 1, name: shellCopy["shell.settings.audit"], exact: true })).toBeVisible();
  const heading = page.getByRole("heading", { level: 1, name: shellCopy["shell.settings.audit"], exact: true });
  await page.getByRole("combobox", { name: copy["tenant.audit.scope.label"] }).selectOption("include");
  const entries = page.locator("[data-audit-row]");
  await expect(entries).toContainText(actions.map(([, key]) => copy[`tenant.audit.action.${key}`]));
  await expect(entries).toHaveCount(rows.length);
  for (const [index, row] of rows.entries()) {
    await expect(entries.nth(index)).toContainText(index % 6 === 2 ? "Maya Al-Salem" : copy[`tenant.audit.actor.${["member", "agent", "member", "automation", "support", "automation"][index % 6]}`]);
    if (role === "auditor") {
      // Raw references are the auditor's only, folded until asked for.
      const reference = entries.nth(index).getByText(row.actor_id, { exact: true });
      await expect(reference).toBeHidden();
      await entries.nth(index).locator("summary").click();
      await expect(reference).toBeVisible();
      await expect(entries.nth(index).getByText(row.target, { exact: true })).toBeVisible();
      await entries.nth(index).locator("summary").click();
    }
    else await expect(entries.nth(index)).not.toContainText(row.actor_id);
  }
  await expect(page.locator("[data-audit-log]")).not.toContainText(/zammad|group_workspace\.|workspace_email\.|connection\.meta_number_released/iu);
  const search = page.getByPlaceholder(copy["tenant.audit.search"], { exact: true });
  await search.fill(copy["tenant.audit.action.mailRoutePinned"]);
  await expect(entries).toHaveCount(1);
  await search.fill("NO_MATCH_AUDIT");
  await expect(page.getByText(copy["tenant.audit.noMatchesTitle"], { exact: true })).toBeVisible();
  await search.fill("");
  await expect(entries).toHaveCount(rows.length);
  if (info.project.name === "tablet-820") {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
    await info.attach("audit-workspace-dark", { body: await captureViewport(page, heading, [entries.first()]), contentType: "image/png" });
    await setTheme(page, "light");
    await expect(page.locator('[data-application-ready="true"]')).toHaveClass("theme-light");
    await info.attach("audit-workspace-light", { body: await captureViewport(page, heading, [entries.first()]), contentType: "image/png" });
    await setTheme(page, "dark");
  } else if (["tenant_owner", "auditor"].includes(role)) {
    await info.attach("audit-workspace", { body: await captureViewport(page, heading, [entries.first()]), contentType: "image/png" });
  }
  expect((await (await axeOnReady(page, "[data-audit-log]")).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([]);
  if (role === "supervisor") await expect(anyExport).toHaveCount(0);
  else {
    await exportButton.click();
    const dialog = page.getByRole("dialog", { name: copy["tenant.audit.export.title"], exact: true });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await exportButton.click();
    const downloaded = page.waitForEvent("download");
    await dialog.getByRole("button", { name: copy["tenant.audit.export.download"], exact: true }).click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe("wasalx-audit-fixture.csv");
    expect(await readFile((await download.path())!, "utf8")).toBe(csv);
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: locale === "ar" ? "سجل التدقيق" : "Audit log from" })).toBeVisible();
  }
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(method => method === "GET")).toBe(true);
}
