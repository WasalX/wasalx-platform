import { test } from "@playwright/test";
import { installArabicHooks, role } from "./arabic-spec.fixture";
import { metaAddAccessJourney } from "./meta-add-access.fixture";
import { metaNumberReleaseJourney } from "./meta-number-release.fixture";
import { metaReconnectJourney } from "./meta-reconnect.fixture";
import { metaSavedActivationJourney } from "./meta-saved-activation.fixture";
import { metaSignupJourney } from "./meta-signup.fixture";

installArabicHooks();

test("Meta saved access enables receiving only after current checks", async ({
  page,
}, testInfo) => {
  await metaSavedActivationJourney(page, "ar", role, testInfo);
});

test("Meta number release preserves reservation review and exact uncertain recovery", async ({
  page,
}, testInfo) => {
  await metaNumberReleaseJourney(page, "ar", role, testInfo);
});

test("Meta existing-number access stays paused and recovers without registration or replay", async ({
  page,
}, testInfo) => {
  await metaAddAccessJourney(page, "ar", role, testInfo);
});

test("Meta reconnect renews exact paused access without activating the connection", async ({
  page,
}, testInfo) => {
  await metaReconnectJourney(page, "ar", role, testInfo);
});

test("Arabic Meta signup keeps callback, selection and recovery bound to the active attempt", async ({
  page,
}, testInfo) => {
  await metaSignupJourney(page, "ar", role, testInfo);
});
