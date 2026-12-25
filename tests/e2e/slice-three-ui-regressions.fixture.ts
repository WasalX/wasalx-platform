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
  waitForTenantView,
} from "./tenant-view-ready";
import { expectRailPinHitArea } from "./ui-regression.fixture";

const returnsConnectionId = "12000000-0000-4000-8000-000000000002";
const operationsConnectionId = "12000000-0000-4000-8000-000000000001";
const attentionDeliveryId = "16000000-0000-4000-8000-000000000002";

const tabletOnly = { tag: ["@tablet", "@tablet-only"] };
const withTablet = { tag: ["@tablet"] };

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
    const primaryNav = page.getByRole("navigation", {
      name: t("tenant.navigation.primary"),
      exact: true,
    });
    const href = view === "overview" ? "/app" : `/app?view=${view}`;
    await primaryNav.locator(`a[href="${href}"]`).click();
  }

  // #1321 + #1345: Overview attention links navigate directly to target connection, delivery, and review queue.
  async function verifyOverviewAttention(page: Page) {
    await open(page, "overview");
    const attention = page.locator(
      'section[aria-labelledby="overview-attention-title"]',
    );
    await expect(attention.locator("#overview-attention-title")).toHaveText(
      t("tenant.overview.attention.title"),
    );

    const connectionRow = attention
      .locator(".health-row")
      .filter({ hasText: "Returns desk" });
    await connectionRow
      .getByRole("button", {
        name: t("tenant.overview.attention.viewConnection"),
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
      .locator(".health-row")
      .filter({ hasText: "#10381" });
    await deliveryRow
      .getByRole("button", {
        name: t("tenant.overview.attention.viewDelivery"),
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
    const openReviewsButton = attention
      .getByRole("button", {
        name: t("tenant.overview.attention.openReviews"),
        exact: true,
      })
      .first();
    await expect(openReviewsButton).toBeVisible();
    await openReviewsButton.click();
    await waitForTenantView(page, "deliveries");
    await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]workspace=review(?:&|$)/u);
    const workspaceSwitch = page.getByRole("group", {
      name: t("tenant.deliveries.workspaceLabel"),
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
            name: t("tenant.title.team"),
          }),
        ).toBeVisible();
      } else {
        await expect(openTeam).toHaveCount(0);
      }
    } finally {
      await page.unroute("**/api/inbox", denyInboxRoute);
    }
  }

  // #1323: 3-section sidebar navigation, role-scoped omission, and 72px tablet rail dividers/pinning.
  async function verifySidebarGroupsAndTabletRail(
    page: Page,
    testInfo: TestInfo,
  ) {
    await open(page, "overview");
    if (testInfo.project.name === "mobile-390") {
      const toggle = page.getByRole("button", {
        name: t("tenant.sidebar.openNavigation"),
        exact: true,
      });
      await toggle.click();
    }

    const primaryNav = page.getByRole("navigation", {
      name: t("tenant.navigation.primary"),
      exact: true,
    });
    const expectedSections: ReadonlyArray<
      "operate" | "channels" | "workspace"
    > =
      role === "agent"
        ? ["operate", "channels"]
        : ["operate", "channels", "workspace"];

    await expect(primaryNav.locator(".sidebar-group")).toHaveCount(
      expectedSections.length,
    );
    if (role === "agent") {
      await expect(
        primaryNav.locator("#primary-navigation-section-workspace"),
      ).toHaveCount(0);
      await expect(
        primaryNav.getByRole("group", {
          name: t("tenant.navigation.sections.workspace"),
          exact: true,
        }),
      ).toHaveCount(0);
    }
    if (role === "auditor") {
      await expect(primaryNav.locator('a[href="/app?view=inbox"]')).toHaveCount(
        0,
      );
      await expect(
        primaryNav.locator('a[href="/app?view=cases"]'),
      ).toBeVisible();
      await expect(
        primaryNav.locator('a[href="/app?view=audit"]'),
      ).toBeVisible();
    }

    for (const sectionId of expectedSections) {
      const label = t(`tenant.navigation.sections.${sectionId}`);
      const group = primaryNav.getByRole("group", {
        name: label,
        exact: true,
      });
      await expect(group).toBeVisible();
      await expect(group).toHaveAttribute(
        "aria-labelledby",
        `primary-navigation-section-${sectionId}`,
      );
      await expect(
        group.locator(`#primary-navigation-section-${sectionId}`),
      ).toHaveText(label);
    }

    if (testInfo.project.name === "tablet-820") {
      await expect(page.locator(".app-shell")).toHaveAttribute(
        "data-sidebar-pinned",
        "false",
      );
      const railWidth = await page
        .locator("aside.sidebar")
        .evaluate((element) =>
          Math.round(element.getBoundingClientRect().width),
        );
      expect(railWidth).toBe(72);
      await expectRailPinHitArea(
        page.getByRole("button", {
          name: t("tenant.sidebar.pin"),
          exact: true,
        }),
      );

      for (const sectionId of expectedSections) {
        await expect(
          primaryNav.locator(`#primary-navigation-section-${sectionId}`),
        ).toHaveCSS("display", "none");
        await expect(
          primaryNav.getByRole("group", {
            name: t(`tenant.navigation.sections.${sectionId}`),
            exact: true,
          }),
        ).toBeVisible();
      }

      for (let index = 1; index < expectedSections.length; index++) {
        const dividerGroup = primaryNav.locator(".sidebar-group").nth(index);
        await expect(dividerGroup).toHaveCSS("border-top-width", "1px");
        await expect(dividerGroup).toHaveCSS("border-top-style", "solid");
        await expect(dividerGroup).not.toHaveCSS(
          "border-top-color",
          "rgba(0, 0, 0, 0)",
        );
      }

      await page
        .getByRole("button", {
          name: t("tenant.sidebar.pin"),
          exact: true,
        })
        .click();
      await expect(page.locator(".app-shell")).toHaveAttribute(
        "data-sidebar-pinned",
        "true",
      );
      for (const sectionId of expectedSections) {
        const heading = primaryNav.locator(
          `#primary-navigation-section-${sectionId}`,
        );
        await expect(heading).toBeVisible();
        await expect(heading).toHaveCSS("display", "block");
      }

      await page
        .getByRole("button", {
          name: t("tenant.sidebar.unpin"),
          exact: true,
        })
        .click();
      await expect(page.locator(".app-shell")).toHaveAttribute(
        "data-sidebar-pinned",
        "false",
      );
    } else {
      for (const sectionId of expectedSections) {
        await expect(
          primaryNav.locator(`#primary-navigation-section-${sectionId}`),
        ).toBeVisible();
      }
    }
  }

  // #1320 + #1349: URL parameter persistence across reload, popstate, and view-switch cleanup.
  async function verifyUrlParameterPersistence(page: Page, testInfo: TestInfo) {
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
    await navigateFromSidebar(page, "deliveries", testInfo);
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
    await navigateFromSidebar(page, "groups", testInfo);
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
      page.getByRole("row", { name: /Riyadh · Last mile/u }),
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
      page.getByRole("row", { name: /Riyadh · Last mile/u }),
    ).toBeVisible();

    await navigateFromSidebar(page, "overview", testInfo);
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
    await navigateFromSidebar(page, "cases", testInfo);
    await waitForTenantView(page, "cases");
    await expect(page).toHaveURL(/[?&]view=cases(?:&|$)/u);
    await expect(page).not.toHaveURL(/[?&](?:q|filter)=/u);

    // CaseLifecycle loads on demand; its CSS module must style the server HTML (#1464).
    await gotoWithClientChunksHeld(
      page,
      "/app?view=cases&ticket=10382",
      async () => {
        const summary = page
          .locator("#main-content")
          .getByRole("region", { name: t("cases.summary.label"), exact: true });
        await expect(summary).toBeVisible();
        const style = await summary.evaluate((node) => {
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
    const caseFilter = page.getByRole("combobox", {
      name: t("cases.filter.label"),
      exact: true,
    });
    await expect(caseSearch).toHaveValue("10382");
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page.getByRole("row", { name: /10382/u })).toHaveAttribute(
      "aria-current",
      "true",
    );

    await caseFilter.selectOption("OPEN");
    await caseSearch.fill("1234567890");
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=open(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=1234567890(?:&|$)/u);

    await page.reload();
    await waitForTenantView(page, "cases");
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=open(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=1234567890(?:&|$)/u);
    await expect(caseFilter).toHaveValue("OPEN");
    await expect(caseSearch).toHaveValue("1234567890");

    await navigateFromSidebar(page, "overview", testInfo);
    await waitForTenantView(page, "overview");
    await expect(page).not.toHaveURL(/[?&](?:ticket|filter|q|tab)=/u);

    await page.goBack();
    await waitForTenantView(page, "cases");
    await expect(page).toHaveURL(/[?&]view=cases(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]ticket=10382(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]filter=open(?:&|$)/u);
    await expect(page).toHaveURL(/[?&]q=1234567890(?:&|$)/u);
    await expect(caseFilter).toHaveValue("OPEN");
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
      table.getByRole("row", { name: /Riyadh · Last mile/u }),
    ).toBeVisible();
    await expect(selectAllHeader).toHaveCount(1);
    await expect(selectAllCheckbox).toBeVisible();
  }

  // Owner shard 3 (#527) runs one cohesive tablet-only test so planned shard time stays inside the 2-minute margin.
  if (role === "tenant_owner") {
    test(
      "Slice 3 UI regressions stay intact on tablet",
      tabletOnly,
      async ({ page }, testInfo) => {
        await test.step("Overview attention links open target connection, delivery, and review queue", () =>
          verifyOverviewAttention(page));
        await test.step("Inbox denied-access recovery gates Team & access CTA and describes disabled New conversation", () =>
          verifyInboxDeniedRecovery(page));
        await test.step("Sidebar groups expose localized names and collapse cleanly on tablet", () =>
          verifySidebarGroupsAndTabletRail(page, testInfo));
        await test.step("View tabs, filters, and search queries persist across reload and popstate", () =>
          verifyUrlParameterPersistence(page, testInfo));
        await test.step("Group Inbox renders owner-aware empty copy and inline 403/503 alerts without overflow", () =>
          verifyGroupInboxEmptyAndErrors(page));
        await test.step("Managed Groups hides select-all controls when filtered empty and restores them", () =>
          verifyEmptyGroupsSelectAll(page));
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
        await verifySidebarGroupsAndTabletRail(page, testInfo);
      },
    );
  }

  if (role === "tenant_admin") {
    test("View tabs, filters, and search queries persist across reload and popstate and clear on view switch", async ({
      page,
    }, testInfo) => {
      await verifyUrlParameterPersistence(page, testInfo);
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
