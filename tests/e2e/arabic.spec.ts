import { registerWebhookOps } from "./webhook-ops.fixture";
import { openAccount } from "./shell";
import { expectActivationChecklist } from "./activation-checklist.fixture";
import { expectAgentHome } from "./agent-home.fixture";
import { expect, test } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { expectAxeClean } from "../helpers/axe";
import {
  expectBackendError,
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
  registerWebhookOps("ar");
  registerConnectionListJourneys("ar", open, expectBackendError);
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
  await openAccount(page);
  await expect(page.locator(".workspace-switcher")).toBeVisible();
  await expect(page.locator(".workspace-switcher")).not.toContainText(
    /Managed|Standard/u,
  );
  await expectAxeClean(page);
  await expectActivationChecklist(page, "ar", role);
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
    // The badge is a status label, not code: Arabic letters must join in the interface font.
    const environment = page
      .locator(".page-heading")
      .getByText(arabicMessages["tenant.environment.previewReadOnly"], {
        exact: true,
      });
    await expect(environment).toBeVisible();
    await expect(environment).toHaveCSS("font-family", /Noto Sans Arabic/u);
    if (testInfo.project.name === "tablet-820") {
      await openAccount(page);
      await expect(page.locator(".workspace-switcher")).toBeVisible();
    }
    const width = await page.evaluate(() => ({
      viewport: innerWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(width.document).toBeLessThanOrEqual(width.viewport);
    await expectAxeClean(page);
    if (role === "agent") {
      await open(page, "overview");
      await expectAgentHome(page, "ar");
    }
    if (testInfo.project.name === "mobile-390")
      await expectActivationChecklist(page, "ar", role);
  },
);
