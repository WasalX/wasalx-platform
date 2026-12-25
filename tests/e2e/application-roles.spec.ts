import { openSettingsSection } from "./tenant-view-ready";
import { expectAxeClean } from "../helpers/axe";
import {
  registerSliceThreeAccessJourneys,
  registerSliceThreeTabletJourneys,
} from "./slice-three-access.fixture";
import { registerSliceThreeUiRegressions } from "./slice-three-ui-regressions.fixture";
import {
  expectPathFailure,
  installApplicationHooks,
  open,
  role,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();

(role === "tenant_owner" ? test : test.skip)(
  "owner completes team, support, privacy, and audit governance workflows",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");

    await open(page, "team");
    await expect(
      page.getByRole("region", { name: "Team access summary" }),
    ).toContainText("Tenant owner");
    await page.getByRole("button", { name: /Invite member/u }).click();
    const inviteDialog = page.getByRole("dialog", {
      name: "Invite a team member",
    });
    await inviteDialog
      .getByLabel("Email address")
      .fill(`e2e.operator+retry-${testInfo.retry}@example.test`);
    await inviteDialog.getByLabel("Display name").fill("E2E Operator");
    await inviteDialog.getByRole("button", { name: "Send invitation" }).click();
    const invitationFeedback = page.locator('.team-feedback[role="status"]');
    await expect(invitationFeedback).toBeVisible();
    await expect(invitationFeedback).toContainText("Invitation scheduled.");

    await open(page, "support");
    await page.getByRole("button", { name: "Review" }).first().click();
    const supportDialog = page.getByRole("dialog");
    await expect(
      supportDialog.getByRole("button", { name: "Approve metadata access…" }),
    ).toBeVisible();
    await supportDialog
      .getByRole("button", { name: "Close support access" })
      .click();

    await openSettingsSection(page, "privacy");
    await expect(
      page.getByRole("heading", { name: "Keep data for" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "العربية" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await page.getByRole("button", { name: "English" }).click();
    await expect(
      page.getByRole("heading", { name: "Keep data for" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Export someone’s data" }).click();
    const exportDialog = page.getByRole("dialog", { name: "Export data" });
    await exportDialog.getByLabel("Exact value").fill("ABC1234567");
    await exportDialog
      .getByRole("button", { name: "Export someone’s data", exact: true })
      .click();
    const exportFeedback = page.locator(
      '.privacy-settings .privacy-feedback[role="status"]',
    );
    await expect(exportFeedback).toBeVisible();
    await expect(exportFeedback).toContainText(
      "Export request submitted for protected processing.",
    );

    await open(page, "audit");
    await page.getByRole("button", { name: "Export CSV…" }).click();
    const auditExportDialog = page.getByRole("dialog", {
      name: "Download a redacted CSV",
    });
    await expect(
      auditExportDialog.getByRole("heading", {
        name: "Download a redacted CSV",
      }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  },
);

(role === "tenant_admin" ? test : test.skip)(
  "tenant administrator can configure operations but not owner-only policy or support decisions",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "groups");
    await expect(
      page.getByRole("button", { name: "Configure Riyadh · Last mile" }),
    ).toBeVisible();
    await open(page, "rules");
    await expect(page.getByRole("button", { name: /New rule/u })).toBeVisible();
    await open(page, "team");
    await expect(
      page.getByRole("button", { name: /Invite member/u }),
    ).toBeVisible();
    await open(page, "support");
    await page.getByRole("button", { name: "Review" }).first().click();
    const supportDialog = page.getByRole("dialog");
    await expect(supportDialog.getByText("Read-only access")).toBeVisible();
    await expect(
      supportDialog.getByRole("button", { name: /Approve metadata access/u }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await open(page, "settings");
    await expect(
      page.getByText("Only the owner can change this"),
    ).toBeVisible();
    await expect(page.getByLabel("Name", { exact: true })).not.toBeEditable();
    await expect(page.getByLabel("Appearance")).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Save", exact: true }),
    ).toHaveCount(0);
  },
);

(role === "supervisor" ? test : test.skip)(
  "supervisor handles case and delivery recovery while administration remains read-only",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "cases");
    const detach = page
      .getByRole("button", { name: /^Prepare next case for /u })
      .first();
    await detach.click();
    const detachDialog = page.getByRole("alertdialog", {
      name: "Prepare the next case?",
    });
    await expect(detachDialog).toBeVisible();
    await expect(
      detachDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await expectAxeClean(page);
    await page.keyboard.press("Escape");
    await expect(detach).toBeFocused();
    await open(page, "deliveries");
    await page.getByRole("button", { name: "Needs attention" }).click();
    const retry = page
      .getByRole("button", { name: "Retry", exact: true })
      .first();
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(page.getByRole("status")).toContainText(
      "Delivery scheduled for another attempt.",
    );
    await open(page, "team");
    await expect(page.getByText("Read-only access")).toBeVisible();
    // A privacy link opens General instead for a role that cannot read privacy.
    const settings = await openSettingsSection(page, "privacy");
    await expect(settings).toHaveAccessibleName("General");
    await expect(
      page.getByRole("heading", { name: "Never delete" }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Only the owner can change this"),
    ).toBeVisible();
  },
);

(role === "agent" ? test : test.skip)(
  "agent sees operational queues without tenant administration, review, or retry controls",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "deliveries");
    await expect(
      page.getByRole("button", { name: "Operator review" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Reveal…" }).first(),
    ).toBeVisible();
    await open(page, "groups");
    await expect(
      page.getByRole("button", { name: "View Riyadh · Last mile" }),
    ).toBeVisible();
    await page.goto("/app?view=settings");
    await expect(
      page.getByRole("heading", { level: 1, name: "Operational overview" }),
    ).toBeVisible();
    await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/app\/?$/u);
  },
);

(role === "auditor" ? test : test.skip)(
  "auditor receives redacted evidence and read-only governance controls",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "deliveries");
    await expect(
      page.getByText("Message content redacted").first(),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Reveal…" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Operator review" }).click();
    await expect(page.getByText("Manual review queue")).toBeVisible();
    const identifierReview = page.getByRole("row", {
      name: /Identifier limit exceeded/iu,
    });
    await identifierReview.getByRole("button", { name: "Review" }).click();
    const reviewDialog = page.getByRole("dialog", {
      name: /Identifier limit exceeded/iu,
    });
    await expect(reviewDialog).toBeVisible();
    await expect(reviewDialog.getByText("Read-only review")).toBeVisible();
    await page.keyboard.press("Escape");
    const privacy = await openSettingsSection(page, "privacy");
    await expect(
      privacy.getByText("Only the owner can change this"),
    ).toBeVisible();
    await expect(
      privacy.getByRole("button", { name: /^(?:Edit|Save|Add|Release)$/u }),
    ).toHaveCount(0);
    await open(page, "audit");
    await expect(
      page.getByRole("button", { name: "Export CSV…" }),
    ).toBeVisible();
  },
);

registerSliceThreeAccessJourneys("en", role, open, expectPathFailure);
registerSliceThreeTabletJourneys("en", role, open);
registerSliceThreeUiRegressions("en", role, open, expectPathFailure);
