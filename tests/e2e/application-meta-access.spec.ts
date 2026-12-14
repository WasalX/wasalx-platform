import { metaSavedActivationJourney } from "./meta-saved-activation.fixture";
import { metaNumberReleaseJourney } from "./meta-number-release.fixture";
import { metaAddAccessJourney } from "./meta-add-access.fixture";
import { metaReconnectJourney } from "./meta-reconnect.fixture";
import { metaSignupJourney } from "./meta-signup.fixture";
import { metaDirectConsentJourney } from "./meta-direct-consent.fixture";
import { installApplicationHooks, role } from "./application-spec.fixture";
import { test } from "@playwright/test";

installApplicationHooks();

test("Meta saved access enables receiving only after current checks", async ({
  page,
}, testInfo) => {
  await metaSavedActivationJourney(page, "en", role, testInfo);
});

test("Meta number release preserves reservation review and exact uncertain recovery", async ({
  page,
}, testInfo) => {
  await metaNumberReleaseJourney(page, "en", role, testInfo);
});

test("Meta existing-number access stays paused and recovers without registration or replay", async ({
  page,
}, testInfo) => {
  await metaAddAccessJourney(page, "en", role, testInfo);
});

test("Meta reconnect renews exact paused access without activating the connection", async ({
  page,
}, testInfo) => {
  await metaReconnectJourney(page, "en", role, testInfo);
});

test("Meta signup keeps callback, selection and recovery bound to the active attempt", async ({
  page,
}, testInfo) => {
  await metaSignupJourney(page, "en", role, testInfo);
});

test("Meta direct setup and later Groups consent remain independent", async ({
  page,
}, testInfo) => {
  await metaDirectConsentJourney(page, "en", role, testInfo);
});
