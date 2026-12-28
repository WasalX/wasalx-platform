import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { verifyOwnerGroupInvite } from "./group-invite.fixture";
import { navigateToView } from "./shell";
import {
  expect,
  test,
  type Page,
  type Route,
  type TestInfo,
} from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import {
  gotoWithClientChunksHeld,
  tenantWorkspace,
  waitForTenantView,
} from "./tenant-view-ready";

const returnsConnectionId = "12000000-0000-4000-8000-000000000002";
const operationsConnectionId = "12000000-0000-4000-8000-000000000001";
const attentionDeliveryId = "16000000-0000-4000-8000-000000000002";

const tabletOnly = { tag: ["@tablet", "@tablet-only"] };
const withTablet = { tag: ["@tablet"] };

/** Ids that more than one element of the live page carries; React's hidden server copy is not live. */
function repeatedIds(page: Page) {
  return page.evaluate(() => {
    const ids = [
      ...document.querySelectorAll('[id]:not([hidden][id^="S:"] *)'),
    ].map(({ id }) => id);
    return ids.filter((id, index) => ids.indexOf(id) !== index);
  });
}

/** Keeps the server's copy of the shell under `body`, as React does until it reveals a streamed page. */
function keepHiddenServerCopy(page: Page) {
  return page.locator('[data-application-ready="true"]').evaluate((shell) => {
    const streamed = document.createElement("div");
    streamed.hidden = true;
    streamed.id = "S:1482";
    const copy = shell.cloneNode(true) as HTMLElement;
    copy.dataset.applicationReady = "false";
    streamed.appendChild(copy);
    document.body.appendChild(streamed);
  });
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function registerSliceThreeUiRegressions(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));

  // #1321 + #1345: Overview attention links navigate directly to target connection, delivery, and review queue.
  // Phones shorten the label to "Open"; the row's title describes it.
  const needLabel = (page: Page, key: Parameters<typeof t>[0]) =>
    t(page.viewportSize()!.width <= 760 ? "home.need.open" : key);

  async function verifyOverviewAttention(page: Page) {
    await open(page, "overview");
    // #1482: one live element per id, and a leftover hidden copy never becomes a second match.
    expect(await repeatedIds(page)).toEqual([]);
    await keepHiddenServerCopy(page);
    await waitForTenantView(page, "overview");
    const attention = tenantWorkspace(page).getByRole("region", {
      name: t("home.needs"),
      exact: true,
    });
    await expect(attention.locator("h2")).toHaveText(t("home.needs"));
    const showAll = async () => {
      const toggle = attention.locator("button[aria-expanded]");
      await expect(attention.getByRole("listitem")).toHaveCount(3);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    };

    const connectionRow = attention
      .getByRole("listitem")
      .filter({ hasText: "Returns desk" });
    await connectionRow
      .getByRole("button", {
        name: t(
          role === "tenant_owner" || role === "tenant_admin"
            ? "home.need.reconnect"
            : "home.need.openNumber",
        ),
        exact: true,
      })
      .click();
    await waitForTenantView(page, "connections");
    await expect(page).toHaveURL(/[?&]view=connections(?:&|$)/u);
    await expect(page).toHaveURL(
      new RegExp(`[?&]connection=${returnsConnectionId}(?:&|$)`, "u"),
    );
    const connectionDialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    await expect(connectionDialog).toBeVisible();
    await expect(
      connectionDialog.getByRole("heading", {
        level: 2,
        name: "Returns desk",
      }),
    ).toBeVisible();

    await open(page, "overview");
    const deliveryRow = attention
      .getByRole("listitem")
      .filter({ hasText: "#10381" });
    await deliveryRow
      .getByRole("button", {
        name: needLabel(page, "home.need.openMessage"),
        exact: true,
      })
      .click();
    await waitForTenantView(page, "deliveries");
    await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
    await expect(page).toHaveURL(
      new RegExp(
        `(?:[?&]delivery=${attentionDeliveryId}|[?&]workspace=review)(?:&|$)`,
        "u",
      ),
    );

    await open(page, "overview");
    await showAll();
    const openReviewsButton = attention
      .getByRole("listitem")
      .filter({ hasText: t("home.need.openReview") })
      .getByRole("button", {
        name: needLabel(page, "home.need.openReview"),
        exact: true,
      })
      .first();
    await expect(openReviewsButton).toBeVisible();
    await openReviewsButton.click();
    await waitForTenantView(page, "deliveries");
    await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]workspace=review(?:&|$)/u);
    const workspaceSwitch = page.getByRole("group", {
      name: t("tenant.deliveries.filterLabel"),
      exact: true,
    });
    await expect(
      workspaceSwitch.getByRole("button", {
        name: new RegExp(
          escapeRegExp(t("tenant.deliveries.operatorReview")),
          "u",
        ),
      }),
    ).toHaveAttribute("aria-pressed", "true");
  }

  // #1321 + #1348: Inbox denied-access recovery gates Open Team & access and annotates the disabled New conversation button.
  async function verifyInboxDeniedRecovery(page: Page) {
    const canOpenTeamAccess =
      role === "tenant_owner" || role === "tenant_admin";
    const denyInboxRoute = async (route: Route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postDataJSON() as {
        operation?: string;
      } | null;
      if (
        !["CONVERSATION_LIST", "LIST", "CHECK"].includes(body?.operation ?? "")
      ) {
        return route.fallback();
      }
      expectFailure(page, "/api/inbox", 403);
      await route.fulfill({
        status: 403,
        json: {
          error: "Conversation access is not ready for this account",
        },
      });
    };
    await page.route("**/api/inbox", denyInboxRoute);

    try {
      await open(page, "inbox");
      const list = page
        .locator("#main-content")
        .getByRole("complementary", { name: t("inboxList.list"), exact: true });
      const alert = list.getByRole("alert");
      await expect(alert).toBeVisible();

      const newConversation = list.getByRole("button", {
        name: t("inboxList.new"),
        exact: true,
      });
      await expect(newConversation).toBeDisabled();
      await expect(newConversation).toHaveAttribute(
        "aria-describedby",
        "inbox-list-problem",
      );
      const accessNote = list.locator("#inbox-list-problem");
      await expect(accessNote).toBeVisible();
      await expect(accessNote).toHaveText(
        t(
          role === "tenant_owner"
            ? "inboxList.deniedOwner"
            : "inboxList.denied",
        ),
      );

      const openTeam = alert.getByRole("button", {
        name: t("inboxList.openAccess"),
        exact: true,
      });
      if (canOpenTeamAccess) {
        await expect(openTeam).toBeVisible();
        await page.unroute("**/api/inbox", denyInboxRoute);
        await openTeam.click();
        await waitForTenantView(page, "team");
        await expect(page).toHaveURL(/[?&]view=team(?:&|$)/u);
        await expect(
          page.getByRole("heading", {
            level: 1,
            name: t("shell.settings.people"),
          }),
        ).toBeVisible();
      } else {
        await expect(openTeam).toHaveCount(0);
      }
    } finally {
      await page.unroute("**/api/inbox", denyInboxRoute);
    }
  }

  // #1323: role-scoped places and settings groups, in the rail on wide screens and the bottom bar on narrow ones.
  async function verifyPlacesAndSettingsGroups(page: Page, testInfo: TestInfo) {
    await open(page, "overview");
    const primaryNav = page.getByRole("navigation", {
      name: t("tenant.navigation.primary"),
      exact: true,
    });
    const place = (view: string) =>
      primaryNav.locator(`a[href="/app?view=${view}"]`);
    const settings = role !== "agent";
    await expect(primaryNav.getByRole("link")).toHaveCount(
      role === "agent" ? 2 : role === "auditor" ? 4 : 5,
    );
    await expect(place("inbox")).toHaveCount(role === "auditor" ? 0 : 1);
    await expect(place("settings")).toHaveCount(settings ? 1 : 0);
    for (const link of await primaryNav.getByRole("link").all())
      await expect(link).toBeVisible();

    const bar = (await readyBoundingBox(primaryNav))!;
    const height = await page.evaluate(() => innerHeight);
    if (testInfo.project.name === "desktop") {
      const rail = (await readyBoundingBox(primaryNav.locator("..")))!;
      expect(Math.round(rail.width)).toBe(84);
      expect(Math.round(rail.height)).toBe(height);
    } else {
      expect(Math.round(bar.y + bar.height)).toBe(height);
      expect(Math.round(bar.width)).toBe(await page.evaluate(() => innerWidth));
    }

    if (!settings) {
      for (const view of ["cases", "audit", "team"])
        await expect(
          page.locator(`.app-shell a[href^="/app?view=${view}"]`),
        ).toHaveCount(0);
      return;
    }
    await expect(
      page
        .getByRole("navigation", { name: t("shell.sections"), exact: true })
        .locator('a[href="/app?view=cases"]'),
    ).toBeVisible();
    await place("settings").click();
    const sections = page.getByRole("navigation", {
      name: t("shell.place.settings"),
      exact: true,
    });
    // An auditor may open no conversation setup, so that group is not listed at all.
    const groups = (["workspace", "conversations", "security"] as const).filter(
      (id) => role !== "auditor" || id !== "conversations",
    );
    await expect(sections.getByRole("group")).toHaveCount(groups.length);
    for (const id of groups) {
      const label = t(`shell.settingsGroup.${id}`);
      const group = sections.getByRole("group", { name: label, exact: true });
      await expect(group).toBeVisible();
      await expect(group).toHaveAttribute(
        "aria-labelledby",
        `settings-group-${id}`,
      );
      await expect(group.locator(`#settings-group-${id}`)).toHaveText(label);
    }
    await expect(sections.locator('a[href="/app?view=audit"]')).toBeVisible();
    await expect(sections.locator('a[href="/app?view=support"]')).toHaveCount(
      role === "supervisor" ? 0 : 1,
    );
    await expect(
      sections.locator('a[href="/app?view=team&tab=teams"]'),
    ).toHaveCount(["tenant_owner", "tenant_admin"].includes(role) ? 1 : 0);
  }

  // #1320 + #1349: URL parameter persistence across reload, popstate, and view-switch cleanup.
  async function verifyUrlParameterPersistence(page: Page) {
    // 1. BotAutomation (tab)
    await open(page, "automation");
    const assignmentsTab = page.getByRole("tab", {
      name: t("bot.tabs.assignments"),
      exact: true,
    });
    await assignmentsTab.click();
    await expect(page).toHaveURL(/[?&]view=automation(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]tab=assignments(?:&|$)/u);
    await expect(assignmentsTab).toHaveAttribute("aria-selected", "true");

    await page.reload();
    await waitForTenantView(page, "automation");
    await expect(page).toHaveURL(/[?&]tab=assignments(?:&|$)/u);
    await expect(
      page.getByRole("tab", {
        name: t("bot.tabs.assignments"),
        exact: true,
      }),
    ).toHaveAttribute("aria-selected", "true");

    // 2. Deliveries (filter) + view-switch cleanup from BotAutomation + live popstate
    await navigateToView(page, "deliveries");
    await waitForTenantView(page, "deliveries");
    await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
    await expect(page).not.toHaveURL(/[?&]tab=/u);

    const deliveryFilters = page.getByRole("group", {
      name: t("tenant.deliveries.filterLabel"),
      exact: true,
    });
    const failedFilter = deliveryFilters.getByRole("button", {
      name: new RegExp(
        `^${escapeRegExp(t("tenant.deliveries.filters.needsAttention"))}`,
        "u",
      ),
    });
    await failedFilter.click();
    await expect(page).toHaveURL(/[?&]filter=failed(?:&|$)/u);
    await expect(failedFilter).toHaveAttribute("aria-pressed", "true");

    await page.goBack();
    await waitForTenantView(page, "automation");
    await expect(page).toHaveURL(/[?&]view=automation(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]tab=assignments(?:&|$)/u);
    await expect(page).not.toHaveURL(/[?&]filter=/u);
    await expect(
      page.getByRole("tab", {
        name: t("bot.tabs.assignments"),
        exact: true,
      }),
    ).toHaveAttribute("aria-selected", "true");

    await page.goForward();
    await waitForTenantView(page, "deliveries");
    await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=failed(?:&|$)/u);
    await expect(failedFilter).toHaveAttribute("aria-pressed", "true");

    await page.reload();
    await waitForTenantView(page, "deliveries");
    await expect(page).toHaveURL(/[?&]filter=failed(?:&|$)/u);
    await expect(failedFilter).toHaveAttribute("aria-pressed", "true");

    // 3. Groups (q + filter) + view-switch cleanup from Deliveries + reload + popstate
    await navigateToView(page, "groups");
    await waitForTenantView(page, "groups");
    await expect(page).toHaveURL(/[?&]view=groups(?:&|$)/u);
    await expect(page).not.toHaveURL(/[?&]filter=/u);

    const groupSearch = page.getByLabel(t("tenant.group.search"), {
      exact: true,
    });
    const groupConnection = page.getByRole("combobox", {
      name: t("tenant.group.filterByConnection"),
      exact: true,
    });
    await groupSearch.fill("Riyadh");
    await groupConnection.selectOption(operationsConnectionId);
    await expect(page).toHaveURL(/[?&]q=Riyadh(?:&|$)/u);
    await expect(page).toHaveURL(
      new RegExp(`[?&]filter=${operationsConnectionId}(?:&|$)`, "u"),
    );
    await expect(
      page.getByRole("row", { name: /Riyadh · Field team/u }),
    ).toBeVisible();
    await expect(
      page.getByRole("row", { name: /Jeddah · Escalations/u }),
    ).toHaveCount(0);

    await page.reload();
    await waitForTenantView(page, "groups");
    await expect(page).toHaveURL(/[?&]q=Riyadh(?:&|$)/u);
    await expect(page).toHaveURL(
      new RegExp(`[?&]filter=${operationsConnectionId}(?:&|$)`, "u"),
    );
    await expect(groupSearch).toHaveValue("Riyadh");
    await expect(groupConnection).toHaveValue(operationsConnectionId);
    await expect(
      page.getByRole("row", { name: /Riyadh · Field team/u }),
    ).toBeVisible();

    await navigateToView(page, "overview");
    await waitForTenantView(page, "overview");
    await expect(page).not.toHaveURL(/[?&](?:q|filter|tab)=/u);

    await page.goBack();
    await waitForTenantView(page, "groups");
    await expect(page).toHaveURL(/[?&]view=groups(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=Riyadh(?:&|$)/u);
    await expect(page).toHaveURL(
      new RegExp(`[?&]filter=${operationsConnectionId}(?:&|$)`, "u"),
    );
    await expect(groupSearch).toHaveValue("Riyadh");
    await expect(groupConnection).toHaveValue(operationsConnectionId);

    // 4. CaseLifecycle (q + filter, preserving ?ticket= deep-link)
    await navigateToView(page, "cases");
    await waitForTenantView(page, "cases");
    await expect(page).toHaveURL(/[?&]view=cases(?:&|$)/u);
    await expect(page).not.toHaveURL(/[?&](?:q|filter)=/u);

    // CaseLifecycle loads on demand; its CSS module must style the server HTML (#1464).
    await gotoWithClientChunksHeld(
      page,
      "/app?view=cases&ticket=10382",
      async () => {
        const search = page
          .locator("#main-content")
          .locator("label").filter({ has: page.getByLabel(t("cases.search.label"), { exact: true }) });
        await expect(search).toBeVisible();
        const style = await search.evaluate((node) => {
          const css = getComputedStyle(node);
          return {
            border: `${css.borderTopStyle} ${css.borderTopWidth}`,
            radius: css.borderTopLeftRadius,
          };
        });
        expect(style.border).toBe("solid 1px");
        expect(style.radius).not.toBe("0px");
      },
    );
    await waitForTenantView(page, "cases");
    const caseSearch = page.getByLabel(t("cases.search.label"), {
      exact: true,
    });
    const caseFilter = page
      .getByRole("group", { name: t("cases.filter.label"), exact: true })
      .getByRole("button", { name: t("cases.filter.open"), exact: true });
    await expect(caseSearch).toHaveValue("10382");
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page.getByRole("row", { name: /10382/u })).toHaveAttribute(
      "aria-current",
      "true",
    );

    await caseFilter.click();
    await caseSearch.fill("1234567890");
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=open(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=1234567890(?:&|$)/u);

    await page.reload();
    await waitForTenantView(page, "cases");
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=open(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=1234567890(?:&|$)/u);
    await expect(caseFilter).toHaveAttribute("aria-pressed", "true");
    await expect(caseSearch).toHaveValue("1234567890");

    await navigateToView(page, "overview");
    await waitForTenantView(page, "overview");
    await expect(page).not.toHaveURL(/[?&](?:ticket|filter|q|tab)=/u);

    await page.goBack();
    await waitForTenantView(page, "cases");
    await expect(page).toHaveURL(/[?&]view=cases(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=open(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=1234567890(?:&|$)/u);
    await expect(caseFilter).toHaveAttribute("aria-pressed", "true");
    await expect(caseSearch).toHaveValue("1234567890");
  }

  // #1318: the Inbox opens on "choose a conversation", and a group that fails to open says why in one inline alert.
  async function verifyGroupInboxEmptyAndErrors(page: Page) {
    const isOwner = role === "tenant_owner";
    const groupId = "41000000-0000-4000-8000-000000000031";
    let mode: "empty" | "403" | "503" = "empty";
    const groupInboxRoute = async (route: Route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postDataJSON() as {
        operation?: string;
      } | null;
      if (body?.operation === "CONVERSATION_LIST")
        return route.fulfill({
          json: {
            items: [],
            next_cursor: null,
            counts: { all: 0, waiting: 0, mine: 0 },
          },
        });
      if (!body?.operation?.startsWith("GROUP_")) return route.fallback();
      if (mode === "empty")
        return route.fulfill({
          json:
            body.operation === "GROUP_CHECK"
              ? { allowed: true }
              : { items: [], next_cursor: null },
        });
      const status = mode === "403" ? 403 : 503;
      expectFailure(page, "/api/inbox", status);
      return route.fulfill({
        status,
        json: {
          error:
            status === 403
              ? "Group access is unavailable"
              : "Group conversations are temporarily unavailable",
        },
      });
    };
    await page.route("**/api/inbox", groupInboxRoute);

    try {
      await page.goto("/app?view=inbox&workspace=groups");
      await waitForTenantView(page, "inbox");
      const main = page.locator("#main-content");
      const list = main.getByRole("complementary", {
        name: t("inboxList.list"),
        exact: true,
      });
      await expect(
        list.getByText(t("inboxList.empty"), { exact: true }),
      ).toBeVisible();
      await expect(main.getByRole("alert")).toHaveCount(0);
      await expect(page.locator("#wx-group-message")).toHaveCount(0);

      const group = page.locator("section.wx-group");
      const alert = group.getByRole("alert");
      const fits = async () =>
        expect(
          await group.evaluate(
            (element) => element.scrollWidth - element.clientWidth,
          ),
        ).toBeLessThanOrEqual(1);

      mode = "403";
      await page.goto(`/app?view=inbox&workspace=groups&group=${groupId}`);
      await waitForTenantView(page, "inbox");
      await expect(alert).toHaveCount(1);
      await expect(alert).toBeVisible();
      await expect(alert).toContainText(
        t(isOwner ? "groups.deniedOwner" : "groups.denied"),
      );
      await expect(alert).not.toContainText(
        t(isOwner ? "groups.denied" : "groups.deniedOwner"),
      );
      await expect(page.locator("#wx-group-message")).toHaveCount(0);
      await fits();

      mode = "503";
      await alert
        .getByRole("button", { name: t("groups.reload"), exact: true })
        .click();
      await expect(alert).toContainText(t("groups.serviceUnavailable"));
      await expect(alert).toHaveCount(1);
      await expect(page.locator("#wx-group-message")).toHaveCount(0);
      await fits();
    } finally {
      await page.unroute("**/api/inbox", groupInboxRoute);
    }
  }

  // #1318: Empty Groups hides select-all header and checkbox and restores them when cleared.
  async function verifyEmptyGroupsSelectAll(page: Page) {
    await open(page, "groups");
    const table = page.locator("table.group-table");
    const selectAllHeader = table.locator("thead th.select-column");
    const selectAllCheckbox = table.getByRole("checkbox", {
      name: t("tenant.group.selection.selectVisible"),
      exact: true,
    });

    await expect(selectAllHeader).toHaveCount(1);
    await expect(selectAllCheckbox).toBeVisible();

    const groupSearch = page.getByLabel(t("tenant.group.search"), {
      exact: true,
    });
    await groupSearch.fill("no-matching-group-1318");
    await expect(
      table.getByText(t("tenant.group.empty.noMatchTitle"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(selectAllHeader).toHaveCount(0);
    await expect(selectAllCheckbox).toHaveCount(0);

    await groupSearch.fill("");
    await expect(
      table.getByRole("row", { name: /Riyadh · Field team/u }),
    ).toBeVisible();
    await expect(selectAllHeader).toHaveCount(1);
    await expect(selectAllCheckbox).toBeVisible();
  }

  // Owner shard 3 (#527) runs one cohesive tablet-only test so planned shard time stays inside the 2-minute margin.
  if (role === "tenant_owner") {
    test(
      "Slice 3 UI regressions stay intact on tablet",
      tabletOnly,
      async ({ page, browser }, testInfo) => {
        await test.step("Overview attention links open target connection, delivery, and review queue", () =>
          verifyOverviewAttention(page));
        await test.step("Inbox denied-access recovery gates Team & access CTA and describes disabled New conversation", () =>
          verifyInboxDeniedRecovery(page));
        await test.step("Sidebar groups expose localized names and collapse cleanly on tablet", () =>
          verifyPlacesAndSettingsGroups(page, testInfo));
        await test.step("View tabs, filters, and search queries persist across reload and popstate", () =>
          verifyUrlParameterPersistence(page));
        await test.step("Group Inbox renders owner-aware empty copy and inline 403/503 alerts without overflow", () =>
          verifyGroupInboxEmptyAndErrors(page));
        await test.step("Managed Groups hides select-all controls when filtered empty and restores them", () =>
          verifyEmptyGroupsSelectAll(page));
        await test.step("Managed-group invite lifecycle verifies denial, concealed obtain, copy, reset reconciliation, 410 invalidation, and session clearing", () =>
          verifyOwnerGroupInvite(browser, locale, open));
      },
    );
    return;
  }

  if (role === "tenant_admin") {
    test("Overview attention links open target connection, delivery, and review queue", async ({
      page,
    }) => {
      await verifyOverviewAttention(page);
    });
  }

  if (role === "tenant_admin" || role === "supervisor" || role === "agent") {
    test("Inbox denied-access recovery gates Team & access CTA and describes disabled New conversation", async ({
      page,
    }) => {
      await verifyInboxDeniedRecovery(page);
    });
  }

  if (role === "agent" || role === "auditor") {
    test(
      "Sidebar groups expose localized names, omit empty role sections, and collapse cleanly on tablet",
      withTablet,
      async ({ page }, testInfo) => {
        await verifyPlacesAndSettingsGroups(page, testInfo);
      },
    );
  }

  if (role === "tenant_admin") {
    test("View tabs, filters, and search queries persist across reload and popstate and clear on view switch", async ({
      page,
    }) => {
      await verifyUrlParameterPersistence(page);
    });

    test("Group Inbox renders owner-aware empty copy and inline 403/503 alerts without overflow", async ({
      page,
    }) => {
      await verifyGroupInboxEmptyAndErrors(page);
    });

    test("Managed Groups hides select-all controls when filtered empty and restores them when cleared", async ({
      page,
    }) => {
      await verifyEmptyGroupsSelectAll(page);
    });
  }
}
