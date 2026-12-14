import { metaLegacyMigrationJourney } from "./meta-legacy-migration.fixture";
import { metaRoutingJourney } from "./meta-routing.fixture";
import { metaCoexistenceJourney } from "./meta-coexistence.fixture";
import { metaTemplatePreparationJourney } from "./meta-template-preparation.fixture";
import {
  metaDeletionStatusJourney,
  registerUnavailableDeletionReceipt,
} from "./meta-deletion.fixture";
import { accountObservationJourney } from "./workspace-access.fixture";
import { installApplicationHooks, role } from "./application-spec.fixture";
import { test } from "@playwright/test";

installApplicationHooks();
registerUnavailableDeletionReceipt("en", role);

(role !== "agent" ? test : test.skip)(
  "linked account observations warn without changing Source membership",
  async ({ page }, testInfo) => {
    await accountObservationJourney(page, testInfo, "en");
  },
);

test("Meta external routing preserves exact lost-response recovery and separate bot state", async ({
  page,
}, testInfo) => {
  await metaRoutingJourney(page, "en", role, testInfo);
});

test("Meta Business app consent and inert imports preserve unknown and stopped states", async ({
  page,
}, testInfo) => {
  await metaCoexistenceJourney(page, "en", role, testInfo);
});

test("Meta legacy move retains original requests, one-use access and paused completion", async ({
  page,
}, testInfo) => {
  await metaLegacyMigrationJourney(page, "en", role, testInfo);
});

test("Meta template preparation retains original requests and never grants number transfer", async ({
  page,
}, testInfo) => {
  await metaTemplatePreparationJourney(page, "en", role, testInfo);
});

test("en deletion receipt status stays truthful and out of URL queries", async ({
  page,
}, testInfo) => {
  test.skip(role !== "tenant_owner");
  await metaDeletionStatusJourney(page, "en", testInfo);
});
