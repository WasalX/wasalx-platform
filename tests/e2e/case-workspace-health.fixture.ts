import { expect, test, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { formatPastRelativeTime } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectTokenColor } from "./meta-signup.fixture";

type DashboardResponse = {
  data: {
    connections: Record<string, unknown>[];
    health?: Record<string, unknown>;
  };
};

// #1491 (option 4): nothing re-checks the case workspace after setup or resume
// yet (#1511), so Overview shows a healthy state as "Verified at setup" with the
// reading's age and a neutral dot, never the green "Working" state. The top-bar
// status and the sidebar health card follow the same decision.
export function registerCaseWorkspaceHealthJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const lastHealthyAt = new Date(now - 6 * 3_600_000).toISOString();

  for (const theme of ["dark", "light"] as const) {
    test(`Overview shows the case workspace as verified at setup, not Working, in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(now);
      let state = "WORKING";
      await page.route("**/api/dashboard", async (route) => {
        const response = await route.fetch();
        const body: DashboardResponse = await response.json();
        // Live connection and delivery signals are clear, so only the case workspace decides the shell tone.
        for (const connection of body.data.connections) {
          connection.state = "WORKING";
        }
        body.data.health = {
          ...body.data.health,
          status: "operational",
          zammad: { state, last_healthy_at: lastHealthyAt },
        };
        await route.fulfill({ response, json: body });
      });
      await open(page, "overview");
      if (theme === "light") {
        await page
          .getByRole("button", {
            name: t("tenant.theme.switchLight"),
            exact: true,
          })
          .click();
      }
      const application = page.locator('[data-application-ready="true"]');
      await expect(application).toHaveCSS("color-scheme", theme);
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );

      const row = page.locator("#system-health .health-row").filter({
        has: page.getByText(t("tenant.health.caseWorkspace"), {
          exact: true,
        }),
      });
      const age = formatPastRelativeTime(lastHealthyAt, locale, now);
      await expect(row.locator("small")).toHaveText(
        `${t("tenant.health.verifiedAtSetup")} · ${age}`,
      );
      await expect(row.locator(`time[datetime="${lastHealthyAt}"]`)).toHaveText(
        age,
      );
      // The text carries the meaning; no Working value and no check mark (WCAG 1.4.1).
      await expect(row).not.toContainText(t("tenant.status.working"));
      await expect(row.locator("strong")).toHaveCount(0);
      const icon = row.locator(".health-icon.neutral");
      await expect(icon).toHaveText("");
      await expectTokenColor(icon.locator("i"), "backgroundColor", "--subtle");
      await expectTokenColor(icon, "borderTopColor", "--border");

      // The dot sits at the inline start: left in English, right in Arabic.
      const iconBox = (await readyBoundingBox(icon))!;
      const nameBox = (await readyBoundingBox(
        row.getByText(t("tenant.health.caseWorkspace"), { exact: true }),
      ))!;
      if (locale === "ar")
        expect(iconBox.x).toBeGreaterThan(nameBox.x + nameBox.width - 1);
      else expect(iconBox.x + iconBox.width).toBeLessThan(nameBox.x + 1);
      // The row fits its panel at every width, 390 px included.
      expect(
        await row.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
      const detail = (await readyBoundingBox(row.locator("small")))!;
      const rowBox = (await readyBoundingBox(row))!;
      expect(detail.x).toBeGreaterThanOrEqual(rowBox.x - 1);
      expect(detail.x + detail.width).toBeLessThanOrEqual(
        rowBox.x + rowBox.width + 1,
      );

      // The sidebar card uses the same neutral state, and the top bar is never green.
      // This stack runs the sample-workspace runtime, so the top bar shows its sample
      // label; the live label's decision is covered by the shellHealth unit test.
      const environment = page.locator(".page-heading .environment");
      const sidebarHealth = page.locator(".system-health");
      const sidebarShown = page.viewportSize()!.width > 760;
      await expect(environment).toBeVisible();
      await expect(environment).not.toHaveClass(/(?:^|\s)success(?:\s|$)/u);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
      if (sidebarShown) {
        await expect(sidebarHealth.locator("b")).toHaveText(
          t("tenant.health.coreOperational"),
        );
        await expect(sidebarHealth.locator("small")).toHaveText(
          t("tenant.health.caseVerifiedAtSetup"),
        );
        await expect(sidebarHealth.locator(".pulse")).toHaveClass(
          /(?:^|\s)neutral(?:\s|$)/u,
        );
        await expectTokenColor(
          sidebarHealth.locator(".pulse"),
          "backgroundColor",
          "--subtle",
        );
      } else {
        await expect(sidebarHealth).toBeHidden();
      }

      // A real failure still reads "Needs attention" with the warning mark.
      state = "FAILED";
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(row.locator("strong")).toHaveText(
        t("tenant.status.needsAttention"),
      );
      await expect(row.locator(".health-icon.warn")).toHaveText("!");
      await expect(row.locator("small")).toHaveText(
        `${t("tenant.health.lastHealthy")} ${age}`,
      );
      // The shell keeps today's failure state.
      await expect(environment).not.toHaveClass(/(?:^|\s)success(?:\s|$)/u);
      if (sidebarShown) {
        await expect(sidebarHealth.locator("b")).toHaveText(
          t("tenant.health.coreAttention"),
        );
        await expect(sidebarHealth.locator("small")).toHaveText(
          t("tenant.notifications.caseAttentionBody"),
        );
        await expect(sidebarHealth.locator(".pulse")).toHaveClass(
          /(?:^|\s)danger(?:\s|$)/u,
        );
      }
    });
  }
}
