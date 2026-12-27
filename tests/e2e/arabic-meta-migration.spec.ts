import { test } from "@playwright/test";
import { installArabicHooks, role } from "./arabic-spec.fixture";
import { metaCoexistenceJourney } from "./meta-coexistence.fixture";
import {
  metaDeletionStatusJourney,
  registerUnavailableDeletionReceipt,
} from "./meta-deletion.fixture";
import { metaDirectConsentJourney } from "./meta-direct-consent.fixture";
import { metaLegacyMigrationJourney } from "./meta-legacy-migration.fixture";
import { metaTemplatePreparationJourney } from "./meta-template-preparation.fixture";

installArabicHooks();
registerUnavailableDeletionReceipt("ar", role);

test("Meta Business app consent and inert imports preserve unknown and stopped states", async ({
  page,
}, testInfo) => {
  await metaCoexistenceJourney(page, "ar", role, testInfo);
});

test("Meta legacy move retains original requests, one-use access and paused completion", async ({
  page,
}, testInfo) => {
  await metaLegacyMigrationJourney(page, "ar", role, testInfo);
});

test("Meta template preparation retains original requests and never grants number transfer", async ({
  page,
}, testInfo) => {
  await metaTemplatePreparationJourney(page, "ar", role, testInfo);
});

test("Arabic Meta direct setup and later Groups consent remain independent", async ({
  page,
}, testInfo) => {
  await metaDirectConsentJourney(page, "ar", role, testInfo);
});

test("ar deletion receipt status stays truthful and out of URL queries", async ({
  page,
}, testInfo) => {
  test.skip(role !== "tenant_owner");
  await metaDeletionStatusJourney(page, "ar", testInfo);
});
