import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { TENANT_VIEW_TITLES } from "../../lib/tenant-view-titles";
import {
  readStableLayout,
  readyBoundingBox,
} from "../helpers/browser-readiness.mjs";
import type { InboxTicket } from "../../lib/inbox-contract";
import { conversationPage, emptyConversationExtras } from "./conversation-page";
import { waitForTenantView } from "./tenant-view-ready";

type QuickJumpRole = "tenant_admin" | "supervisor" | "agent" | "auditor";

// Independent oracle from the role permission table, in the order of the places.
const expectedViews: Record<QuickJumpRole, readonly string[]> = {
  tenant_admin: [
    "overview",
    "inbox",
    "deliveries",
    "cases",
    "reports",
    "connections",
    "groups",
    "library",
    "automation",
    "rules",
    "routing",
    "plugins",
    "team",
    "billing",
    "support",
    "audit",
    "releases",
    "settings",
  ],
  supervisor: [
    "overview",
    "inbox",
    "deliveries",
    "cases",
    "reports",
    "connections",
    "groups",
    "library",
    "automation",
    "rules",
    "routing",
    "plugins",
    "team",
    "audit",
    "releases",
    "settings",
  ],
  agent: [
    "overview",
    "inbox",
    "deliveries",
    "connections",
    "groups",
    "library",
    "automation",
    "rules",
    "routing",
    "plugins",
    "releases",
  ],
  auditor: [
    "overview",
    "deliveries",
    "cases",
    "connections",
    "groups",
    "library",
    "automation",
    "rules",
    "routing",
    "plugins",
    "team",
    "billing",
    "support",
    "audit",
    "releases",
    "settings",
  ],
};
const expectedSections: Record<QuickJumpRole, readonly string[]> = {
  tenant_admin: [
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
  ],
  supervisor: [
    "general",
    "identity",
    "security",
    "groupHistory",
    "hours",
    "targets",
    "replies",
    "tags",
    "rating",
    "roles",
  ],
  agent: [],
  auditor: [
    "general",
    "identity",
    "security",
    "groupHistory",
    "privacy",
    "developer",
    "roles",
  ],
};
const seesReviewQueue: Record<QuickJumpRole, boolean> = {
  tenant_admin: true,
  supervisor: true,
  agent: false,
  auditor: true,
};

function isQuickJumpRole(role: string): role is QuickJumpRole {
  return Object.hasOwn(expectedViews, role);
}

export function registerQuickJumpJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  // Owner shards are at their time budget (#527); owner Quick Jump coverage stays in the main spec.
  if (!isQuickJumpRole(role)) return;
  const t = createTranslator(getMessages(locale));
  const direction = locale === "ar" ? "rtl" : "ltr";
  const labelKeys: Record<string, MessageKey> = {
    overview: "shell.place.home",
    inbox: "shell.place.inbox",
    library: "shell.place.automation",
    team: "shell.settings.people",
    billing: "shell.settings.billing",
    support: "shell.settings.support",
    audit: "shell.settings.audit",
    releases: "shell.settings.releases",
    settings: "shell.place.settings",
  };
  const navigationLabel = (view: string): string =>
    t(labelKeys[view] ?? (`shell.view.${view}` as MessageKey));
  const sectionLabel = (tab: string): string =>
    t(
      (tab === "identity" || tab === "groupHistory"
        ? `tenant.settings.sections.${tab}`
        : `shell.settings.${tab === "security" ? "signIn" : tab}`) as MessageKey,
    );
  const pageTitle = (view: string) =>
    view === "settings"
      ? t("shell.settings.general")
      : t(TENANT_VIEW_TITLES[view]![0]);
  const trigger = (page: Page) =>
    page.getByRole("button", { name: t("shell.search"), exact: true });
  const dialog = (page: Page) =>
    page.getByRole("dialog", {
      name: t("tenant.quickJump.title"),
      exact: true,
    });
  const input = (page: Page) =>
    dialog(page).getByRole("combobox", {
      name: t("tenant.quickJump.searchLabel"),
      exact: true,
    });
  const group = (page: Page, key: "views" | "sections" | "triage") =>
    dialog(page).getByRole("group", {
      name: t(`tenant.quickJump.group.${key}` as MessageKey),
      exact: true,
    });
  const expectActive = async (page: Page, option: Locator) => {
    await expect(option).toHaveAttribute("aria-selected", "true");
    await expect(input(page)).toHaveAttribute(
      "aria-activedescendant",
      (await option.getAttribute("id"))!,
    );
    await expect(
      dialog(page).locator('[role="option"][aria-selected="true"]'),
    ).toHaveCount(1);
  };
  const openFromTrigger = async (page: Page) => {
    await expect(trigger(page)).toBeEnabled();
    await trigger(page).click();
    await expect(dialog(page)).toBeVisible();
    await expect(input(page)).toBeFocused();
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");
  };

  test(
    `${locale} quick jump lists only the destinations the ${role} role may open`,
    { tag: "@desktop-only" },
    async ({ page }) => {
      await open(page, "overview");
      await openFromTrigger(page);
      const views = expectedViews[role];
      await expect(
        group(page, "views").getByRole("option").locator("b"),
      ).toHaveText(views.map(navigationLabel));
      await expect(
        group(page, "views").getByRole("option").first(),
      ).toContainText(t("tenant.quickJump.current"));
      const sections = expectedSections[role];
      if (sections.length) {
        await expect(
          group(page, "sections").getByRole("option").locator("b"),
        ).toHaveText(sections.map(sectionLabel));
      } else {
        await expect(group(page, "sections")).toHaveCount(0);
      }
      const reviewQueue = dialog(page)
        .getByRole("option")
        .filter({
          has: page.locator("b", {
            hasText: exactText(t("tenant.quickJump.triage.reviewQueue")),
          }),
        });
      await expect(reviewQueue).toHaveCount(seesReviewQueue[role] ? 1 : 0);

      // A destination the role may not open is not offered, even by its exact name.
      const denied =
        role === "agent"
          ? "audit"
          : role === "auditor"
            ? "inbox"
            : role === "supervisor"
              ? "support"
              : null;
      if (denied) {
        await input(page).fill(navigationLabel(denied));
        await expect(
          dialog(page)
            .getByRole("option")
            .locator("b", { hasText: exactText(navigationLabel(denied)) }),
        ).toHaveCount(0);
        await input(page).fill("");
      }

      // The last permitted view opens the real page.
      const target = views.at(-1)!;
      await group(page, "views").getByRole("option").last().click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(page).toHaveURL(
        new RegExp(`[?&]view=${target}(?:&|$)`, "u"),
      );
      await waitForTenantView(page, target);
      await expect(
        page.getByRole("heading", { level: 1, name: pageTitle(target) }),
      ).toBeVisible();
    },
  );

  if (role !== "tenant_admin") return;

  test(
    `${locale} quick jump shows an empty filter state and moves with Home and End`,
    { tag: "@desktop-only" },
    async ({ page }) => {
      await open(page, "connections");
      await page.keyboard.press("Control+K");
      await expect(dialog(page)).toBeVisible();
      await expect(input(page)).toBeFocused();
      const options = dialog(page).getByRole("option");
      const status = dialog(page).getByRole("status");

      await input(page).fill("zzqx no destination 0");
      await expect(options).toHaveCount(0);
      await expect(dialog(page).getByRole("listbox")).toHaveCount(0);
      await expect(
        dialog(page).getByText(t("tenant.quickJump.emptyBody"), {
          exact: true,
        }),
      ).toBeVisible();
      await expect(dialog(page).locator("strong")).toHaveText([
        t("tenant.quickJump.emptyTitle"),
      ]);
      await expect(status).toHaveText(t("tenant.quickJump.emptyTitle"));
      await expect(input(page)).toHaveAttribute("aria-expanded", "false");
      expect(
        await input(page).evaluate((element) => [
          element.getAttribute("aria-activedescendant"),
          element.getAttribute("aria-controls"),
        ]),
      ).toEqual([null, null]);
      for (const key of ["End", "Home", "ArrowDown", "Enter"])
        await page.keyboard.press(key);
      await expect(dialog(page)).toBeVisible();
      await expect(input(page)).toHaveValue("zzqx no destination 0");
      await expect(page).toHaveURL(/[?&]view=connections(?:&|$)/u);

      await input(page).fill("");
      await expect(input(page)).toHaveAttribute("aria-expanded", "true");
      const count = await options.count();
      expect(count).toBeGreaterThan(expectedViews.tenant_admin.length);
      await expect(status).toHaveText(
        t("tenant.quickJump.resultsCount", {
          count: formatNumber(count, locale),
        }),
      );
      await expectActive(page, options.first());
      await page.keyboard.press("End");
      await expectActive(page, options.last());
      await expect(options.last()).toBeInViewport();
      await page.keyboard.press("Home");
      await expectActive(page, options.first());
      await expect(options.first()).toBeInViewport();
      await page.keyboard.press("ArrowUp");
      await expectActive(page, options.last());
      await page.keyboard.press("ArrowDown");
      await expectActive(page, options.first());
      await page.keyboard.press("End");
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      await expect(dialog(page)).toHaveCount(0);
      await waitForTenantView(page, "overview");
      await expect(
        page.getByRole("heading", { level: 1, name: pageTitle("overview") }),
      ).toBeVisible();
      await expect(page).not.toHaveURL(/[?&]view=connections(?:&|$)/u);
    },
  );

  test(
    `${locale} quick jump follows the document direction and keeps vertical arrow order`,
    { tag: "@desktop-only" },
    async ({ page }) => {
      await open(page, "connections");
      await expect(page.locator("html")).toHaveAttribute("dir", direction);
      await openFromTrigger(page);
      await expect(dialog(page).getByRole("listbox")).toHaveCSS(
        "direction",
        direction,
      );
      await expect(input(page)).toHaveAttribute("dir", "auto");
      const options = dialog(page).getByRole("option");
      await expectActive(page, options.first());
      const layout = await readStableLayout(page, () =>
        options.first().evaluate((option) => {
          const [mark, text] = [...option.children].map((child) =>
            child.getBoundingClientRect(),
          );
          return {
            markLeft: mark!.left,
            markRight: mark!.right,
            textLeft: text!.left,
            textRight: text!.right,
          };
        }),
      );
      // The icon sits at the inline start: left of the label in English, right of it in Arabic.
      if (direction === "rtl")
        expect(layout.markLeft).toBeGreaterThanOrEqual(layout.textRight - 1);
      else expect(layout.markRight).toBeLessThanOrEqual(layout.textLeft + 1);

      // Left and right move the caret, never the active destination.
      for (const key of ["ArrowLeft", "ArrowRight"]) {
        await page.keyboard.press(key);
        await expectActive(page, options.first());
      }
      const tops: number[] = [];
      for (let index = 0; index < 3; index++) {
        tops.push((await readyBoundingBox(options.nth(index)))!.y);
        await page.keyboard.press("ArrowDown");
        await expectActive(page, options.nth(index + 1));
      }
      expect(tops).toEqual([...tops].sort((left, right) => left - right));
      expect(new Set(tops).size).toBe(tops.length);

      // Arabic filtering ignores hamza forms; English filtering is unchanged by the same rule.
      const settings = navigationLabel("settings");
      await input(page).fill(settings.replace(/[أإآ]/gu, "ا"));
      await expect(
        group(page, "views").getByRole("option").locator("b"),
      ).toHaveText([settings]);
      await expect(group(page, "sections").getByRole("option")).toHaveCount(
        expectedSections.tenant_admin.length,
      );
      const filtered = await dialog(page).getByRole("option").count();
      await expect(dialog(page).getByRole("status")).toHaveText(
        t("tenant.quickJump.resultsCount", {
          count: formatNumber(filtered, locale),
        }),
      );
      await page.keyboard.press("Enter");
      await expect(dialog(page)).toHaveCount(0);
      await waitForTenantView(page, "settings");
      await expect(
        page.getByRole("heading", { level: 1, name: pageTitle("settings") }),
      ).toBeVisible();
    },
  );

  test(`${locale} quick jump finds a conversation and opens it`, async ({
    page,
  }) => {
    const ticket: InboxTicket = {
      id: "42",
      number: "1042",
      title: "Synthetic request",
      updated_at: "2026-11-25T09:01:00.000Z",
      state: "open",
      closed: false,
      team: "Synthetic support",
      team_id: "2",
      owner: null,
      owner_id: "1",
      customer: "Synthetic customer",
      channel: "whatsapp",
    };
    const searches: unknown[] = [];
    await page.route("**/api/inbox", (route) => {
      const { operation, input: sent } = route.request().postDataJSON() as {
        operation: string;
        input: { query?: string };
      };
      const extras = emptyConversationExtras(operation);
      if (extras) return route.fulfill({ json: extras });
      if (operation !== "CONVERSATION_LIST") return route.fallback();
      if (sent.query) searches.push(sent);
      return route.fulfill({ json: conversationPage([ticket]) });
    });
    await open(page, "overview");
    await openFromTrigger(page);
    await input(page).fill("Synthetic cust");
    const found = dialog(page)
      .getByRole("group", {
        name: t("tenant.quickJump.group.conversations"),
        exact: true,
      })
      .getByRole("option", { name: /Synthetic customer/u });
    await expect(found).toBeVisible();
    expect(searches).toEqual([
      { view: "all", query: "Synthetic cust", limit: 5 },
    ]);
    await found.click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/[?&]ticket=1042(?:&|$)/u);
  });

  test(
    `${locale} quick jump trigger is a named 44 px button at every width`,
    { tag: "@tablet" },
    async ({ page }) => {
      await open(page, "overview");
      const viewport = page.viewportSize()!;
      for (const width of new Set([viewport.width, 761, 760])) {
        await page.setViewportSize({ width, height: viewport.height });
        await expect(trigger(page)).toBeVisible();
        await expect(trigger(page)).toHaveAttribute("title", t("shell.search"));
        const box = (await readyBoundingBox(trigger(page)))!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      await openFromTrigger(page);
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
      await expect(trigger(page)).toBeFocused();
    },
  );
}

function exactText(value: string) {
  return new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u");
}
