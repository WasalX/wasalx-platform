import { matchesAuditFilter, parseAuditFilter } from "../../lib/audit-filter";
import { AUDIT_AREAS } from "../../packages/core/src/audit-areas";
import { navigateToView } from "./shell";
import { expect, test, type Page } from "@playwright/test";
import type { TeamAccessData } from "../../lib/control-plane-data";
import { formatNumber } from "../../lib/i18n/format.ts";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import {
  openSettingsSection,
  tenantWorkspace,
  waitForTenantView,
} from "./tenant-view-ready";

// Issue 1418: browser journeys for Team tabs and search (#1389), Settings and Audit URL state (#1386)
// and the Audit category filter (#1382). They run in the tenant_admin and supervisor shards only (#527).

const now = "2026-12-01T09:00:00.000Z";

const teamMember = (
  index: number,
  name: string,
  email: string,
  role: string,
) => ({
  id: `34180000-0000-4000-8000-00000000000${index}`,
  user_id: `34180000-0000-4000-8000-00000000001${index}`,
  email,
  display_name: name,
  role,
  state: "ACTIVE",
  version: 1,
  created_at: now,
  updated_at: now,
  is_current_user: false,
  whatsapp_numbers: [],
});

const teamData: TeamAccessData = {
  members: [
    teamMember(1, "Noor Haddad", "noor@example.test", "tenant_admin"),
    teamMember(2, "Rami Saleh", "rami@example.test", "supervisor"),
    teamMember(3, "Hala Aziz", "hala@example.test", "agent"),
  ],
  invitations: [
    {
      id: "34180000-0000-4000-8000-000000000021",
      email: "dana@example.test",
      display_name: "Dana Fares",
      role: "agent",
      state: "PENDING",
      version: 1,
      created_at: now,
      updated_at: now,
      expires_at: "2026-12-06T09:00:00.000Z",
      delivery_state: "SENT",
    },
  ],
  capabilities: {
    can_invite: true,
    can_manage_members: true,
    can_manage_owners: false,
  },
};

const auditActions = [
  [
    "group_workspace.ticket_linked",
    "tenant.audit.action.groupTicketLinked",
    "group",
  ],
  [
    "workspace_email.route_pinned",
    "tenant.audit.action.mailRoutePinned",
    "workspace",
  ],
  ["group_workspace.read", "tenant.audit.action.groupRead", "group"],
  [
    "delivery.retry_requested_from_workspace",
    "tenant.audit.action.workspaceDeliveryRetry",
    "delivery",
  ],
  [
    "connection.meta_number_released",
    "tenant.audit.action.metaNumberReleased",
    "connection",
  ],
] as const;

const auditRows = auditActions.map(([action], index) => ({
  id: `34180000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
  action,
  detail: action,
  actor_type: "SYSTEM",
  created_at: new Date(
    Date.parse(now) - (index + 1) * 3 * 3_600_000,
  ).toISOString(),
}));

function urlParam(page: Page, key: string) {
  return new URL(page.url()).searchParams.get(key);
}

export function registerUrlStateJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  // Section and category keys are composed at run time, so the translator takes any message key.
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const number = (value: number) => formatNumber(value, locale);

  if (role === "tenant_admin") {
    test("Team member search and screens persist in the URL across reload and history", async ({
      page,
    }) => {
      await page.route("**/api/team", (route) =>
        route.fulfill({ json: teamData }),
      );
      await open(page, "team");
      const workspace = tenantWorkspace(page);
      const accountsButton = workspace
        .getByRole("navigation", { name: t("people.more"), exact: true })
        .getByRole("button", { name: t("people.accounts") });
      const back = workspace.getByRole("button", {
        name: t("people.back"),
        exact: true,
      });
      const search = workspace.getByRole("textbox", {
        name: t("tenant.team.search.placeholder"),
        exact: true,
      });
      const people = workspace.locator(".team-members-table tbody tr");
      const invitations = people.filter({ hasText: t("people.invited") });
      const memberRows = people.filter({ hasNotText: t("people.invited") });
      const searchMeta = workspace.locator(".team-search-meta");
      const noMatches = workspace.getByText(t("people.noMatches"), {
        exact: true,
      });

      await expect(memberRows).toHaveCount(3);
      await expect(invitations).toHaveCount(1);
      await expect(searchMeta).toHaveCount(0);

      // The slash shortcut focuses the member search.
      await page.keyboard.press("/");
      await expect(search).toBeFocused();

      // A name query narrows members, shows the count, hides invitations and syncs q.
      await search.fill("rami");
      await expect(memberRows).toHaveCount(1);
      await expect(memberRows.first()).toContainText("rami@example.test");
      await expect(searchMeta).toContainText(
        t("tenant.team.search.count", { visible: number(1), total: number(4) }),
      );
      await expect(invitations).toHaveCount(0);
      await expect.poll(() => urlParam(page, "q")).toBe("rami");

      await page.reload();
      await waitForTenantView(page, "team");
      await expect(search).toHaveValue("rami");
      await expect(memberRows).toHaveCount(1);
      await expect(memberRows.first()).toContainText("rami@example.test");
      await expect(searchMeta).toContainText(
        t("tenant.team.search.count", { visible: number(1), total: number(4) }),
      );

      // The count's clear action restores every member and the invitation and drops q.
      await searchMeta
        .getByRole("button", {
          name: t("tenant.team.search.clear"),
          exact: true,
        })
        .click();
      await expect(search).toHaveValue("");
      await expect(memberRows).toHaveCount(3);
      await expect(invitations).toHaveCount(1);
      await expect.poll(() => urlParam(page, "q")).toBeNull();

      // An invitation-only match lists just the invitation.
      await search.fill("dana");
      await expect(noMatches).toHaveCount(0);
      await expect(memberRows).toHaveCount(0);
      await expect(invitations).toHaveCount(1);
      await expect(invitations.first()).toContainText("dana@example.test");
      await expect(searchMeta).toContainText(
        t("tenant.team.search.count", { visible: number(1), total: number(4) }),
      );

      // A query with no match empties the list; the empty state's clear action restores them.
      await search.fill("no-such-member-1418");
      await expect(noMatches).toBeVisible();
      await expect(people).toHaveCount(0);
      await expect.poll(() => urlParam(page, "q")).toBe("no-such-member-1418");
      await workspace
        .locator(".team-panel")
        .getByRole("button", {
          name: t("tenant.team.search.clear"),
          exact: true,
        })
        .click();
      await expect(noMatches).toHaveCount(0);
      await expect(memberRows).toHaveCount(3);
      await expect(invitations).toHaveCount(1);
      await expect(search).toHaveValue("");
      await expect.poll(() => urlParam(page, "q")).toBeNull();

      // The selected tab is kept in the URL across reload and back/forward.
      const accounts = workspace.getByRole("region", {
        name: t("tenant.workspaceAccess.title"),
        exact: true,
      });
      await accountsButton.click();
      await expect(people).toHaveCount(0);
      await expect(accounts).toBeVisible();
      await expect.poll(() => urlParam(page, "tab")).toBe("accounts");

      await page.reload();
      await waitForTenantView(page, "team");
      await expect(accounts).toBeVisible();
      await expect.poll(() => urlParam(page, "tab")).toBe("accounts");

      await navigateToView(page, "audit");
      await waitForTenantView(page, "audit");
      await expect.poll(() => urlParam(page, "view")).toBe("audit");
      expect(urlParam(page, "tab")).toBeNull();

      await page.goBack();
      await waitForTenantView(page, "team");
      await expect.poll(() => urlParam(page, "tab")).toBe("accounts");
      await expect(people).toHaveCount(0);
      await expect(accounts).toBeVisible();

      await page.goForward();
      await waitForTenantView(page, "audit");
      expect(urlParam(page, "tab")).toBeNull();
      await page.goBack();
      await waitForTenantView(page, "team");
      await expect(accounts).toBeVisible();

      // The default tab is not written to the URL.
      await back.click();
      await expect(accounts).toHaveCount(0);
      await expect(memberRows).toHaveCount(3);
      await expect.poll(() => urlParam(page, "tab")).toBeNull();
    });

    test("Settings sections sync the tab URL and open from the Quick Jump Settings sections group", async ({
      page,
    }, testInfo) => {
      const workspace = tenantWorkspace(page);
      const panel = workspace.locator("#settings-panel");
      const merged: Record<string, string> = {
        identity: "security",
        groupHistory: "privacy",
      };
      const expectSection = async (key: string, tab = key) => {
        await expect(panel).toHaveAccessibleName(
          t(`tenant.settings.sections.${merged[key] ?? key}`),
        );
        await expect.poll(() => urlParam(page, "tab")).toBe(tab);
      };

      await open(page, "settings");
      await expectSection("general");
      await expect(workspace.getByRole("tablist")).toHaveCount(0);

      await openSettingsSection(page, "security");
      await expectSection("security");
      await page.reload();
      await waitForTenantView(page, "settings");
      await expectSection("security");

      await navigateToView(page, "team");
      await waitForTenantView(page, "team");
      expect(urlParam(page, "tab")).toBeNull();
      await page.goBack();
      await waitForTenantView(page, "settings");
      await expectSection("security");

      // A link from before the merge opens the section that took it over; one this role cannot open shows General.
      await openSettingsSection(page, "identity");
      await expectSection("identity");
      await openSettingsSection(page, "mailboxes");
      await expect(panel).toHaveAccessibleName(
        t("tenant.settings.sections.general"),
      );

      // Quick Jump lists the readable Settings sections in their own group and opens the exact tab.
      const trigger = page.getByRole("button", {
        name: t("shell.search"),
        exact: true,
      });
      const dialog = page.getByRole("dialog", {
        name: t("tenant.quickJump.title"),
        exact: true,
      });
      const sectionsGroup = dialog.getByRole("group", {
        name: t("tenant.quickJump.group.sections"),
        exact: true,
      });
      // The search dialog uses the names of the Settings list; two older sections keep their own.
      const sectionLabel = (key: string) =>
        t(
          key === "identity" || key === "groupHistory"
            ? `tenant.settings.sections.${key}`
            : `shell.settings.${key === "security" ? "signIn" : key}`,
        );
      const sectionOption = (key: string) =>
        sectionsGroup.getByRole("option").filter({
          has: page.locator("b", {
            hasText: new RegExp(`^${sectionLabel(key)}$`, "u"),
          }),
        });

      await navigateToView(page, "team");
      await waitForTenantView(page, "team");
      // On a phone an open Settings section shows its own back button instead of the shell tools.
      if (testInfo.project.name === "mobile-390") {
        await expect(trigger).toBeHidden();
        return;
      }
      await trigger.click();
      await expect(dialog).toBeVisible();
      await expect(sectionsGroup.getByRole("option").locator("b")).toHaveText(
        [
          "general",
          "identity",
          "security",
          "groupHistory",
          "privacy",
          "hours",
          "targets",
          "replies",
          "tags",
          "rating",
          "developer",
          "roles",
          "teams",
        ].map(sectionLabel),
      );
      await sectionOption("privacy").click();
      await expect(dialog).toHaveCount(0);
      await waitForTenantView(page, "settings");
      await expectSection("privacy");

      // From Settings itself, Quick Jump switches the section in place.
      await trigger.click();
      await expect(dialog).toBeVisible();
      await sectionOption("groupHistory").click();
      await expect(dialog).toHaveCount(0);
      await expectSection("groupHistory");
      await expect.poll(() => urlParam(page, "view")).toBe("settings");
    });
  }

  if (role === "supervisor") {
    test("Audit category filter, exact timestamps, clear action, and query and scope URL state", async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date(now));
      const person = {
        id: "34180000-0000-4000-8000-000000000099",
        display_name: "Fixture member",
      };
      await page.route("**/api/audit/people", (route) =>
        route.fulfill({ json: [person] }),
      );
      await page.route("**/api/audit?*", (route) => {
        const filter = parseAuditFilter(
          new URL(route.request().url()).searchParams,
        );
        return route.fulfill({
          json: auditRows.filter((row) => matchesAuditFilter(row, filter)),
        });
      });
      await page.goto("/app?view=audit&filter=all");
      const workspace = await waitForTenantView(page, "audit");
      const entries = workspace.locator("[data-audit-row]");
      const scope = workspace.getByRole("combobox", {
        name: t("tenant.audit.scope.label"),
        exact: true,
      });
      const category = workspace.getByRole("combobox", {
        name: t("auditLog.areaLabel"),
        exact: true,
      });
      const search = workspace.getByRole("textbox", {
        name: t("tenant.audit.search"),
        exact: true,
      });
      const clearFilters = workspace.getByRole("button", {
        name: t("common.actions.clearFilters"),
        exact: true,
      });
      const label = (index: number) => t(auditActions[index]![1]);

      await expect(scope).toHaveValue("include");
      await expect(entries).toHaveCount(auditRows.length);
      expect(urlParam(page, "filter")).toBe("all");

      // Each row shows its local time under its local day, and keeps the exact timestamp.
      const timeZone = await page.evaluate(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone,
      );
      const local = (options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat(languageTag(locale), { ...options, timeZone });
      const exact = local({ dateStyle: "medium", timeStyle: "short" });
      const time = local({ timeStyle: "short" });
      const fullDay = local({
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      });
      const today = fullDay.format(new Date(now));
      const yesterday = fullDay.format(new Date(Date.parse(now) - 86_400_000));
      const dayTitles: string[] = [];
      for (const [index, row] of auditRows.entries()) {
        const entry = entries.nth(index);
        const at = new Date(row.created_at);
        await expect(entry).toContainText(label(index));
        await expect(entry.locator("time")).toHaveAttribute(
          "datetime",
          row.created_at,
        );
        await expect(entry.locator("time")).toHaveAttribute(
          "title",
          exact.format(at),
        );
        await expect(entry.locator("time")).toHaveText(time.format(at));
        const day = fullDay.format(at);
        const title =
          day === today
            ? t("auditLog.today")
            : day === yesterday
              ? t("auditLog.yesterday")
              : day;
        if (dayTitles.at(-1) !== title) dayTitles.push(title);
      }
      await expect(
        workspace.locator("[data-audit-log]").getByRole("heading", { level: 2 }),
      ).toHaveText(dayTitles);

      // The area filter always offers every area, asks the server for that area, and stays in the URL.
      await expect(category).toHaveValue("all");
      await expect(category.locator("option")).toHaveCount(
        AUDIT_AREAS.length + 1,
      );
      await category.selectOption("group");
      await expect(entries).toHaveCount(2);
      await expect.poll(() => urlParam(page, "area")).toBe("group");
      await expect(entries.nth(0)).toContainText(label(0));
      await expect(entries.nth(1)).toContainText(label(2));
      await category.selectOption("connection");
      await expect(entries).toHaveCount(1);
      await expect(entries.first()).toContainText(label(4));

      // An area with no activity offers the way back, and a reload keeps the person and period.
      await category.selectOption("billing");
      await expect(entries).toHaveCount(0);
      await clearFilters.click();
      await expect(entries).toHaveCount(auditRows.length);
      const people = workspace.getByRole("combobox", {
        name: t("auditLog.personLabel"),
        exact: true,
      });
      const period = workspace.getByRole("combobox", {
        name: t("auditLog.periodLabel"),
        exact: true,
      });
      await people.selectOption(person.id);
      await expect(entries).toHaveCount(0);
      await people.selectOption("automation");
      await expect(entries).toHaveCount(auditRows.length);
      await period.selectOption("custom");
      const through = workspace.getByLabel(t("auditLog.through"), {
        exact: true,
      });
      await expect(through).toBeVisible();
      await page.reload();
      await waitForTenantView(page, "audit");
      await expect(people).toHaveValue("automation");
      await expect(period).toHaveValue("custom");
      await expect(entries).toHaveCount(auditRows.length);
      await period.selectOption("any");
      await expect(through).toHaveCount(0);
      await people.selectOption("all");
      await expect.poll(() => urlParam(page, "period")).toBeNull();
      await expect.poll(() => urlParam(page, "actor")).toBeNull();
      await category.selectOption("connection");
      await expect(entries).toHaveCount(1);

      // A query outside the selected category shows no rows and one clear action that restores everything.
      await expect(clearFilters).toHaveCount(0);
      await search.fill(label(1));
      await expect(entries).toHaveCount(0);
      await expect(
        workspace.getByText(t("tenant.audit.noMatchesTitle"), { exact: true }),
      ).toBeVisible();
      await expect.poll(() => urlParam(page, "q")).toBe(label(1));
      await clearFilters.click();
      await expect(entries).toHaveCount(auditRows.length);
      await expect(category).toHaveValue("all");
      await expect(search).toHaveValue("");
      await expect(clearFilters).toHaveCount(0);
      await expect.poll(() => urlParam(page, "q")).toBeNull();
      expect(urlParam(page, "filter")).toBe("all");

      // The query and scope survive reload and back/forward.
      const query = label(3);
      await search.fill(query);
      await expect(entries).toHaveCount(1);
      await expect(entries.first()).toContainText(query);
      await expect.poll(() => urlParam(page, "q")).toBe(query);

      await page.reload();
      await waitForTenantView(page, "audit");
      await expect(search).toHaveValue(query);
      await expect(scope).toHaveValue("include");
      await expect(entries).toHaveCount(1);
      await expect(entries.first()).toContainText(query);
      expect(urlParam(page, "filter")).toBe("all");

      await navigateToView(page, "team");
      await waitForTenantView(page, "team");
      expect(urlParam(page, "q")).toBeNull();
      expect(urlParam(page, "filter")).toBeNull();
      await page.goBack();
      await waitForTenantView(page, "audit");
      await expect.poll(() => urlParam(page, "q")).toBe(query);
      expect(urlParam(page, "filter")).toBe("all");
      await expect(search).toHaveValue(query);
      await expect(scope).toHaveValue("include");
      await expect(entries).toHaveCount(1);

      // The default scope is not written to the URL.
      await scope.selectOption("exclude");
      await expect(scope).toHaveValue("exclude");
      await expect.poll(() => urlParam(page, "filter")).toBeNull();
      expect(urlParam(page, "q")).toBe(query);
    });
  }
}
