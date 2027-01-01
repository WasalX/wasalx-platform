import { expect, test } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import {
  expectBackendError,
  expectBackendUrlError,
  installArabicHooks,
  open,
  role,
} from "./arabic-spec.fixture";
import { verifyDeliveryTimelineKeyboardScroll } from "./delivery-timeline.fixture";
import { verifyRuleModalLabels } from "./design-evidence.fixture";
import { registerRuleFormJourneys } from "./rule-forms.fixture";
import { registerDetailNotFoundJourneys } from "./detail-not-found.fixture";
import { registerGroupCaptures } from "./group-captures.fixture";
import { registerGroupBulkJourneys } from "./group-bulk.fixture";
import { registerGroupDetailsJourneys } from "./group-details.fixture";
import { registerGroupFormJourneys } from "./group-forms.fixture";
import { registerGroupInviteJourneys } from "./group-invite.fixture";
import { registerGroupNoteJourneys } from "./group-notes.fixture";
import { registerInboxDayJourney } from "./inbox-day.fixture";
import { registerInboxReadOnlyNoteJourneys } from "./inbox-read-only-note.fixture";
import { registerSearchPageJourneys } from "./search-page.fixture";
import { registerInboxUrlStateJourneys } from "./inbox-url-state.fixture";
import { registerQuickJumpJourneys } from "./quick-jump.fixture";
import { registerSliceOneInboxJourneys } from "./slice-one-inbox.fixture";
import { registerSliceOneJourneys } from "./slice-one.fixture";
import { registerSliceSixJourneys } from "./slice-six.fixture";
import { registerUrlStateJourneys } from "./url-state-journeys.fixture";
import { captureViewport } from "./viewport-capture";

installArabicHooks();
registerRuleFormJourneys("ar", role, open, expectBackendError);

if (role === "tenant_owner") {
  test("Arabic rule modal labels every visible field in RTL", async ({
    page,
  }, testInfo) => {
    await open(page, "rules");
    await verifyRuleModalLabels(page, testInfo, "ar");
  });

  for (const [status, expected] of [
    [409, arabicMessages["common.errors.conflict"]],
    [502, arabicMessages["common.errors.unavailable"]],
  ] as const) {
    test(`Arabic groups bulk pause localizes HTTP ${status}`, async ({
      page,
    }, testInfo) => {
      const englishError = "The selected groups could not be updated.";
      await page.route("**/api/groups/bulk-toggle", async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toMatchObject({
          enabled: false,
        });
        expectBackendUrlError(page, route.request().url(), status);
        await route.fulfill({ status, json: { error: englishError } });
      });
      await open(page, "groups");
      await page
        .getByRole("checkbox", {
          name: arabicMessages["tenant.group.selection.selectVisible"],
          exact: true,
        })
        .check();
      await page
        .getByRole("region", {
          name: arabicMessages["tenant.group.bulk.actionsLabel"],
          exact: true,
        })
        .getByRole("button", {
          name: arabicMessages["tenant.group.bulk.pauseSelectedOpen"],
          exact: true,
        })
        .click();
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("button", {
          name: arabicMessages["tenant.group.bulk.pauseSelected"],
          exact: true,
        })
        .click();
      await expect(page.locator(".bulk-feedback")).toContainText(expected);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(
        page.getByRole("alert").getByText(expected, { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(englishError, { exact: false })).toHaveCount(
        0,
      );
      await testInfo.attach(
        `groups-bulk-error-${status}-ar-${testInfo.project.name}`,
        {
          body: await captureViewport(
            page,
            page.getByRole("alert").getByText(expected, { exact: true }),
          ),
          contentType: "image/png",
        },
      );
    });
  }

  test("Arabic delivery timeline is keyboard-scrollable at large text", async ({
    page,
  }, testInfo) => {
    await open(page, "deliveries");
    await verifyDeliveryTimelineKeyboardScroll(page, testInfo, "ar");
  });
}

registerGroupBulkJourneys("ar", role, open, expectBackendError);
registerGroupDetailsJourneys("ar", role, open, (page, url) =>
  expectBackendUrlError(page, url, 409),
);
registerGroupInviteJourneys("ar", role, open);
registerGroupNoteJourneys("ar", role, expectBackendError);
registerGroupCaptures("ar", role, open);
registerQuickJumpJourneys("ar", role, open);
registerSliceOneJourneys("ar", role, open, expectBackendError);
registerSliceOneInboxJourneys("ar", role, open, expectBackendError);
registerInboxDayJourney("ar", role, open);
registerInboxReadOnlyNoteJourneys("ar", role, open);
registerSliceSixJourneys("ar", role, open, expectBackendError);
registerUrlStateJourneys("ar", role, open);
registerInboxUrlStateJourneys("ar", role, open, expectBackendError);
registerSearchPageJourneys("ar", role, open);
registerDetailNotFoundJourneys("ar", role, open, expectBackendError);
registerGroupFormJourneys("ar", role, open, expectBackendError);
