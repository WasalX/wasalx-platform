import { handoffRetryJourney } from "./handoff-retry.fixture";
import {
  fixedHandoffOwnerJourney,
  nativeRoutingSyncJourney,
} from "./native-routing-sync.fixture";
import { expectAxeClean } from "../helpers/axe";
import { registerRoutingBotActionJourneys } from "./routing-bot-actions.fixture";
import { registerSliceSixJourneys } from "./slice-six.fixture";
import {
  expectNetworkFailure,
  expectPathFailure,
  installApplicationHooks,
  open,
  role,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();

test("retryable human handoff has a fenced operator retry without resume or close", async ({
  page,
}) => {
  await handoffRetryJourney(page, "en", role);
});

test("native routing sync keeps explicit queue policies separate from native readback", async ({
  page,
}, testInfo) => {
  await nativeRoutingSyncJourney(page, testInfo, "en", role);
});

test("fixed handoff agent selection preserves explicit and omitted immutable draft behavior", async ({
  page,
}, testInfo) => {
  test.skip(role !== "tenant_owner");
  await fixedHandoffOwnerJourney(page, testInfo, "en");
});

(role === "tenant_owner" ? test : test.skip)(
  "routing source failures use safe feedback and recover without mutations",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    expectNetworkFailure(page, /\/api\/client-routing\/sources$/u);
    const mutations: string[] = [];
    page.on("request", (request) => {
      if (
        new URL(request.url()).pathname.startsWith("/api/client-routing") &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method())
      )
        mutations.push(request.method());
    });
    await open(page, "routing");
    await expect(page.getByText("Version 8", { exact: true })).toBeVisible();
    await expect(
      page.locator(".bot-version-list button.selected .status"),
    ).toHaveText("Active");
    for (const mode of ["transport", "invalid-json"] as const) {
      let intercepted = 0;
      await page.route("**/api/client-routing/sources", async (route) => {
        expect(route.request().method()).toBe("GET");
        intercepted++;
        if (mode === "transport") await route.abort("failed");
        else
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "PRIVATE_TEST_SENTINEL",
          });
      });
      await page.reload();
      const alert = page.locator(".routing-source-error[role=alert]");
      await expect(alert.locator("span")).toHaveText(
        mode === "transport"
          ? "Check your connection and try again."
          : "Connector status is unavailable.",
      );
      expect(intercepted).toBeGreaterThan(0);
      await expect(
        page.getByText("Acme Logistics", { exact: true }),
      ).toBeVisible();
      await page.unroute("**/api/client-routing/sources");
      await alert.getByRole("button").click();
      await expect(alert).toHaveCount(0);
      await expect(page.getByText("Version 8", { exact: true })).toBeVisible();
    }
    expect(mutations).toEqual([]);
  },
);

(["tenant_owner", "tenant_admin"].includes(role) ? test : test.skip)(
  "plugin connection management preserves the unsaved action draft",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await open(page, "plugins");
    await page.getByRole("button", { name: "Configure action" }).click();
    const actionForm = page.locator(".bot-action-form");
    const operatorName = actionForm.getByLabel("Operator name");
    await operatorName.fill("Unsaved customer update");
    const manageConnections = actionForm.getByRole("link", {
      name: /Manage data connections/u,
    });
    await expect(manageConnections).toHaveAttribute("target", "_blank");
    await expect(manageConnections).toHaveAttribute(
      "rel",
      "noopener noreferrer",
    );
    const popupPromise = page.waitForEvent("popup");
    await manageConnections.click();
    const connectionsPage = await popupPromise;
    await expect(connectionsPage).toHaveURL(/\/app\?view=connections/u);
    await connectionsPage.close();
    await expect(operatorName).toHaveValue("Unsaved customer update");
    await expect(
      actionForm.getByRole("heading", { name: "Configure action" }),
    ).toBeVisible();
    await expectAxeClean(page);
  },
);

(["tenant_owner", "tenant_admin"].includes(role) ? test : test.skip)(
  "plugin privileged verification preserves the in-memory draft and retries safely",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    const action = {
      id: "83000000-0000-4000-8000-000000000099",
      action_key: "logistics.lookup",
      name: "Shipment lookup",
      kind: "HTTP_JSON",
      endpoint_url: "https://example.com/shipments",
      http_method: "GET",
      auth_scheme: "BEARER",
      secret_reference: null,
      headers: {},
      response_mapping: {},
      timeout_ms: 5_000,
      max_response_bytes: 262_144,
      state: "PAUSED",
      revision: 1,
    };
    const credentialKeys: string[] = [];
    let credentialAttempt = 0;
    await page.route("**/api/bot-flows/actions/catalog?*", async (route) =>
      route.fulfill({ json: { items: [action], next_cursor: null } }),
    );
    await page.route(
      "**/api/bot-flows/actions/logistics.lookup",
      async (route) => route.fulfill({ json: action }),
    );
    await page.route(
      "**/api/bot-flows/actions/logistics.lookup/revisions",
      async (route) => route.fulfill({ json: [{ ...action, active: true }] }),
    );
    await page.route("**/api/bot-flows/actions", async (route) =>
      route.fulfill({ json: { ...action, revision: 2 } }),
    );
    await page.route("**/api/bot-flows/actions/credential", async (route) => {
      credentialAttempt += 1;
      credentialKeys.push(route.request().headers()["idempotency-key"] ?? "");
      if (credentialAttempt === 1) {
        await route.fulfill({
          status: 403,
          json: { code: "REAUTHENTICATION_REQUIRED" },
        });
        return;
      }
      await route.fulfill({
        json: {
          secretReference:
            "secret://tenants/test/bot-actions/logistics.lookup/credentials/staged",
        },
      });
    });
    await page.route("**/auth/login?**", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Verified</title><p>Identity verified</p>",
      });
    });

    await open(page, "plugins");
    await page.getByRole("button", { name: "Configure action" }).click();
    const form = page.locator(".bot-action-form");
    const name = form.getByLabel("Operator name");
    const credential = form.locator("#bot-action-credential");
    const secret = "live-test-credential-12345";
    await name.fill("Unsaved shipment lookup");
    await credential.fill(secret);
    expectNetworkFailure(page, /\/api\/bot-flows\/actions\/credential$/u);
    await form.getByRole("button", { name: "Save action" }).click();

    await expect(form.getByRole("alert")).toContainText(
      "Reauthenticate to continue.",
    );
    const verify = form.getByRole("link", { name: /Verify identity/u });
    await expect(verify).toHaveAttribute("target", "_blank");
    await expect(verify).toHaveAttribute("rel", "noopener noreferrer");
    await expect(verify).toHaveAttribute(
      "href",
      "/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dplugins",
    );
    const popupPromise = page.waitForEvent("popup");
    await verify.click();
    const verificationPage = await popupPromise;
    await verificationPage.close();
    await expect(name).toHaveValue("Unsaved shipment lookup");
    await expect(credential).toHaveValue(secret);
    const browserStorage = await page.evaluate(() => {
      const values = (storage: Storage) =>
        Array.from(
          { length: storage.length },
          (_, index) => storage.getItem(storage.key(index) ?? "") ?? "",
        );
      return [...values(window.localStorage), ...values(window.sessionStorage)];
    });
    expect(browserStorage.join("\n")).not.toContain(secret);

    await form.getByRole("button", { name: "Save action" }).click();
    await expect(
      page.getByText("The external action configuration was saved."),
    ).toBeVisible();
    expect(credentialKeys).toHaveLength(2);
    expect(credentialKeys[1]).toBe(credentialKeys[0]);
    await expectAxeClean(page);
  },
);

(["tenant_owner", "tenant_admin"].includes(role) ? test : test.skip)(
  "plugin qualification keeps polling when completion takes longer than thirty seconds",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    await page.clock.install();
    const action = {
      id: "83000000-0000-4000-8000-000000000098",
      action_key: "logistics.lookup",
      name: "Shipment lookup",
      kind: "HTTP_JSON",
      endpoint_url: "https://example.com/shipments",
      http_method: "GET",
      auth_scheme: "NONE",
      secret_reference: null,
      headers: {},
      response_mapping: {},
      timeout_ms: 5_000,
      max_response_bytes: 262_144,
      state: "ACTIVE",
      revision: 1,
      active_action_revision: 1,
      qualification_supported: true,
      capabilities: { retry_semantics: "REPLAY_SAFE" },
    };
    let statusChecks = 0;
    await page.route("**/api/bot-flows/actions/catalog?*", async (route) =>
      route.fulfill({ json: { items: [action], next_cursor: null } }),
    );
    await page.route(
      "**/api/bot-flows/actions/logistics.lookup",
      async (route) => route.fulfill({ json: action }),
    );
    await page.route(
      "**/api/bot-flows/actions/logistics.lookup/revisions",
      async (route) => route.fulfill({ json: [{ ...action, active: true }] }),
    );
    await page.route(
      "**/api/bot-flows/actions/*/qualifications",
      async (route) => {
        await route.fulfill({
          json: {
            qualificationId: "qualification-after-thirty",
            state: "QUEUED",
            outcome: null,
          },
        });
      },
    );
    await page.route(
      "**/api/bot-flows/actions/*/qualifications/*",
      async (route) => {
        statusChecks += 1;
        await route.fulfill({
          json:
            statusChecks > 30
              ? {
                  qualificationId: "qualification-after-thirty",
                  state: "SUCCEEDED",
                  outcome: "SUCCESS",
                }
              : {
                  qualificationId: "qualification-after-thirty",
                  state: "RUNNING",
                  outcome: null,
                },
        });
      },
    );

    await open(page, "plugins");
    await page.getByRole("button", { name: "Configure action" }).click();
    const form = page.locator(".bot-action-form");
    await form.getByRole("button", { name: "Run check" }).click();
    await expect(form.getByRole("button", { name: "Running…" })).toBeDisabled();
    for (let second = 0; second < 32 && statusChecks <= 30; second += 1) {
      const previousChecks = statusChecks;
      await page.clock.runFor(1_000);
      await expect.poll(() => statusChecks).toBeGreaterThan(previousChecks);
    }
    await expect(
      form.getByText("The action completed successfully.", { exact: true }),
    ).toBeVisible();
    expect(statusChecks).toBeGreaterThan(30);
    await expectAxeClean(page);
  },
);

registerRoutingBotActionJourneys("en", role, open, expectPathFailure);
registerSliceSixJourneys("en", role, open, expectPathFailure);

// Issue 1531. Imported and registered last so no browserApplicability site in this file moves.
import { nativeRoutingEditorFocusJourney } from "./native-routing-sync.fixture";

test("queue defaults editor keeps keyboard focus when it opens, cancels and saves", async ({
  page,
}) => {
  await nativeRoutingEditorFocusJourney(page, "en", role, expectPathFailure);
});
