import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import {
  connectionStateCaptureTitle,
  journeyCapturePath,
} from "./journey-captures.mjs";
import { expectTokenColor } from "./meta-signup.fixture";
import { setTheme } from "./shell";
import { tenantWorkspace, waitForTenantView } from "./tenant-view-ready";
import { captureViewport } from "./viewport-capture";

// Issues #1499 and #1520:
// - Each non-settled connection state leads with its single primary next action
//   in the first screen at desktop and 390 px, in EN and AR, with light/dark
//   captures.
// - On a revoked connection, the WAHA group-messaging switch and live-only Meta
//   sections are hidden (or shown read-only with a localized reason), reconnect
//   stays the one primary action, and when the section holding focus disappears
//   after disconnect, focus moves to the next-step heading, never document.body.
// Runs in the tenant_admin shard at desktop and 390 px in EN and AR.

const returnsConnectionId = "12000000-0000-4000-8000-000000000002";
const revokedMetaId = "12000000-0000-4000-8000-000000001520";

const stateOperation = (type: string, state: string) => ({
  latest_operation_id: "operation-state-header",
  latest_operation_type: type,
  latest_operation_state: state,
  latest_operation_attempts: 1,
  latest_operation_created_at: "2026-01-01T00:00:00.000Z",
});

const connectionStateScenarios = [
  {
    capture: "connection-state-revoked",
    title: "tenant.connection.guidance.revoked.title",
    action: "tenant.connections.connect",
    detail: {
      state: "REVOKED",
      provider_session_state: "STOPPED",
      provider_state: "STOPPED",
      ...stateOperation("DISCONNECT", "SUCCEEDED"),
    },
  },
  {
    capture: "connection-state-paused",
    title: "tenant.connection.guidance.paused.title",
    action: "tenant.connection.lifecycle.action.start",
    detail: {
      state: "PAUSED",
      provider_session_state: "STOPPED",
      provider_state: "STOPPED",
      ...stateOperation("PAUSE", "SUCCEEDED"),
    },
  },
  {
    capture: "connection-state-connecting",
    title: "tenant.connection.guidance.connecting.title",
    action: "tenant.connection.next.check",
    detail: {
      state: "CONNECTING",
      provider_session_state: "STARTING",
      provider_state: "STARTING",
      ...stateOperation("START", "RUNNING"),
    },
  },
  {
    capture: "connection-state-awaiting-auth",
    title: "tenant.connection.guidance.awaitingAuthorization.title",
    action: "tenant.connection.next.authorize",
    detail: {
      state: "AWAITING_AUTH",
      provider_session_state: "SCAN_QR_CODE",
      provider_state: "SCAN_QR_CODE",
      ...stateOperation("RESTART", "SUCCEEDED"),
    },
  },
  {
    capture: "connection-state-failed",
    title: "tenant.connection.guidance.failed.title",
    action: "tenant.connection.lifecycle.action.start",
    detail: {
      state: "FAILED",
      provider_session_state: "FAILED",
      provider_state: "FAILED",
      ...stateOperation("RESTART", "FAILED_TERMINAL"),
    },
  },
] as const;

export function registerConnectionDetailStateJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );

  async function expectFocusOn(page: Page, target: Locator) {
    await expect(target).toBeFocused();
    await expect(target).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          document.activeElement !== null &&
          document.activeElement !== document.body &&
          document.activeElement !== document.documentElement,
      ),
    ).toBe(true);
  }

  test("revoked Meta connection hides live-only sections, keeps reconnect primary, and focuses next-step heading after disconnect", async ({
    page,
  }) => {
    const start = Date.parse("2026-12-01T09:00:00.000Z");
    let revoked = false;
    let disconnects = 0;

    await page.route(`**/api/connections/${revokedMetaId}**`, async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === `/api/connections/${revokedMetaId}`) {
        await route.fulfill({
          json: {
            id: revokedMetaId,
            name: "Official Desk",
            phone_e164: "+12025550199",
            provider: "META",
            state: revoked ? "REVOKED" : "WORKING",
            provider_session_state: revoked ? "STOPPED" : "WORKING",
            provider_state: revoked ? "STOPPED" : "AVAILABLE",
            webhook_state: revoked ? "REVOKED" : "ACTIVE",
            meta_routing_configuration_ready: true,
            last_heartbeat_at: "2026-12-01T08:55:00.000Z",
            last_provider_event_at: "2026-12-01T08:55:00.000Z",
            last_processed_provider_message_at: "2026-12-01T08:55:00.000Z",
            disclosure_version: null,
            group_count: 0,
            latest_operation_type: revoked ? "DISCONNECT" : "PROVISION",
            latest_operation_state: "SUCCEEDED",
            latest_operation_attempts: 1,
          },
        });
        return;
      }
      if (path.endsWith("/disconnect")) {
        disconnects += 1;
        revoked = true;
        await route.fulfill({
          status: 202,
          json: { operation: { type: "DISCONNECT", state: "QUEUED" } },
        });
        return;
      }
      if (path.endsWith("/meta/routing")) {
        await route.fulfill({
          json: {
            connectionId: revokedMetaId,
            sessionId: "session-revoked-test",
            configurationVersion: 1,
            declared: false,
            fallback: "HOLD",
            readiness: "REVIEW_REQUIRED",
            observed: null,
          },
        });
        return;
      }
      if (path.endsWith("/meta/billing-diagnostic")) {
        await route.fulfill({
          json: { state: "IDLE", diagnostic: null },
        });
        return;
      }
      if (path.endsWith("/meta/billing-policy")) {
        await route.fulfill({
          json: {
            connectionId: revokedMetaId,
            mode: "CUSTOMER",
            state: "IDLE",
            managedAvailable: false,
          },
        });
        return;
      }
      if (path.endsWith("/meta/activation")) {
        await route.fulfill({
          json: {
            connectionId: revokedMetaId,
            applicable: true,
            readyToCheck: false,
            reason: "PAUSE_REQUIRED",
            contextVersion: null,
            operation: {
              id: "79000000-0000-4000-8000-000000001520",
              state: "SUCCEEDED",
              locallyActivated: true,
            },
            providerConfigurationReadback: false,
            conversationPermission: "SEPARATE_REQUIRED",
          },
        });
        return;
      }
      if (path.endsWith("/meta/number-release")) {
        await route.fulfill({
          json: {
            routeId: "79000000-0000-4000-8000-000000001521",
            phoneNumberId: "1234567890",
            disconnectOperationId: "79000000-0000-4000-8000-000000001522",
            releaseId: null,
            state: "REVOKED",
            reconnectRequiresNewConnection: true,
          },
        });
        return;
      }
      if (path.endsWith("/meta/capabilities")) {
        await route.fulfill({
          json: {
            eligible: false,
            state: "CONSENT_REQUIRED",
            evidence: "local_policy",
            checkedAt: "2026-12-01T08:55:00.000Z",
          },
        });
        return;
      }
      if (path.endsWith("/meta/coexistence")) {
        await route.fulfill({ json: null });
        return;
      }
      if (path.endsWith("/meta/account-transitions")) {
        await route.fulfill({
          json: { prepare: null, currentPlan: null },
        });
        return;
      }
      await route.fallback();
    });
    await page.route("**/api/message-templates**", (route) =>
      route.fulfill({
        json: { items: [], next_cursor: null, numbers: [] },
      }),
    );
    await page.route("**/api/inbox", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postDataJSON() as {
        operation?: string;
        input?: { connection_id?: string };
      } | null;
      if (
        body?.operation === "CONVERSATION_START_OPTIONS" &&
        body.input?.connection_id === revokedMetaId
      ) {
        await route.fulfill({
          json: {
            connection_id: revokedMetaId,
            templates_state: "READY",
            templates: [],
          },
        });
        return;
      }
      await route.fallback();
    });

    await page.clock.setFixedTime(new Date(start));
    await page.goto(`/app?view=connections&connection=${revokedMetaId}`);
    await waitForTenantView(page, "connections");
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Official Desk" }),
    ).toBeVisible();

    const disconnectOpen = dialog.getByRole("button", {
      name: t("tenant.connection.disconnect.open"),
      exact: true,
    });
    await pressWhenReady(disconnectOpen, "Enter");
    const confirmDialog = page.getByRole("dialog", {
      name: t("number.disconnect.title", { name: "Official Desk" }),
      exact: true,
    });
    await confirmDialog
      .getByRole("textbox")
      .fill(t("tenant.connection.disconnect.phrase"));
    await pressWhenReady(
      confirmDialog.getByRole("button", {
        name: t("tenant.connection.disconnect.confirm"),
        exact: true,
      }),
      "Enter",
    );

    await expect(confirmDialog).toHaveCount(0);
    await expect(disconnectOpen).toHaveCount(0);
    expect(disconnects).toBe(1);

    const nextStepHeading = dialog.getByRole("heading", {
      level: 3,
      name: t("tenant.connection.guidance.revoked.title"),
      exact: true,
    });
    await expectFocusOn(page, nextStepHeading);

    // Reconnect ("Connect a number") stays the one primary action on the page.
    const primaryButtons = dialog
      .locator(".button.primary")
      .filter({ visible: true });
    await expect(primaryButtons).toHaveCount(1);
    const reconnectPrimary = dialog.getByRole("button", {
      name: t("tenant.connections.connect"),
      exact: true,
    });
    await expect(reconnectPrimary).toBeVisible();
    await expect(reconnectPrimary).toBeInViewport({ ratio: 1 });
    await expect(primaryButtons.first()).toHaveText(
      t("tenant.connections.connect"),
    );

    // Live-only Meta sections are hidden on a revoked connection; saved access and
    // number release stay available without offering live-only controls.
    await dialog
      .getByRole("tab", { name: t("number.tab.account"), exact: true })
      .click();
    for (const section of [
      "routing",
      "payment",
      "groups",
      "phone-app",
      "move",
    ]) {
      await expect(
        dialog.locator(`[data-number-section="${section}"]`),
      ).toHaveCount(0);
    }
    for (const forbidden of [
      t("tenant.metaRouting.declare"),
      t("tenant.connection.payment.check"),
      t("tenant.connection.paymentPolicy.select"),
      t("tenant.connection.metaCredential.replace"),
      t("tenant.metaSignup.reconnect.open"),
      t("tenant.metaActivation.activate"),
      t("tenant.connection.lifecycle.action.sync"),
    ]) {
      await expect(
        dialog.getByRole("button", { name: forbidden, exact: true }),
      ).toHaveCount(0);
    }
    await expect(
      dialog.getByRole("checkbox", {
        name: t("tenant.setup.review.metaGroupsAccept"),
      }),
    ).toHaveCount(0);
    await expect(
      dialog
        .locator("[data-number-account]")
        .getByText(t("number.official.revokedNote"), { exact: true }),
    ).toBeVisible();

    // Templates tab keeps workspace templates read-only and hides live preparation.
    await dialog
      .getByRole("tab", { name: t("number.tab.templates"), exact: true })
      .click();
    await expect(
      dialog.getByRole("heading", {
        name: t("messageTemplates.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByText(t("messageTemplates.loading"), { exact: true }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("messageTemplates.new"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaTemplates.title"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog
        .locator("[data-number-templates]")
        .getByText(t("number.official.revokedNote"), { exact: true }),
    ).toBeVisible();

    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await expectAxeClean(page);

    // The one primary action opens Connect number.
    await reconnectPrimary.click();
    await expect(
      page.getByRole("dialog", {
        name: t("tenant.setup.ariaLabel"),
        exact: true,
      }),
    ).toBeVisible();

    // When a background refresh revokes a live connection while the disconnect
    // section holds focus, focus moves to the next-step heading, never body.
    revoked = false;
    await page.goto(`/app?view=connections&connection=${revokedMetaId}`);
    await waitForTenantView(page, "connections");
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Official Desk" }),
    ).toBeVisible();
    await expect(disconnectOpen).toBeVisible();
    await disconnectOpen.focus();
    await expectFocusOn(page, disconnectOpen);

    revoked = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(disconnectOpen).toHaveCount(0);
    await expectFocusOn(page, nextStepHeading);
  });

  for (const theme of ["dark", "light"] as const) {
    test(connectionStateCaptureTitle(theme), async ({ page }, testInfo) => {
      let current: (typeof connectionStateScenarios)[number] =
        connectionStateScenarios[0];
      let detailReads = 0;
      await page.route(
        `**/api/connections/${returnsConnectionId}`,
        async (route) => {
          detailReads += 1;
          const response = await route.fetch();
          await route.fulfill({
            response,
            json: {
              ...(await response.json()),
              engine: "GOWS",
              action_reason: null,
              onboarding_qr_ready_at: null,
              ...current.detail,
            },
          });
        },
      );
      await open(page, "connections");
      if (theme === "light") await setTheme(page, "light");
      const application = page.locator('[data-application-ready="true"]');
      await expect(application).toHaveCSS("color-scheme", theme);
      await expect(application).toHaveAttribute("data-locale", locale);

      const rowAction = tenantWorkspace(page).getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
        exact: true,
      });
      const dialog = page.getByRole("dialog", {
        name: t("tenant.connection.detailsLabel"),
        exact: true,
      });

      for (const scenario of connectionStateScenarios) {
        current = scenario;
        await rowAction.click();
        const banner = dialog.locator(".connection-detail-state");
        await expect(banner.locator("#connection-state-title")).toHaveText(
          t(scenario.title),
        );
        const primaryButtons = dialog
          .locator(".button.primary")
          .filter({ visible: true });
        await expect(primaryButtons).toHaveCount(1);
        const action = dialog.getByRole("button", {
          name: t(scenario.action),
          exact: true,
        });
        await expect(action).toBeInViewport({ ratio: 1 });
        await expectTokenColor(
          action,
          "backgroundColor",
          "--wx-color-accent-solid",
        );
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);

        await captureViewport(page, banner, [action], {
          path: journeyCapturePath(
            scenario.capture,
            testInfo.project.name,
            theme,
            locale,
          ),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });

        if (scenario.capture === "connection-state-revoked") {
          // #1499: a revoked linked-device connection hides its live group-messaging switch.
          await expect(
            dialog.getByRole("button", {
              name: t("tenant.connection.sendPolicy.initiationToggle"),
              exact: true,
            }),
          ).toHaveCount(0);
        } else if (scenario.capture === "connection-state-connecting") {
          const readsBefore = detailReads;
          await action.click();
          await expect.poll(() => detailReads).toBeGreaterThan(readsBefore);
        } else if (scenario.capture === "connection-state-awaiting-auth") {
          await action.click();
          await expectFocusOn(page, dialog.locator("#authorization-title"));
        }

        await dialog
          .getByRole("button", {
            name: t("shell.place.channels"),
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);
      }

      await expectAxeClean(page);
    });
  }
}
