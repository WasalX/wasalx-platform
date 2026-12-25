import { expect, test, type Page, type TestInfo } from "@playwright/test";
import type { TeamAccessData } from "../../lib/control-plane-data";
import { formatNumber } from "../../lib/i18n/format.ts";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { waitForTenantView } from "./tenant-view-ready";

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

  async function navigateFromSidebar(
    page: Page,
    view: string,
    testInfo: TestInfo,
  ) {
    if (testInfo.project.name === "mobile-390") {
      const toggle = page.getByRole("button", {
        name: t("tenant.sidebar.openNavigation"),
        exact: true,
      });
      if (
        (await toggle.isVisible()) &&
        (await toggle.getAttribute("aria-expanded")) === "false"
      ) {
        await toggle.click();
      }
    }
    await page
      .getByRole("navigation", {
        name: t("tenant.navigation.primary"),
        exact: true,
      })
      .locator(`a[href="/app?view=${view}"]`)
      .click();
    await waitForTenantView(page, view);
  }

  if (role === "tenant_admin") {
    test("Team member search and section tabs persist in the URL across reload and history", async ({
      page,
    }, testInfo) => {
      await page.route("**/api/team", (route) =>
        route.fulfill({ json: teamData }),
      );
      await open(page, "team");
      const workspace = page.locator("#main-content");
      const tablist = workspace.getByRole("tablist", {
        name: t("tenant.team.tabs.label"),
        exact: true,
      });
      const membersTab = tablist.getByRole("tab", {
        name: t("tenant.team.tabs.members"),
      });
      const accountsTab = tablist.getByRole("tab", {
        name: t("tenant.team.tabs.accounts"),
      });
      const search = workspace.getByRole("textbox", {
        name: t("tenant.team.search.placeholder"),
        exact: true,
      });
      const memberRows = workspace.locator(".team-members-table tbody tr");
      const invitations = workspace.locator(".team-invitations article");
      const searchMeta = workspace.locator(".team-search-meta");
      const noMembers = workspace
        .locator(".empty")
        .filter({ hasText: t("tenant.team.search.noMembersTitle") });
      const noInvitations = workspace
        .locator(".empty")
        .filter({ hasText: t("tenant.team.search.noInvitationsTitle") });

      await expect(membersTab).toHaveAttribute("aria-selected", "true");
      await expect(memberRows).toHaveCount(3);
      await expect(invitations).toHaveCount(1);
      await expect(searchMeta).toHaveCount(0);

      // The slash shortcut focuses the member search.
      await page.keyboard.press("/");
      await expect(search).toBeFocused();

      // A name query narrows members, shows the count, empties invitations and syncs q.
      await search.fill("rami");
      await expect(memberRows).toHaveCount(1);
      await expect(memberRows.first()).toContainText("rami@example.test");
      await expect(searchMeta).toContainText(
        t("tenant.team.search.count", { visible: number(1), total: number(3) }),
      );
      await expect(invitations).toHaveCount(0);
      await expect(noInvitations).toBeVisible();
      await expect.poll(() => urlParam(page, "q")).toBe("rami");

      await page.reload();
      await waitForTenantView(page, "team");
      await expect(search).toHaveValue("rami");
      await expect(memberRows).toHaveCount(1);
      await expect(memberRows.first()).toContainText("rami@example.test");
      await expect(searchMeta).toContainText(
        t("tenant.team.search.count", { visible: number(1), total: number(3) }),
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

      // An invitation-only match shows the no-members state with the invitation still listed.
      await search.fill("dana");
      await expect(noMembers).toBeVisible();
      await expect(memberRows).toHaveCount(0);
      await expect(invitations).toHaveCount(1);
      await expect(invitations.first()).toContainText("dana@example.test");
      await expect(searchMeta).toContainText(
        t("tenant.team.search.count", { visible: number(0), total: number(3) }),
      );

      // A query with no match empties both lists; the empty state's clear action restores them.
      await search.fill("no-such-member-1418");
      await expect(noMembers).toBeVisible();
      await expect(noInvitations).toBeVisible();
      await expect.poll(() => urlParam(page, "q")).toBe("no-such-member-1418");
      await noMembers
        .getByRole("button", {
          name: t("tenant.team.search.clear"),
          exact: true,
        })
        .click();
      await expect(noMembers).toHaveCount(0);
      await expect(memberRows).toHaveCount(3);
      await expect(invitations).toHaveCount(1);
      await expect(search).toHaveValue("");
      await expect.poll(() => urlParam(page, "q")).toBeNull();

      // The selected tab is kept in the URL across reload and back/forward.
      const accounts = workspace.getByRole("region", {
        name: t("tenant.workspaceAccess.title"),
        exact: true,
      });
      await accountsTab.click();
      await expect(accountsTab).toHaveAttribute("aria-selected", "true");
      await expect(accounts).toBeVisible();
      await expect.poll(() => urlParam(page, "tab")).toBe("accounts");

      await page.reload();
      await waitForTenantView(page, "team");
      await expect(accountsTab).toHaveAttribute("aria-selected", "true");
      await expect(accounts).toBeVisible();
      await expect.poll(() => urlParam(page, "tab")).toBe("accounts");

      await navigateFromSidebar(page, "audit", testInfo);
      await expect.poll(() => urlParam(page, "view")).toBe("audit");
      expect(urlParam(page, "tab")).toBeNull();

      await page.goBack();
      await waitForTenantView(page, "team");
      await expect.poll(() => urlParam(page, "tab")).toBe("accounts");
      await expect(accountsTab).toHaveAttribute("aria-selected", "true");
      await expect(membersTab).toHaveAttribute("aria-selected", "false");
      await expect(accounts).toBeVisible();

      await page.goForward();
      await waitForTenantView(page, "audit");
      expect(urlParam(page, "tab")).toBeNull();
      await page.goBack();
      await waitForTenantView(page, "team");
      await expect(accountsTab).toHaveAttribute("aria-selected", "true");

      // The default tab is not written to the URL.
      await membersTab.click();
      await expect(membersTab).toHaveAttribute("aria-selected", "true");
      await expect(memberRows).toHaveCount(3);
      await expect.poll(() => urlParam(page, "tab")).toBeNull();
    });

    test("Settings sections sync the tab URL and open from the Quick Jump Settings sections group", async ({
      page,
    }, testInfo) => {
      const workspace = page.locator("#main-content");
      const settingsTabs = workspace.getByRole("tablist", {
        name: t("tenant.settings.sections.label"),
        exact: true,
      });
      const section = (key: string) =>
        settingsTabs.getByRole("tab", {
          name: t(`tenant.settings.sections.${key}`),
          exact: true,
        });
      const panel = workspace.locator("#settings-panel");
      const expectSection = async (key: string) => {
        await expect(section(key)).toHaveAttribute("aria-selected", "true");
        await expect(panel).toHaveAttribute(
          "aria-labelledby",
          `settings-tab-${key}`,
        );
        await expect
          .poll(() => urlParam(page, "tab"))
          .toBe(key === "general" ? null : key);
      };

      await open(page, "settings");
      await expectSection("general");
      // Customer email is an owner section; an administrator sees the readable sections only.
      await expect(settingsTabs.getByRole("tab")).toHaveText(
        ["general", "identity", "security", "groupHistory", "privacy"].map(
          (key) => t(`tenant.settings.sections.${key}`),
        ),
      );

      await section("security").click();
      await expectSection("security");
      await expect(
        workspace.getByRole("heading", {
          name: t("tenant.settings.heading.security"),
          exact: true,
        }),
      ).toBeVisible();

      await page.reload();
      await waitForTenantView(page, "settings");
      await expectSection("security");

      await navigateFromSidebar(page, "team", testInfo);
      expect(urlParam(page, "tab")).toBeNull();
      await page.goBack();
      await waitForTenantView(page, "settings");
      await expectSection("security");

      // A deep link wins over the remembered section, and a section this role cannot open falls back to General.
      await page.goto("/app?view=settings&tab=identity");
      await waitForTenantView(page, "settings");
      await expectSection("identity");
      await page.goto("/app?view=settings&tab=mailboxes");
      await waitForTenantView(page, "settings");
      await expectSection("general");
      await expect(section("mailboxes")).toHaveCount(0);

      // Quick Jump lists the readable Settings sections in their own group and opens the exact tab.
      const trigger = page.getByRole("button", {
        name: t("tenant.quickJump.trigger"),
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
      const sectionOption = (key: string) =>
        sectionsGroup.getByRole("option").filter({
          has: page.locator("b", {
            hasText: t(`tenant.settings.sections.${key}`),
          }),
        });

      await navigateFromSidebar(page, "team", testInfo);
      // At 760 px and below the Quick Jump trigger is hidden by design (QuickJumpTrigger.module.css).
      if (testInfo.project.name === "mobile-390") {
        await expect(trigger).toBeHidden();
        return;
      }
      await trigger.click();
      await expect(dialog).toBeVisible();
      await expect(sectionsGroup.getByRole("option").locator("b")).toHaveText(
        ["general", "identity", "security", "groupHistory", "privacy"].map(
          (key) => t(`tenant.settings.sections.${key}`),
        ),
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
    }, testInfo) => {
      await page.clock.setFixedTime(new Date(now));
      await page.route("**/api/audit?*", (route) =>
        route.fulfill({ json: auditRows }),
      );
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

      // The category filter lists only loaded categories in a stable order and narrows the rows.
      await expect(category).toHaveValue("all");
      await expect(category.locator("option")).toHaveText([
        t("auditLog.allAreas"),
        t("auditLog.area.connection"),
        t("auditLog.area.group"),
        t("auditLog.area.delivery"),
        t("auditLog.area.workspace"),
      ]);
      await category.selectOption("group");
      await expect(entries).toHaveCount(2);
      await expect(entries.nth(0)).toContainText(label(0));
      await expect(entries.nth(1)).toContainText(label(2));
      await category.selectOption("connection");
      await expect(entries).toHaveCount(1);
      await expect(entries.first()).toContainText(label(4));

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

      await navigateFromSidebar(page, "team", testInfo);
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
