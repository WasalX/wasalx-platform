import { navigateToView } from "./shell";
import { waitForTenantView } from "./tenant-view-ready";
import { expectAxeClean } from "../helpers/axe";
import {
  registerConnectionRecoveryJourneys,
  registerConnectionTabletJourneys,
} from "./connection-recovery.fixture";
import { registerConnectionAccessJourneys } from "./connection-access.fixture";
import { registerConnectionDetailStateJourneys } from "./connection-detail-states.fixture";
import { registerConnectionFieldErrorJourneys } from "./connection-field-errors.fixture";
import { registerConnectionFormJourneys } from "./connection-forms.fixture";
import { registerConnectionNotFoundJourneys } from "./connection-not-found.fixture";
import { registerConnectNumberStepTwoJourneys } from "./connect-number-step-2.fixture";
import {
  expectNetworkFailure,
  expectPathFailure,
  installApplicationHooks,
  navigationLink,
  open,
  role,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();

test("data-service connections remain truthful, recoverable, and draft-safe", async ({
  page,
}, testInfo) => {
  const canWrite = ["tenant_owner", "tenant_admin"].includes(role);
  const pendingKey = "wasalx:pending-data-connection";
  const connectedId = "87000000-0000-4000-8000-000000000010";
  let listRequests = 0;
  const integrations: Array<Record<string, unknown>> = canWrite
    ? [
        {
          id: connectedId,
          provider: "NOTION",
          display_name: "مستودع Northstar",
          binding_reference: "secret://configured",
          state: "CONNECTED",
          revision: 2,
        },
        {
          id: "87000000-0000-4000-8000-000000000011",
          provider: "NOTION",
          display_name: "Finance review",
          binding_reference: null,
          state: "CONNECTING",
          revision: 1,
        },
        {
          id: "87000000-0000-4000-8000-000000000012",
          provider: "NOTION",
          display_name: "Archived workspace",
          binding_reference: null,
          state: "REVOKED",
          revision: 1,
        },
      ]
    : [];
  await page.route("**/api/client-routing/integrations", async (route) => {
    listRequests += 1;
    await route.fulfill({ json: integrations });
  });
  if (canWrite) {
    await page.addInitScript(
      ({ key, id }) => window.sessionStorage.setItem(key, id),
      { key: pendingKey, id: connectedId },
    );
  }
  await page.goto(
    canWrite
      ? "/app?view=connections&routingIntegration=refresh"
      : "/app?view=connections",
  );
  const workspace = await waitForTenantView(page, "connections");
  const connections = workspace.getByRole("region", {
    name: "Data services",
    exact: true,
  });
  await expect(
    connections.getByRole("heading", { level: 2, name: "Data services" }),
  ).toBeVisible();

  if (canWrite) {
    await expect(connections.locator("ul.data-connection-list")).toBeVisible();
    await expect(
      connections.getByText(
        "Notion is connected. You can use it in Actions and Customers.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page).not.toHaveURL(/routingIntegration/u);
    await expect(
      connections.getByText("Connecting", { exact: true }),
    ).toBeVisible();
    await expect(
      connections.getByText("Revoked", { exact: true }),
    ).toBeVisible();
    await expect(
      connections.locator(".data-connection-list bdi").first(),
    ).toHaveText("مستودع Northstar");
    await expect(
      connections.getByRole("button", {
        name: "Connect again: Finance review",
      }),
    ).toBeVisible();
  } else {
    await expect(
      connections.getByText(
        "No data services yet. Ask an administrator to connect one.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      connections.getByText("Read only", { exact: true }),
    ).toBeVisible();
    await expect(
      connections.getByRole("button", { name: "Connect Notion" }),
    ).toHaveCount(0);
    await expect(
      connections.getByRole("button", { name: /^Connect again: /u }),
    ).toHaveCount(0);
  }

  if (canWrite) {
    const zohoId = "87000000-0000-4000-8000-000000000014";
    await page.route(
      "**/api/client-routing/integrations/credential",
      async (route) => {
        const input = route.request().postDataJSON() as Record<string, unknown>;
        expect(input.provider).toBe("ZOHO");
        expect(input.authScheme).toBe("BEARER");
        expect(input).not.toHaveProperty("secretReference");
        integrations.push({
          id: zohoId,
          provider: "ZOHO",
          display_name: String(input.displayName),
          auth_scheme: "BEARER",
          binding_reference: "secret://configured/zoho",
          state: "CONNECTED",
          revision: 2,
          source_id: null,
        });
        await route.fulfill({
          status: 201,
          json: {
            integrationId: zohoId,
            provider: "ZOHO",
            displayName: input.displayName,
            authScheme: "BEARER",
            bindingReference: "secret://configured/zoho",
            revision: 2,
            duplicate: false,
          },
        });
      },
    );
    await connections.getByRole("button", { name: "Add Zoho" }).click();
    await expect(
      connections.getByRole("heading", { name: "Connect Zoho" }),
    ).toBeVisible();
    await connections.getByLabel("Name").fill("Operations CRM");
    const token = connections.getByLabel("Access key");
    await expect(token).toHaveAttribute("type", "password");
    await expect(token).toHaveAttribute("autocomplete", "new-password");
    await token.fill("fixture-zoho-token-value");
    await connections.getByRole("button", { name: "Save service" }).click();
    await expect(
      connections.getByText(
        "Service connected. Choose it by name in a customer list.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      connections.getByText("Operations CRM", { exact: true }),
    ).toBeVisible();
    await expect(
      connections.getByText(
        "Use this service in a customer list and publish it before you test.",
        { exact: true },
      ),
    ).toBeVisible();
  }

  const requestsBeforeRefresh = listRequests;
  await connections.getByRole("button", { name: "Refresh status" }).click();
  await expect.poll(() => listRequests).toBeGreaterThan(requestsBeforeRefresh);

  if (canWrite) {
    await page.route(
      "**/api/client-routing/integrations/notion/start",
      async (route) => {
        await route.fulfill({
          json: {
            authorizationUrl: "/app?view=connections&routingIntegration=failed",
            integrationId: "87000000-0000-4000-8000-000000000013",
          },
        });
      },
    );
    await connections
      .getByRole("button", { name: "Connect again: Finance review" })
      .click();
    await expect(
      connections.getByText(
        "The connection did not finish. Review its status below, then start again.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page).not.toHaveURL(/routingIntegration/u);
    expect(
      await page.evaluate(
        (key) => window.sessionStorage.getItem(key),
        pendingKey,
      ),
    ).toBeNull();
  }

  if (testInfo.project.name === "mobile-390") {
    await page.locator("html").evaluate((element) => {
      element.style.fontSize = "200%";
    });
    const overflow = await connections.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    );
    expect(
      overflow,
      "data services must remain bounded at narrow 200% zoom",
    ).toBeLessThanOrEqual(1);
  }
  await expectAxeClean(page);
});

test("WAHA group messaging policy follows settings permissions and preserves retry intent", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop");
  let reads = 0;
  const mutationKeys: string[] = [];
  let patchAttempts = 0;
  const policy = {
    connection_id: "12000000-0000-4000-8000-000000000001",
    enabled: true,
    inbound_response_only: true,
    allow_human_group_workspace_initiation: false,
    response_window_seconds: 86_400,
    connection_capacity: 3,
    connection_refill_tokens: 1,
    connection_refill_seconds: 30,
    number_capacity: 5,
    number_refill_tokens: 1,
    number_refill_seconds: 30,
    minimum_spacing_seconds: 5,
    version: 1,
  };
  await page.route("**/api/waha-outbound-safety", async (route) => {
    if (route.request().method() === "GET") {
      reads += 1;
      await route.fulfill({ json: { policies: [policy] } });
      return;
    }
    patchAttempts += 1;
    mutationKeys.push(route.request().headers()["idempotency-key"] ?? "");
    if (patchAttempts === 1) {
      await route.fulfill({
        status: 503,
        json: { error: "Policy update could not be confirmed." },
      });
      return;
    }
    const input = route.request().postDataJSON() as {
      allowHumanGroupWorkspaceInitiation: boolean;
    };
    await route.fulfill({
      json: {
        ...policy,
        allow_human_group_workspace_initiation:
          input.allowHumanGroupWorkspaceInitiation,
        version: 2,
      },
    });
  });
  if (role === "tenant_owner")
    expectNetworkFailure(page, /\/api\/waha-outbound-safety$/u);

  await open(page, "connections");
  await page
    .getByRole("button", { name: "Operations line, open details" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Number details" });
  const policyRegion = dialog.getByRole("region", {
    name: "Messages to groups",
  });

  if (role === "agent") {
    await expect(policyRegion).toHaveCount(0);
    expect(reads).toBe(0);
    return;
  }

  await expect(policyRegion).toBeVisible();
  const toggle = policyRegion.getByRole("button", {
    name: "Agents can start messages in groups",
  });
  if (role !== "tenant_owner") {
    await expect(toggle).toBeDisabled();
    await expect(policyRegion).toContainText(
      "You can see this setting but not change it.",
    );
    expect(patchAttempts).toBe(0);
    return;
  }

  await toggle.click();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const reason = policyRegion.getByLabel("Reason for this change");
  await page.keyboard.press("Tab");
  await expect(reason).toBeFocused();
  await reason.fill("Approved group operations");
  await policyRegion.getByRole("button", { name: "Save", exact: true }).click();
  await expect(policyRegion.getByRole("alert")).toContainText(
    "This service is temporarily unavailable.",
  );
  await policyRegion.getByRole("button", { name: "Save", exact: true }).click();
  await expect(policyRegion.getByRole("status")).toContainText("Saved.");
  await expect(toggle).toBeFocused();
  expect(mutationKeys).toHaveLength(2);
  expect(mutationKeys[0]).toBeTruthy();
  expect(mutationKeys[1]).toBe(mutationKeys[0]);
});

(["tenant_owner", "tenant_admin"].includes(role) ? test : test.skip)(
  "the newest data-service refresh wins when an older refresh is still running",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    let requestCount = 0;
    let releaseSlowResponse: () => void = () => {};
    const slowResponse = new Promise<void>((resolve) => {
      releaseSlowResponse = resolve;
    });
    let markSlowStarted: () => void = () => {};
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    await page.route("**/api/client-routing/integrations", async (route) => {
      requestCount += 1;
      if (requestCount === 2) {
        markSlowStarted();
        await slowResponse;
        await route
          .fulfill({
            json: [
              {
                id: "87000000-0000-4000-8000-000000000021",
                provider: "NOTION",
                display_name: "Stale workspace",
                binding_reference: "secret://configured",
                state: "CONNECTED",
                revision: 1,
              },
            ],
          })
          .catch(() => undefined);
        return;
      }
      const displayName =
        requestCount >= 3 ? "Newest workspace" : "Initial workspace";
      await route.fulfill({
        json: [
          {
            id: "87000000-0000-4000-8000-000000000020",
            provider: "NOTION",
            display_name: displayName,
            binding_reference: "secret://configured",
            state: "CONNECTED",
            revision: requestCount,
          },
        ],
      });
    });
    await open(page, "connections");
    await expect(
      page.getByText("Initial workspace", { exact: true }),
    ).toBeVisible();

    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await slowStarted;
    await page.getByRole("button", { name: "Refresh status" }).click();
    await expect(
      page.getByText("Newest workspace", { exact: true }),
    ).toBeVisible();
    releaseSlowResponse();
    await expect.poll(() => requestCount).toBeGreaterThanOrEqual(3);
    await expect(
      page.getByText("Stale workspace", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Newest workspace", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Connection status could not be refreshed. Try again.", {
        exact: true,
      }),
    ).toHaveCount(0);
    await expectAxeClean(page);
  },
);

(["tenant_owner", "tenant_admin"].includes(role) ? test : test.skip)(
  "mobile configurators retain a bounded accessible connection action",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-390");
    await open(page);
    await navigateToView(page, "connections");
    await expect(
      page.getByRole("heading", { level: 1, name: "Channels" }),
    ).toBeVisible();

    await expect(
      page
        .locator("#primary-navigation")
        .locator("..")
        .getByRole("button", { name: "Connect a number" }),
    ).toHaveCount(0);

    const opener = page.getByRole("button", {
      name: "Connect a number",
      exact: true,
    });
    await expect(opener).toBeVisible();
    await expect(opener).toHaveAttribute("title", "Connect a number");
    await expect(opener.locator(".connect-number-action-label")).toBeVisible();
    const geometry = await opener.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        viewport: window.innerWidth,
        root: document.documentElement.scrollWidth,
        left: bounds.left,
        right: bounds.right,
        width: bounds.width,
        height: bounds.height,
      };
    });
    expect(geometry.root).toBeLessThanOrEqual(geometry.viewport);
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
    expect(geometry.width).toBeGreaterThanOrEqual(44);
    expect(geometry.height).toBeGreaterThanOrEqual(44);

    await opener.click();
    const dialog = page.getByRole("dialog", {
      name: "Connect a WhatsApp number",
    });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", { name: "How do you use this number?" }),
    ).toBeFocused();
    await expectAxeClean(page);
    await dialog.getByRole("button", { name: "Channels" }).click();
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "an expired session replaces initial connection loading with sign-in recovery",
  async ({ page }) => {
    const detailPath =
      /\/api\/connections\/12000000-0000-4000-8000-000000000002$/u;
    expectNetworkFailure(page, detailPath);
    await page.route(detailPath, async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: "The portal session is invalid or expired",
        }),
      });
    });

    await open(page, "connections");
    await page
      .getByRole("button", { name: "Returns desk, open details" })
      .click();
    await expect(
      page.getByRole("heading", { name: "You were signed out" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Sign in again" }),
    ).toHaveAttribute("href", /\/auth\/login\?return_to=/u);
    await expect(
      page.getByRole("dialog", { name: "Number details" }),
    ).toHaveCount(0);
    await expect(page.getByText("Loading connection state…")).toHaveCount(0);
    await expectAxeClean(page);
  },
);

test("duplicate cleanup reconciles the connection list immediately on close", async ({
  page,
}, testInfo) => {
  await page.route(
    /\/api\/connections\/12000000-0000-4000-8000-000000000002$/u,
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "12000000-0000-4000-8000-000000000002",
          name: "Returns desk",
          phone: "Pending verification",
          provider: "WAHA",
          engine: "GOWS",
          state: "REVOKED",
          group_count: 0,
          last_provider_event_at: new Date().toISOString(),
          action_reason:
            "This WhatsApp account is already connected in this workspace. The duplicate linked session was removed.",
          webhook_state: "REVOKED",
          latest_operation_type: "DISCONNECT",
          latest_operation_state: "SUCCEEDED",
          latest_operation_attempts: 1,
        }),
      });
    },
  );

  await open(page, "connections");
  const opener = page.getByRole("button", {
    name: "Returns desk, open details",
  });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Number details" });
  await expect(
    dialog.getByRole("heading", { name: "Duplicate number removed" }),
  ).toBeVisible();
  await expect(
    dialog.getByText("This is a duplicate. Use the number that already works."),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(
    page.getByRole("listitem").filter({
      hasText:
        /Returns desk.*Use the first one\. It still works\..*Disconnected/u,
    }),
  ).toBeVisible();
  await expect(navigationLink(page, "Channels").locator("em")).toHaveCount(0);
  // On a phone the Channels page gives its own button the bell's place; Home keeps the bell.
  if (testInfo.project.name === "mobile-390")
    await navigateToView(page, "overview");
  await page.getByRole("button", { name: /^\d+ notifications?$/u }).click();
  const notifications = page.getByRole("region", {
    name: "Notifications",
  });
  await expect(notifications).not.toContainText("Returns desk");
  await notifications
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await expect(notifications).toBeHidden();
  await expectAxeClean(page);
});

registerConnectionRecoveryJourneys("en", role, open, expectPathFailure);
registerConnectionAccessJourneys("en", role, expectPathFailure);
registerConnectionDetailStateJourneys("en", role, open);
registerConnectionTabletJourneys("en", role, open);
registerConnectionFieldErrorJourneys("en", role, open, expectPathFailure);
registerConnectionFormJourneys("en", role);
registerConnectionNotFoundJourneys("en", role, expectPathFailure);
registerConnectNumberStepTwoJourneys("en", role, open, expectPathFailure);
