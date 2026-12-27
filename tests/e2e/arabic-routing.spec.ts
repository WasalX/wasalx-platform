import { expect, test, type Page } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import {
  expectBackendError,
  installArabicHooks,
  open,
  role,
} from "./arabic-spec.fixture";
import { handoffRetryJourney } from "./handoff-retry.fixture";
import { metaRoutingJourney } from "./meta-routing.fixture";
import {
  fixedHandoffOwnerJourney,
  nativeRoutingSyncJourney,
} from "./native-routing-sync.fixture";
import { registerRoutingBotActionJourneys } from "./routing-bot-actions.fixture";

installArabicHooks();

test("retryable human handoff has a fenced operator retry without resume or close", async ({
  page,
}) => {
  await handoffRetryJourney(page, "ar", role);
});

test("Arabic native routing sync keeps explicit queue policies separate from native readback", async ({
  page,
}, testInfo) => {
  await nativeRoutingSyncJourney(page, testInfo, "ar", role, expectBackendError);
});

test("Arabic fixed handoff agent selection preserves explicit and omitted immutable draft behavior", async ({
  page,
}, testInfo) => {
  test.skip(role !== "tenant_owner");
  await fixedHandoffOwnerJourney(page, testInfo, "ar");
});

test("Arabic Meta external routing preserves exact lost-response recovery and separate bot state", async ({
  page,
}, testInfo) => {
  await metaRoutingJourney(page, "ar", role, testInfo);
});

// Issue 820: code and data fields stay left-to-right and Arabic fields keep DESIGN.md's 34 to 38 px.
(role === "tenant_admin" ? test : test.skip)(
  "Arabic client routing keeps code fields left-to-right at the field height",
  async ({ page }, testInfo) => {
    const fieldHeights = (target: Page) =>
      target
        .locator(".routing-workspace")
        .locator(
          "input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]), select",
        )
        .evaluateAll((fields) =>
          fields
            .filter((field) => field.getClientRects().length)
            .map((field) => Math.round(field.getBoundingClientRect().height)),
        );
    await open(page, "routing");
    // DESIGN.md: 34 to 38 px fields on a fine pointer; a 44 px touch minimum on a coarse pointer.
    const coarse = await page.evaluate(
      () => matchMedia("(any-pointer: coarse)").matches,
    );
    const expectFieldHeight = (height: number) => {
      if (coarse) expect(height).toBeGreaterThanOrEqual(44);
      else {
        expect(height).toBeGreaterThanOrEqual(34);
        expect(height).toBeLessThanOrEqual(38);
      }
    };
    const simulator = page.locator(".routing-simulator");
    for (const name of ["email", "identifier", "identifierNamespace"]) {
      await expect(simulator.locator(`input[name="${name}"]`)).toHaveAttribute(
        "dir",
        "ltr",
      );
    }
    for (const height of await fieldHeights(page)) expectFieldHeight(height);
    if (testInfo.project.name !== "desktop") return;
    await page
      .getByRole("button", {
        name: arabicMessages["routing.versions.new"],
        exact: true,
      })
      .click();
    const clients = page.getByRole("group", {
      name: arabicMessages["routing.editor.clients"],
      exact: true,
    });
    await expect(clients).toBeVisible();
    await clients
      .getByText(arabicMessages["routing.editor.advancedClient"], {
        exact: true,
      })
      .click();
    const ltrFields = [
      clients.getByLabel(arabicMessages["routing.editor.clientId"], {
        exact: true,
      }),
      clients.getByLabel(arabicMessages["routing.editor.value"], {
        exact: true,
      }),
      clients.getByLabel(arabicMessages["routing.editor.namespace"], {
        exact: true,
      }),
    ];
    for (const fields of ltrFields) {
      expect(await fields.count()).toBeGreaterThan(0);
      expect(
        await fields.evaluateAll((items) =>
          items.map((item) => item.getAttribute("dir")),
        ),
      ).toEqual(Array(await fields.count()).fill("ltr"));
    }
    const customerHeights = await fieldHeights(page);
    expect(customerHeights.length).toBeGreaterThan(8);
    for (const height of customerHeights) expectFieldHeight(height);
    // Sources are the next step of the same draft.
    await page
      .getByRole("group", {
        name: arabicMessages["customers.step.label"],
        exact: true,
      })
      .getByRole("button", { name: arabicMessages["customers.step.sources"] })
      .click();
    await expect(clients).toBeHidden();
    const mapped = page.getByLabel(arabicMessages["routing.fields.wasalx"], {
      exact: true,
    });
    expect(await mapped.count()).toBeGreaterThan(0);
    for (const field of await mapped.all())
      await expect(field).toHaveAttribute("dir", "ltr");
    const heights = await fieldHeights(page);
    expect(heights.length).toBeGreaterThan(8);
    for (const height of heights) expectFieldHeight(height);
    await expect(
      page.locator(".routing-field-mapping label").first(),
    ).toHaveCSS("font-size", "13px");
    const addSource = page.getByRole("button", {
      name: arabicMessages["routing.editor.addSource"],
      exact: true,
    });
    expect(
      await addSource.evaluate(
        (button) =>
          button.parentElement!.classList.contains("wx-card-actions") &&
          button.getBoundingClientRect().width <
            button.parentElement!.getBoundingClientRect().width / 2,
      ),
    ).toBe(true);
  },
);

registerRoutingBotActionJourneys("ar", role, open, expectBackendError);
