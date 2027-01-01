import { registerDeveloperJourneys } from "./developer.fixture";
import { openSettingsSection } from "./tenant-view-ready";
import { registerAccountHistoryJourney } from "./account-history.fixture";
import { expect, test } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import {
  expectBackendError,
  expectBackendUrlError,
  installArabicHooks,
  open,
  role,
} from "./arabic-spec.fixture";
import {
  auditWorkspaceJourney,
  registerAuditPagingJourney,
} from "./audit-workspace.fixture";
import { registerHelpDeskHealthJourney } from "./help-desk-health.fixture";
import { registerPrivacyDeadlineJourneys } from "./privacy-deadline.fixture";
import { registerPrivacyFormJourneys } from "./privacy-forms.fixture";
import { registerPrivacySettingsJourneys } from "./privacy-settings.fixture";
import { registerSettingsControlJourneys } from "./settings-controls.fixture";
import { registerDeliveryCaseFormJourneys } from "./deliveries-cases-forms.fixture";
import { registerSliceOneAdminAndAccessJourneys } from "./slice-one-admin-access.fixture";
import {
  registerSliceThreeAccessJourneys,
  registerSliceThreeTabletJourneys,
} from "./slice-three-access.fixture";
import { registerSliceThreeUiRegressions } from "./slice-three-ui-regressions.fixture";
import { registerStoredAlertJourney } from "./stored-alerts.fixture";
import { registerTeamActionJourneys } from "./team-actions.fixture";
import { registerTeamFieldErrorJourneys } from "./team-field-errors.fixture";
import { captureViewport } from "./viewport-capture";
import {
  accountObservationJourney,
  supportScopeJourney,
} from "./workspace-access.fixture";

installArabicHooks();
if (role === "tenant_admin") registerDeveloperJourneys("ar");
if (role === "tenant_admin") registerAccountHistoryJourney("ar", open);
if (role === "tenant_admin") registerStoredAlertJourney("ar", open);
// Owner shards have no spare time (#527); an administrator sees the same Home.
if (role === "tenant_admin") registerHelpDeskHealthJourney("ar", open);
registerPrivacySettingsJourneys("ar", role);
registerPrivacyDeadlineJourneys("ar", role);
registerPrivacyFormJourneys("ar", role, expectBackendError);
registerAuditPagingJourney("ar", role);

test(
  "Audit uses localized workspace actions and truthful actors with permitted CSV export",
  { tag: "@tablet" },
  async ({ page }, testInfo) => {
    await auditWorkspaceJourney(page, "ar", role, testInfo);
  },
);

(role !== "agent" ? test : test.skip)(
  "Arabic linked account observations warn without changing Source membership",
  async ({ page }, testInfo) => {
    await accountObservationJourney(page, testInfo, "ar");
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "support scope preserves department assignment",
  async ({ page }, testInfo) => {
    await supportScopeJourney(page, testInfo, "ar");
  },
);

if (role === "tenant_owner") {
  for (const [view, operation, title, expected] of [
    [
      "team",
      "TEAM_LIST",
      arabicMessages["teamsAdmin.title"],
      arabicMessages["teamsAdmin.listFailed"],
    ],
    [
      "settings",
      "MAILBOX_LIST",
      arabicMessages["mailboxes.title"],
      arabicMessages["mailboxes.failed"],
    ],
  ] as const) {
    test(`Arabic ${operation} failure uses catalogue text`, async ({
      page,
    }, testInfo) => {
      const englishError = "Could not load the administration records.";
      const status = 500;
      await page.route("**/api/inbox", async (route) => {
        const request = route.request();
        if (
          request.method() !== "POST" ||
          request.postDataJSON().operation !== operation
        )
          return route.fallback();
        expectBackendUrlError(page, request.url(), status);
        await route.fulfill({ status, json: { error: englishError } });
      });
      await open(page, view);
      if (view === "team") {
        await page.goto("/app?view=team&tab=teams");
        await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
      }
      if (view === "settings") {
        await openSettingsSection(page, "mailboxes");
      }
      const panel = page.getByRole("region", { name: title, exact: true });
      await expect(panel.getByRole("alert")).toHaveText(expected);
      await expect(page.getByText(englishError, { exact: false })).toHaveCount(
        0,
      );
      await panel.scrollIntoViewIfNeeded();
      await testInfo.attach(`${view}-load-error-ar-${testInfo.project.name}`, {
        body: await captureViewport(page, panel.getByRole("alert")),
        contentType: "image/png",
      });
    });
  }
}

registerTeamActionJourneys("ar", role, open);
registerTeamFieldErrorJourneys("ar", role, open);
registerSliceOneAdminAndAccessJourneys("ar", role, open, expectBackendError);
registerSliceThreeAccessJourneys("ar", role, open, expectBackendError);
registerSliceThreeTabletJourneys("ar", role, open);
registerSliceThreeUiRegressions("ar", role, open, expectBackendError);
registerSettingsControlJourneys("ar", role);
registerDeliveryCaseFormJourneys("ar", role, open);
