import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { navigateToView, viewPath } from "./shell";
import { waitForTenantView } from "./tenant-view-ready";

// Assert content inside the destination, not just the shell's selected section.
const destinations = [
  ["team", "team", "button", "tenant.team.actions.invite"],
  ["routing", "routing", "button", "routing.versions.new"],
  ["hours", "settings", "heading", "workspaceSetup.hours.schedules"],
  ["replies", "settings", "button", "conversationSetup.replies.new"],
  ["billing", "billing", "heading", "billing.invoices.title"],
  ["security", "settings", "heading", "security.signIn.title"],
  ["privacy", "settings", "button", "tenant.privacy.action.requestExport"],
  ["developer", "settings", "button", "developer.keys.new"],
] as const;

export async function expectActivationChecklist(
  page: Page,
  locale: Locale,
  role: string,
) {
  const copy = getMessages(locale);
  await test.step("activation checklist respects access and opens each workspace section", async () => {
    // Start with shell scope so Home must load the empty workspace through the
    // real dashboard request. Keep the fixture tenant, role and session intact.
    await page.route("**/api/dashboard", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      Object.assign(body.data, {
        connections: [],
        groups: [],
        deliveries: [],
      });
      await route.fulfill({ response, json: body });
    });
    await page.goto("/app?view=routing");
    await waitForTenantView(page, "routing");
    await navigateToView(page, "overview");
    const home = await waitForTenantView(page, "overview");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    const checklist = home.getByRole("region", {
      name: copy["home.setup.title"],
      exact: true,
    });
    if (role !== "tenant_owner" && role !== "tenant_admin") {
      await expect(checklist).toHaveCount(0);
      // A pasted address must still pass the shell's view and tab checks.
      const denied = role === "auditor" ? "hours" : "developer";
      await page.goto(`/app?view=settings&tab=${denied}`);
      const fallback = role === "agent" ? "inbox" : "settings";
      await waitForTenantView(page, fallback);
      await expect(page).toHaveURL(viewPath(fallback, role));
      return;
    }

    await expect(checklist).toBeVisible();
    await expect(checklist.getByRole("button")).toHaveCount(
      destinations.length + 1,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    for (const [key, view, kind, label] of destinations) {
      await test.step(key, async () => {
        const action = checklist.getByRole("button", {
          name: copy[`home.setup.${key}Action`],
          exact: true,
        });
        await action.click();
        const address =
          view === "settings"
            ? `/app?view=settings&tab=${key}`
            : viewPath(view, role);
        const expectDestination = async () => {
          const main = await waitForTenantView(page, view);
          await expect(page).toHaveURL(address);
          const control = main.getByRole(kind, {
            name: copy[label],
            exact: true,
          });
          await expect(control).toBeVisible();
          if (kind === "button") await expect(control).toBeEnabled();
        };
        await expectDestination();
        await page.goBack();
        await waitForTenantView(page, "overview");
        await expect(page).toHaveURL(viewPath("overview", role));
        await expect(action).toBeVisible();

        // Restore the last deep link via history and a fresh server render.
        if (key === destinations.at(-1)![0]) {
          await page.goForward();
          await expectDestination();
          await page.reload();
          await expectDestination();
        }
      });
    }
  });
}
