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
import { expectNameStartsWithLabel } from "./label-in-name";
import { waitForTenantView } from "./tenant-view-ready";

type QuickJumpRole = "tenant_admin" | "supervisor" | "agent" | "auditor";

// Independent oracle from the role permission table, in sidebar order.
const expectedViews: Record<QuickJumpRole, readonly string[]> = {
  tenant_admin: [
    "overview",
    "inbox",
    "cases",
    "deliveries",
    "connections",
    "groups",
    "routing",
    "automation",
    "rules",
    "plugins",
    "team",
    "support",
    "audit",
    "settings",
  ],
  supervisor: [
    "overview",
    "inbox",
    "cases",
    "deliveries",
    "connections",
    "groups",
    "routing",
    "automation",
    "rules",
    "plugins",
    "team",
    "audit",
    "settings",
  ],
  agent: [
    "overview",
    "inbox",
    "deliveries",
    "connections",
    "groups",
    "routing",
    "automation",
    "rules",
    "plugins",
  ],
  auditor: [
    "overview",
    "cases",
    "deliveries",
    "connections",
    "groups",
    "routing",
    "automation",
    "rules",
    "plugins",
    "team",
    "support",
    "audit",
    "settings",
  ],
};
const expectedSections: Record<QuickJumpRole, readonly string[]> = {
  tenant_admin: ["general", "identity", "security", "groupHistory", "privacy"],
  supervisor: ["general", "identity", "security", "groupHistory"],
  agent: [],
  auditor: ["general", "identity", "security", "groupHistory", "privacy"],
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
  const navigationLabel = (view: string): string =>
    view === "inbox"
      ? t("inbox.title")
      : t(`tenant.navigation.${view}` as MessageKey);
  const viewTitle = (view: string) => t(TENANT_VIEW_TITLES[view]![0]);
  // includeHidden also reads the aria-hidden key hint into the name, so this
  // lookup matches the label prefix; the visible trigger's exact name is
  // asserted in the trigger journey below.
  const trigger = (page: Page) =>
    page.locator(".topbar").getByRole("button", {
      name: new RegExp(
        `^${t("tenant.quickJump.trigger").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
        "u",
      ),
      includeHidden: true,
    });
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
        ).toHaveText(
          sections.map((tab) =>
            t(`tenant.settings.sections.${tab}` as MessageKey),
          ),
        );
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
      const workspace = await waitForTenantView(page, target);
      await expect(
        workspace.getByRole("heading", { level: 1, name: viewTitle(target) }),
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
      const overview = await waitForTenantView(page, "overview");
      await expect(
        overview.getByRole("heading", { level: 1, name: viewTitle("overview") }),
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
      const workspace = await waitForTenantView(page, "settings");
      await expect(
        workspace.getByRole("heading", { level: 1, name: viewTitle("settings") }),
      ).toBeVisible();
    },
  );

  test(
    `${locale} quick jump trigger is hidden at phone width and shown above it`,
    { tag: "@tablet" },
    async ({ page }) => {
      await open(page, "overview");
      await expect(trigger(page)).toHaveCount(1);
      const viewport = page.viewportSize()!;
      if (viewport.width <= 760) {
        await expect(trigger(page)).toBeHidden();
        return;
      }
      await expect(trigger(page)).toBeVisible();
      await expectNameStartsWithLabel(trigger(page), t("tenant.quickJump.trigger"));
      await expect(trigger(page)).toHaveAccessibleName(
        t("tenant.quickJump.trigger"),
      );
      if (
        await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)
      ) {
        const box = (await readyBoundingBox(trigger(page)))!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      await page.setViewportSize({ width: 760, height: viewport.height });
      await expect(trigger(page)).toBeHidden();
      await page.setViewportSize({ width: 761, height: viewport.height });
      await expect(trigger(page)).toBeVisible();
    },
  );
}

function exactText(value: string) {
  return new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u");
}
