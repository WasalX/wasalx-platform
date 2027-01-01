import { registerDeveloperJourneys } from "./developer.fixture";
import { gotoSettingsList, openAccount } from "./shell";
import { registerAccountHistoryJourney } from "./account-history.fixture";
import { openSettingsSection, tenantWorkspace } from "./tenant-view-ready";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import {
  auditWorkspaceJourney,
  registerAuditPagingJourney,
} from "./audit-workspace.fixture";
import { registerPrivacyDeadlineJourneys } from "./privacy-deadline.fixture";
import { registerPrivacyFormJourneys } from "./privacy-forms.fixture";
import { registerPrivacySettingsJourneys } from "./privacy-settings.fixture";
import { supportScopeJourney } from "./workspace-access.fixture";
import { registerTeamActionJourneys } from "./team-actions.fixture";
import { registerTeamFieldErrorJourneys } from "./team-field-errors.fixture";
import { registerSettingsControlJourneys } from "./settings-controls.fixture";
import { registerDeliveryCaseFormJourneys } from "./deliveries-cases-forms.fixture";
import { registerStoredAlertJourney } from "./stored-alerts.fixture";
import { registerHelpDeskHealthJourney } from "./help-desk-health.fixture";
import {
  expectPathFailure,
  installApplicationHooks,
  navigationLink,
  open,
  role,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();
if (role === "tenant_admin") registerDeveloperJourneys("en");
if (role === "tenant_admin") registerAccountHistoryJourney("en", open);
if (role === "tenant_admin") registerStoredAlertJourney("en", open);
// Owner shards have no spare time (#527); an administrator sees the same Home.
if (role === "tenant_admin") registerHelpDeskHealthJourney("en", open);
registerPrivacySettingsJourneys("en", role);
registerPrivacyDeadlineJourneys("en", role);
registerPrivacyFormJourneys("en", role, expectPathFailure);
registerAuditPagingJourney("en", role);

test(
  "Audit uses localized workspace actions and truthful actors with permitted CSV export",
  { tag: "@tablet" },
  async ({ page }, testInfo) => {
    await auditWorkspaceJourney(page, "en", role, testInfo);
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "support scope preserves department assignment",
  async ({ page }, testInfo) => {
    await supportScopeJourney(page, testInfo, "en");
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "settings protect unsaved work during in-app navigation",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "settings");
    const workspaceName = tenantWorkspace(page).getByRole("region", { name: "General", exact: true }).getByRole("textbox", { name: "Name", exact: true });
    await workspaceName.fill("Northstar Services draft");

    const stayClick = navigationLink(page, "Home").click();
    const stay = await page.waitForEvent("dialog");
    expect(stay.type()).toBe("confirm");
    expect(stay.message()).toContain("unsaved changes");
    await stay.dismiss();
    await stayClick;
    await expect(page).toHaveURL(/[?&]view=settings(?:&|$)/u);
    await expect(workspaceName).toHaveValue("Northstar Services draft");

    const leaveClick = navigationLink(page, "Home").click();
    const leave = await page.waitForEvent("dialog");
    await leave.accept();
    await leaveClick;
    await expect(page).toHaveURL(/\/app$/u);
    await expect(
      page.getByRole("heading", { level: 1, name: "Home" }),
    ).toBeVisible();
  },
);

// #540: the privacy panel must reflow at 390 and 320 px (WCAG 2.2 reflow) in both directions.
(role === "tenant_owner" ? test : test.skip)(
  "privacy panel fits narrow viewports and reaches every action",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-390");
    const panel = await openSettingsSection(page, "privacy");
    for (const language of ["English", "العربية"]) {
      if (language !== "English") {
        await gotoSettingsList(page);
        await openAccount(page);
        await page.getByRole("button", { name: language }).click();
        // #569: the switch reloads the document; wait for the Arabic one before reading the panel.
        await expect(page.locator("html")).toHaveAttribute("lang", "ar");
        await page.goto("/app?view=settings&tab=privacy");
      }
      await expect(panel.getByRole("list")).toHaveCount(2);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        const box = await readyBoundingBox(panel);
        expect(
          box,
          `privacy panel at ${width} px in ${language}`,
        ).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        for (const action of await panel.getByRole("button").all()) {
          await action.scrollIntoViewIfNeeded();
          await expect(action).toBeInViewport();
        }
      }
    }
  },
);

registerTeamActionJourneys("en", role, open);
registerTeamFieldErrorJourneys("en", role, open);
registerSettingsControlJourneys("en", role);
registerDeliveryCaseFormJourneys("en", role, open);
