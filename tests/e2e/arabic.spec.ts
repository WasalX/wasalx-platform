import { expect, test } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { expectAxeClean } from "../helpers/axe";
import {
  installArabicHooks,
  open,
  role,
  viewsByRole,
} from "./arabic-spec.fixture";
import { registerConnectionListJourneys } from "./connection-list.fixture";
import { captureTenantDesign } from "./design-evidence.fixture";
import { registerOperationsScreenshots } from "./operations-screenshots.fixture";
import { workspaceAccessJourney } from "./workspace-access.fixture";

installArabicHooks();
if (role === "tenant_owner") registerOperationsScreenshots("ar");

(role !== "agent" ? test : test.skip)(
  "workspace membership linking preserves explicit review and access boundaries",
  async ({ page }, testInfo) => {
    await workspaceAccessJourney(page, testInfo, "ar", role === "tenant_owner");
  },
);

if (role === "tenant_owner") {
  registerConnectionListJourneys("ar", open);
  test("owner captures tenant surfaces in light and dark", async ({
    page,
  }, testInfo) => {
    await captureTenantDesign(page, testInfo, "ar", open);
  });
}

test("all authorized tenant routes render public Arabic copy and RTL", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "desktop owns the exhaustive Arabic route pass",
  );
  for (const view of viewsByRole[role]) await open(page, view);
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(
    page.getByRole("navigation", {
      name: arabicMessages["tenant.navigation.primary"],
    }),
  ).toBeVisible();
  await expect(page.locator(".workspace-switcher")).not.toContainText(
    /Managed|Standard/u,
  );
  await expectAxeClean(page);
});

test(
  "Arabic mobile and tablet layouts remain bounded with tenant context visible",
  { tag: "@tablet" },
  async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name === "desktop",
      "responsive projects own this pass",
    );
    await open(page, role === "agent" ? "deliveries" : "settings");
    await expect(page.locator(".workspace-switcher")).toBeVisible();
    await expect(page.locator(".environment")).toBeVisible();
    // The badge is a status label, not code: Arabic letters must join in the interface font.
    await expect(page.locator(".environment")).toHaveCSS(
      "font-family",
      /Noto Sans Arabic/u,
    );
    const width = await page.evaluate(() => ({
      viewport: innerWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(width.document).toBeLessThanOrEqual(width.viewport);
    await expectAxeClean(page);
  },
);

import { registerCaseWorkspaceHealthJourneys } from "./case-workspace-health.fixture";
registerCaseWorkspaceHealthJourneys("ar", role, open);
