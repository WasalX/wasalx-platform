import { closeAccount, openAccount } from "./shell";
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
      page.getByRole("row").filter({ hasText: "Maya Al-Salem" }),
    ).toContainText("Owner");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    const inviteDialog = page.getByRole("dialog", {
      name: "Invite someone",
    });
    await inviteDialog
      .getByLabel(/^Email/u)
      .fill(`e2e.operator+retry-${testInfo.retry}@example.test`);
    await inviteDialog.getByLabel(/^Name/u).fill("E2E Operator");
    await inviteDialog.getByRole("button", { name: "Send invitation" }).click();
    const invitationFeedback = page.locator('.team-feedback[role="status"]');
    await expect(invitationFeedback).toBeVisible();
    await expect(invitationFeedback).toContainText("Invitation saved.");

    await open(page, "support");
    const pendingRequest = page
      .getByRole("article")
      .filter({ hasText: "asks to look in" })
      .first();
    await pendingRequest
      .getByRole("button", { name: "Allow…", exact: true })
      .click();
    const supportDecision = page.getByRole("alertdialog", {
      name: "Allow WasalX support to look in?",
    });
    await expect(
      supportDecision.getByRole("button", {
        name: "Allow access",
        exact: true,
      }),
    ).toBeEnabled();
    await supportDecision
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(supportDecision).toHaveCount(0);

    await openSettingsSection(page, "privacy");
    await expect(
      page.getByRole("heading", { name: "Keep data for" }),
    ).toBeVisible();
    await openAccount(page);
    await page.getByRole("button", { name: "العربية" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await openAccount(page);
    await page.getByRole("button", { name: "English" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await closeAccount(page);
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
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const auditExportDialog = page.getByRole("dialog", {
      name: "Export the audit log",
    });
    await expect(
      auditExportDialog.getByRole("heading", {
        name: "Export the audit log",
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
      page.getByRole("button", { name: "Invite", exact: true }),
    ).toBeVisible();
    await open(page, "support");
    const supportRequest = page
      .getByRole("article")
      .filter({ hasText: "asks to look in" })
      .first();
    await expect(
      supportRequest.getByText("Only an owner can allow, deny or end this."),
    ).toBeVisible();
    // No request offers this role a decision.
    await expect(page.getByRole("article").getByRole("button")).toHaveCount(0);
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
      .getByRole("button", { name: /^Start next case for /u })
      .first();
    await detach.click();
    const detachDialog = page.getByRole("alertdialog", {
      name: "Start the next case?",
    });
    await expect(detachDialog).toBeVisible();
    await expect(
      detachDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await expectAxeClean(page);
    await page.keyboard.press("Escape");
    await expect(detach).toBeFocused();
    await open(page, "deliveries");
    await page.getByRole("button", { name: "Not sent" }).click();
    const retry = page
      .getByRole("button", { name: "Try again", exact: true })
      .first();
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(page.getByRole("status")).toContainText(
      "Trying to send it again.",
    );
    await open(page, "team");
    await expect(
      page
        .getByRole("navigation", { name: "More about people" })
        .getByText("Read only", { exact: true }),
    ).toBeVisible();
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
    await expect(page.getByRole("button", { name: "To check" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Try again", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Show…" }).first(),
    ).toBeVisible();
    await open(page, "groups");
    await expect(
      page.getByRole("button", { name: "View Riyadh · Last mile" }),
    ).toBeVisible();
    await page.goto("/app?view=settings");
    await expect(
      page.getByRole("heading", { level: 1, name: "Inbox", exact: true }),
    ).toHaveCount(1);
    await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/app\?view=inbox$/u);
  },
);

(role === "auditor" ? test : test.skip)(
  "auditor receives redacted evidence and read-only governance controls",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "deliveries");
    await expect(page.getByText("Message hidden").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Show…" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Try again", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "To check" }).click();
    await expect(
      page.getByRole("button", { name: "To check" }),
    ).toHaveAttribute("aria-pressed", "true");
    const identifierReview = page.getByRole("row", {
      name: /Too many references in one message/iu,
    });
    await identifierReview.getByRole("button", { name: "Check" }).click();
    const reviewDialog = page.getByRole("dialog", {
      name: /Too many references in one message/iu,
    });
    await expect(reviewDialog).toBeVisible();
    await expect(
      reviewDialog.getByText("You can look but not decide"),
    ).toBeVisible();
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
      page.getByRole("button", { name: "Export", exact: true }),
    ).toBeVisible();
  },
);

registerSliceThreeAccessJourneys("en", role, open, expectPathFailure);
registerSliceThreeTabletJourneys("en", role, open);
registerSliceThreeUiRegressions("en", role, open, expectPathFailure);
