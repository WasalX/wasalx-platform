import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { expect, test, type Page } from "@playwright/test";
import type { TeamAccessData } from "../../lib/control-plane-data";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { metaSignupJourney } from "./meta-signup.fixture";
import { verifyConnectionsProviderPickerForcedColors } from "./ui-regression.fixture";

const returnsId = "12000000-0000-4000-8000-000000000002";
const returnsPath = `/api/connections/${returnsId}`;

export function registerConnectionRecoveryJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_owner" && role !== "tenant_admin") return;
  const admin = role === "tenant_admin";
  const t = createTranslator(getMessages(locale));

  test("connection catalog reports durable provider readiness instead of an optimistic database state", async ({
    page,
  }) => {
    await page.route("**/api/dashboard", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        data: { connections: Array<Record<string, unknown>> };
      };
      const connection = body.data.connections.find(
        (row) => row.id === "12000000-0000-4000-8000-000000000001",
      );
      if (!connection)
        throw new Error("Operations connection fixture is missing");
      Object.assign(connection, {
        state: "WORKING",
        provider_session_state: "WORKING",
        provider_state: "STARTING",
        webhook_state: "ACTIVE",
        onboarding_working_at: null,
        last_heartbeat_at: new Date().toISOString(),
        last_provider_event_at: new Date().toISOString(),
      });
      await route.fulfill({ response, json: body });
    });
    await open(page, "connections");
    const refresh = page.waitForResponse((response) =>
      response.url().endsWith("/api/dashboard"),
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await refresh;
    const row = page
      .getByRole("listitem")
      .filter({ hasText: "Operations line" });
    await expect(row).toContainText(t("channels.state.connecting"));
    // A handful of numbers needs no filter, so nothing can hide this one.
    await expect(
      page.getByRole("combobox", {
        name: t("tenant.connections.filterState"),
        exact: true,
      }),
    ).toHaveCount(0);
    if (admin) {
      const { data } = await (await refresh).json();
      const saved = data.connections.find((entry: { name: string }) => entry.name === "Operations line");
      expect(saved).toMatchObject({
        state: "WORKING",
        provider_state: "STARTING",
        onboarding_working_at: null,
      });
    }
  });

  test("data-service privileged step-up returns to the originating Connections page", async ({
    page,
  }) => {
    const submitted: string[] = [];
    await page.route("**/api/client-routing/integrations", async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route(
      "**/api/client-routing/integrations/credential",
      async (route) => {
        expect(route.request().method()).toBe("POST");
        submitted.push(route.request().postDataJSON().displayName);
        expectFailure(page, "/api/client-routing/integrations/credential", 403);
        await route.fulfill({
          status: 403,
          json: { code: "REAUTHENTICATION_REQUIRED" },
        });
      },
    );

    await open(page, "connections");
    await page
      .getByRole("button", { name: t("routing.integrations.addZoho") })
      .click();
    await page
      .getByLabel(t("routing.integrations.connectionName"))
      .fill("Step-up CRM");
    await page
      .getByLabel(t("routing.integrations.accessToken"))
      .fill("fixture-step-up-token");
    await page
      .getByRole("button", { name: t("routing.integrations.saveCredential") })
      .click();

    const verify = page.getByRole("link", {
      name: t("routing.integrations.reauthenticate"),
    });
    await expect(verify).toBeVisible();
    await expect(verify).toHaveAttribute(
      "href",
      "/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dconnections",
    );
    expect(submitted).toEqual(["Step-up CRM"]);
    await expect(page.getByLabel(t("routing.integrations.connectionName"))).toHaveValue("Step-up CRM");
    const saved = await page.evaluate(async () => {
      const response = await fetch("/api/client-routing/integrations", { cache: "no-store" });
      return { status: response.status, integrations: await response.json() };
    });
    expect(saved).toEqual({ status: 200, integrations: [] });
  });

  test("owner onboarding is keyboard-contained and recovers an idempotent failed request", async ({
    page,
  }, testInfo) => {
    await open(page, "connections");
    const connectionName = `QA recovery ${locale} ${testInfo.project.name}`;
    const opener = page.getByRole("button", {
      name: t("tenant.connections.connect"),
      exact: true,
    });
    await opener.click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.setup.ariaLabel"),
    });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        name: t("channels.connect.question"),
      }),
    ).toBeFocused();
    await expectAxeClean(page);

    // The page holds the focus: the way back is first and the name is last.
    const lastField = dialog.getByLabel(t("tenant.setup.name.label"));
    await dialog
      .getByRole("button", { name: t("shell.place.channels") })
      .focus();
    await page.keyboard.press("Shift+Tab");
    await expect(lastField).toBeFocused();
    await lastField.focus();
    await page.keyboard.press("Tab");
    await expect(
      dialog.getByRole("button", { name: t("shell.place.channels") }),
    ).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(lastField).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();

    const keys: string[] = [];
    let holdDashboard = false;
    let releaseDashboard = () => {};
    let markDashboardPending = () => {};
    const dashboardRelease = new Promise<void>((resolve) => {
      releaseDashboard = resolve;
    });
    const dashboardPending = new Promise<void>((resolve) => {
      markDashboardPending = () => resolve();
    });
    await page.route("**/api/dashboard", async (route) => {
      if (!holdDashboard) {
        await route.continue();
        return;
      }
      markDashboardPending();
      await dashboardRelease;
      await route.continue();
    });
    await page.route("**/api/connections", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length === 1) {
        expectFailure(page, "/api/connections", 503);
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: "The fixture worker is temporarily unavailable.",
          }),
        });
        return;
      }
      await route.continue();
    });

    await opener.click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(t("tenant.setup.name.label")).fill(connectionName);
    await dialog
      .getByText(t("tenant.setup.providers.linkedTitle"), { exact: true })
      .click();
    await dialog.getByLabel(t("tenant.setup.review.accept")).check();
    await dialog
      .getByRole("button", { name: t("tenant.setup.actions.start") })
      .click();
    await expect(dialog.getByRole("alert")).toContainText(
      t("common.errors.unavailable"),
    );
    holdDashboard = true;
    await dialog
      .getByRole("button", { name: t("tenant.setup.actions.start") })
      .click();
    await expect(
      dialog.getByRole("heading", { name: t("channels.link.title") }),
    ).toBeVisible();
    expect(keys).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/u), keys[0]]);
    await dashboardPending;
    const viewConnection = dialog.getByRole("button", {
      name: t("tenant.setup.actions.view"),
    });
    const details = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    try {
      if (admin) {
        const response = await page.request.get("/api/connections");
        expect(response.ok()).toBe(true);
        const { data } = await response.json();
        const saved = data.filter((entry: { name: string }) => entry.name === connectionName);
        expect(saved).toEqual([expect.objectContaining({
          provider: "WAHA",
          state: "PROVISIONING",
          latest_operation_type: "PROVISION",
          latest_operation_state: "QUEUED",
        })]);
        const audit = await page.request.get("/api/audit");
        expect(audit.ok()).toBe(true);
        const rows = await audit.json();
        expect(rows.filter((entry: { action: string; target: string }) =>
          entry.action === "connection.created" && entry.target === saved[0].id,
        )).toHaveLength(1);
      }
      await expect(viewConnection).toBeEnabled();
      await viewConnection.click();
      await expect(
        details.getByRole("heading", { name: connectionName }),
      ).toBeVisible();
    } finally {
      releaseDashboard();
    }
    await details
      .getByRole("button", { name: t("shell.place.channels") })
      .click();
  });

  test("QR freshness is timed, expired safely, and hidden when the portal session expires", async ({
    page,
  }) => {
    const detailPath = `**${returnsPath}`;
    const qrPath = `**${returnsPath}/auth/qr`;
    const scanCompletePath = `**${returnsPath}/auth/scan-complete`;
    const now = Date.now();
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let qrRequest = 0;
    let scanRecorded = false;
    await page.route(detailPath, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: returnsId,
          name: "Returns desk",
          phone: "12025550101",
          provider: "WAHA",
          state: "AWAITING_AUTH",
          group_count: 2,
          last_heartbeat_at: new Date(now).toISOString(),
          last_provider_event_at: new Date(now).toISOString(),
          provider_session_state: "AWAITING_AUTH",
          provider_state: "SCAN_QR_CODE",
          worker_id: "wasalx-local-gows",
          webhook_state: "ACTIVE",
          latest_operation_id: "operation-ready",
          latest_operation_type: "RESTART",
          latest_operation_state: "SUCCEEDED",
          latest_operation_attempts: 1,
          latest_operation_created_at: new Date(now).toISOString(),
          onboarding_qr_ready_at: new Date(now).toISOString(),
          onboarding_authorization_method: "QR",
          onboarding_scan_acknowledged_at: scanRecorded
            ? new Date().toISOString()
            : null,
          onboarding_scan_completed_at: null,
        }),
      });
    });
    await page.route(scanCompletePath, async (route) => {
      scanRecorded = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          recordedAt: new Date().toISOString(),
          acknowledgedAt: new Date().toISOString(),
          providerWorkingAt: null,
          timingEligible: false,
          lateAcknowledgement: false,
          duplicate: false,
        }),
      });
    });
    await page.route(qrPath, async (route) => {
      qrRequest += 1;
      if (qrRequest >= 4) {
        expectFailure(page, `${returnsPath}/auth/qr`, 401);
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "Sign in is required" }),
        });
        return;
      }
      const expired = qrRequest === 2;
      // Anchor freshness to the intercepted provider response, not test startup:
      // a cold fixture compiler can legitimately consume tens of seconds first.
      const responseNow = Date.now();
      const issuedAt = new Date(
        expired ? responseNow - 25_000 : responseNow,
      ).toISOString();
      const expiresAt = new Date(
        expired ? responseNow - 5_000 : responseNow + 60_000,
      ).toISOString();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          imageDataUrl: expired ? null : `data:image/png;base64,${png}`,
          providerState: "SCAN_QR_CODE",
          issuedAt,
          expiresAt,
          sequence: 2,
          expired,
        }),
      });
    });

    await open(page, "connections");
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
    });
    await expect(
      dialog.getByRole("heading", { name: "Returns desk" }),
    ).toBeVisible();
    await expect(
      dialog.getByText(t("tenant.connection.health.lastConnection"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("img", {
        name: t("tenant.connection.authorization.qr.alt"),
      }),
    ).toBeVisible();
    const expandQr = dialog.getByRole("button", {
      name: t("tenant.connection.authorization.qr.expand"),
    });
    await expect(expandQr).toHaveAttribute("aria-expanded", "false");
    await expandQr.click();
    const reduceQr = dialog.getByRole("button", {
      name: t("tenant.connection.authorization.qr.reduce"),
    });
    await expect(reduceQr).toHaveAttribute("aria-expanded", "true");
    await reduceQr.click();
    expect(qrRequest).toBe(1);
    await expect(
      dialog.getByText(
        t("tenant.connection.authorization.qr.sequence", {
          current: formatNumber(2, locale),
          total: formatNumber(6, locale),
        }),
      ),
    ).toBeVisible();
    const countdown = dialog.locator(".connection-detail-qr time");
    await expect(countdown).toContainText(
      t("tenant.connection.authorization.qr.validFor", { duration: "" }).trim(),
    );
    await expect(countdown).toContainText(/\p{Nd}+:\p{Nd}{2}/u);
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.scan.finished"),
      })
      .click();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.connection.authorization.scan.acknowledged"),
      }),
    ).toBeDisabled();

    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.qr.refresh"),
      })
      .click();
    await expect(
      dialog.getByText(t("tenant.connection.authorization.qr.expiredTitle"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("img", {
        name: t("tenant.connection.authorization.qr.alt"),
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.connection.authorization.qr.restart"),
      }),
    ).toBeVisible();
    await expectAxeClean(page);

    // Background refresh must update the existing QR notice, not retain the
    // prior expired/not-ready message alongside a fresh provider QR.
    const [refreshNotice] = t(
      "tenant.connection.authorization.qr.refreshed",
    ).split("{expiresAt}");
    await expect(dialog.getByText(refreshNotice.trim())).toBeVisible();
    await expect(
      dialog.getByText(t("tenant.connection.authorization.qr.notReady")),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("img", {
        name: t("tenant.connection.authorization.qr.alt"),
      }),
    ).toBeVisible();
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.qr.refresh"),
      })
      .click();
    // A 401 must erase the image and surface sign-in recovery.
    await expect(
      page.getByRole("heading", { name: t("tenant.session.expiredTitle") }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: t("tenant.session.signIn") }),
    ).toHaveAttribute("href", /\/auth\/login\?return_to=/u);
    await expect(dialog).toHaveCount(0);
    if (admin) {
      expect(await readSimulatedConnection(page, returnsPath)).toMatchObject({
        state: "AWAITING_AUTH",
        onboarding_scan_acknowledged_at: expect.any(String),
        onboarding_scan_completed_at: null,
      });
    }
  });

  test("connection lifecycle polling reconciles stale provider health and surfaces QR automatically", async ({
    page,
  }) => {
    const now = "2026-11-29T00:30:00.000Z";
    await page.clock.install({ time: Date.parse(now) - 60_000 });
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let detailRequests = 0;
    let qrRequests = 0;
    let releaseSlowDetail = () => {};
    const slowDetail = new Promise<void>((resolve) => {
      releaseSlowDetail = resolve;
    });
    await page.route(`**${returnsPath}`, async (route) => {
      detailRequests += 1;
      const authorizationReady = detailRequests >= 2;
      if (!authorizationReady) await slowDetail;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: returnsId,
          name: "Returns desk",
          provider: "WAHA",
          engine: "GOWS",
          state: authorizationReady ? "AWAITING_AUTH" : "CONNECTING",
          provider_session_state: authorizationReady
            ? "AWAITING_AUTH"
            : "FAILED",
          provider_state: authorizationReady ? "SCAN_QR_CODE" : "FAILED",
          group_count: 0,
          webhook_state: "ACTIVE",
          latest_operation_type: "RESTART",
          latest_operation_state: authorizationReady ? "SUCCEEDED" : "RUNNING",
          onboarding_qr_ready_at: authorizationReady ? now : null,
          onboarding_authorization_method: authorizationReady ? "QR" : null,
        }),
      });
      if (authorizationReady) releaseSlowDetail();
    });
    await page.route(`**${returnsPath}/auth/qr`, async (route) => {
      qrRequests += 1;
      if (qrRequests === 1) {
        expectFailure(page, `${returnsPath}/auth/qr`, 503);
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary QR failure" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          imageDataUrl: `data:image/png;base64,${png}`,
          providerState: "SCAN_QR_CODE",
          issuedAt: now,
          expiresAt: new Date(Date.parse(now) + 60_000).toISOString(),
          sequence: 1,
          expired: false,
        }),
      });
    });

    await open(page, "connections");
    await page.clock.pauseAt(now);
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
    });
    await expect
      .poll(async () => {
        // Let the lazy dialog finish its Suspense retry while the clock is paused.
        await page.clock.runFor(300);
        return dialog.isVisible();
      }, { message: "Connection details should open" })
      .toBe(true);
    await expect(
      dialog.getByText(t("tenant.status.needsAttention"), { exact: true }),
    ).toHaveCount(0);

    // Run the two-second detail poll and the animation frame that dispatches it.
    await page.clock.runFor(2_032);
    // The first QR response must be handled before advancing its retry timer.
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.actions.retrySameRequest"),
        exact: true,
      }),
    ).toBeEnabled();
    await page.clock.runFor(2_000);

    await expect(
      dialog.getByRole("img", {
        name: t("tenant.connection.authorization.qr.alt"),
      }),
    ).toBeVisible({ timeout: 8_000 });
    expect(detailRequests).toBeGreaterThanOrEqual(2);
    expect(qrRequests).toBe(2);
    expect(await readSimulatedConnection(page, returnsPath)).toMatchObject({
      state: "AWAITING_AUTH",
      provider_state: "SCAN_QR_CODE",
      latest_operation_state: "SUCCEEDED",
    });
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.connection.guidance.connecting.title"),
      }),
    ).toHaveCount(0);
    await page.clock.resume();
    await expectAxeClean(page);
  });

  test("a working WhatsApp connection still accepts a late scan acknowledgement", async ({
    page,
  }) => {
    const now = new Date();
    const workingAt = new Date(now.getTime() - 30_000).toISOString();
    let acknowledgedAt: string | null = null;
    await page.route(`**${returnsPath}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: returnsId,
          name: "Returns desk",
          phone: "12025550101",
          provider: "WAHA",
          state: "WORKING",
          group_count: 2,
          last_heartbeat_at: now.toISOString(),
          last_provider_event_at: workingAt,
          provider_session_state: "WORKING",
          provider_state: "WORKING",
          worker_id: "wasalx-local-gows",
          worker_ready: true,
          webhook_state: "ACTIVE",
          onboarding_qr_ready_at: new Date(
            now.getTime() - 90_000,
          ).toISOString(),
          onboarding_authorization_method: "QR",
          onboarding_scan_acknowledged_at: acknowledgedAt,
          onboarding_scan_completed_at: null,
          onboarding_working_at: workingAt,
          onboarding_timing_eligible: false,
          onboarding_late_acknowledgement: Boolean(acknowledgedAt),
        }),
      });
    });
    await page.route(`**${returnsPath}/auth/scan-complete`, async (route) => {
      acknowledgedAt = new Date().toISOString();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          recordedAt: acknowledgedAt,
          acknowledgedAt,
          scanCompletedAt: null,
          providerWorkingAt: workingAt,
          timingEligible: false,
          lateAcknowledgement: true,
          duplicate: false,
        }),
      });
    });

    await open(page, "connections");
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
    });
    await expect(dialog.locator("#connection-state-title")).toHaveText(
      t("tenant.connection.guidance.working.title"),
    );
    await expect(dialog.locator("#connection-state-title")).toBeVisible();
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.scan.finished"),
      })
      .click();
    await expect(
      dialog.getByText(t("tenant.connection.authorization.scan.connected")),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.connection.authorization.scan.finished"),
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByText(t("tenant.connection.authorization.scan.recorded")),
    ).toBeVisible();
    if (admin) {
      expect(await readSimulatedConnection(page, returnsPath)).toMatchObject({
        state: "WORKING",
        onboarding_scan_acknowledged_at: expect.any(String),
        onboarding_scan_completed_at: null,
        onboarding_late_acknowledgement: true,
        onboarding_timing_eligible: false,
      });
    }
    await expectAxeClean(page);
  });

  test("a pairing-code connection never asks for QR scan acknowledgement", async ({
    page,
  }) => {
    const now = new Date().toISOString();
    await page.route(`**${returnsPath}`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: returnsId,
          name: "Returns desk",
          provider: "WAHA",
          state: "WORKING",
          provider_session_state: "WORKING",
          provider_state: "WORKING",
          worker_ready: true,
          last_heartbeat_at: now,
          onboarding_qr_ready_at: now,
          onboarding_authorization_method: "PAIRING_CODE",
          onboarding_scan_acknowledged_at: null,
          onboarding_scan_completed_at: null,
          onboarding_working_at: now,
          group_count: 0,
          webhook_state: "ACTIVE",
        }),
      }),
    );
    await open(page, "connections");
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
    });
    await expect(dialog.locator("#connection-state-title")).toHaveText(
      t("tenant.connection.guidance.working.title"),
    );
    await expect(dialog.locator("#connection-state-title")).toBeVisible();
    await expect(
      dialog.getByText(t("tenant.connection.authorization.title")),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.connection.authorization.scan.finished"),
      }),
    ).toHaveCount(0);
    if (admin) {
      expect(await readSimulatedConnection(page, returnsPath)).toMatchObject({
        state: "WORKING",
        onboarding_authorization_method: "PAIRING_CODE",
        onboarding_scan_acknowledged_at: null,
      });
    }
    await expectAxeClean(page);
  });

  // Run this role-neutral authorization-feedback regression in tenant_admin
  // (desktop and 390 px, EN and AR) because owner shards have no unmeasured spare.
  if (admin) {
    test("transient QR and pairing feedback disappears after the connection starts", async ({
      page,
    }) => {
      let state = "AWAITING_AUTH";
      let providerState = "SCAN_QR_CODE";
      let authorizationMethod = "QR";
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const now = new Date().toISOString();
      const pairingCode = "ABCD-1234";

      await page.route(`**${returnsPath}`, async (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: returnsId,
            name: "Returns desk",
            phone: "12025550101",
            provider: "WAHA",
            state,
            provider_session_state: providerState,
            provider_state: providerState,
            worker_ready: state === "WORKING",
            last_heartbeat_at: now,
            last_provider_event_at: now,
            onboarding_qr_ready_at: authorizationMethod === "QR" ? now : null,
            onboarding_authorization_method: authorizationMethod,
            onboarding_scan_acknowledged_at: null,
            onboarding_scan_completed_at: null,
            onboarding_working_at: state === "WORKING" ? now : null,
            group_count: 0,
            webhook_state: "ACTIVE",
            latest_operation_type: "RESTART",
            latest_operation_state: "SUCCEEDED",
          }),
        }),
      );
      await page.route(`**${returnsPath}/auth/qr`, (route) =>
        route.fulfill({
          json: {
            imageDataUrl: `data:image/png;base64,${png}`,
            providerState: "SCAN_QR_CODE",
            issuedAt: now,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            sequence: 1,
            expired: false,
          },
        }),
      );
      await page.route(`**${returnsPath}/auth/pairing-code`, (route) =>
        route.fulfill({ json: { code: pairingCode } }),
      );

      await open(page, "connections");
      await page
        .getByRole("button", {
          name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
        })
        .click();
      const dialog = page.getByRole("dialog", {
        name: t("tenant.connection.detailsLabel"),
      });
      await expect(
        dialog.getByRole("img", {
          name: t("tenant.connection.authorization.qr.alt"),
        }),
      ).toBeVisible();
      await expect(
        dialog.locator(".connection-detail-auth-feedback"),
      ).toHaveCount(1);

      state = "CONNECTING";
      providerState = "STARTING";
      const connectingRefresh = page.waitForResponse(
        (response) => new URL(response.url()).pathname === returnsPath,
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await connectingRefresh;
      await expect(
        dialog.locator(".connection-detail-authorization"),
      ).toHaveCount(0);
      await expect(
        dialog.locator(".connection-detail-auth-feedback"),
      ).toHaveCount(0);

      state = "AWAITING_AUTH";
      providerState = "SCAN_QR_CODE";
      authorizationMethod = "PAIRING_CODE";
      const pairingRefresh = page.waitForResponse(
        (response) => new URL(response.url()).pathname === returnsPath,
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await pairingRefresh;
      const pairingButton = dialog.getByRole("button", {
        name: t("tenant.connection.authorization.pairing.useInstead"),
        exact: true,
      });
      await pairingButton.click();
      await dialog
        .getByRole("textbox", {
          name: t("tenant.connection.authorization.pairing.number"),
          exact: true,
        })
        .fill("+12025550131");
      await dialog
        .getByRole("button", {
          name: t("tenant.connection.authorization.pairing.request"),
          exact: true,
        })
        .click();
      await expect(dialog.getByText(pairingCode, { exact: true })).toBeVisible();
      await expect(
        dialog.getByText(t("tenant.connection.authorization.pairing.issued"), {
          exact: true,
        }),
      ).toBeVisible();

      state = "WORKING";
      providerState = "WORKING";
      const workingRefresh = page.waitForResponse(
        (response) => new URL(response.url()).pathname === returnsPath,
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await workingRefresh;
      await expect(
        dialog.locator(".connection-detail-authorization"),
      ).toHaveCount(0);
      await expect(
        dialog.getByText(t("tenant.connection.authorization.pairing.issued"), {
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(
        dialog.locator(".connection-detail-auth-feedback"),
      ).toHaveCount(0);
      await expectAxeClean(page);
    });
  }

  test("an ambiguous pairing-code outcome stays visible after the provider state changes", async ({
    page,
  }) => {
    let failed = false;
    const requests: Array<{ key: string; body: unknown }> = [];
    await page.route(`**${returnsPath}`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: returnsId,
          name: "Returns desk",
          provider: "WAHA",
          engine: "GOWS",
          state: failed ? "FAILED" : "AWAITING_AUTH",
          provider_session_state: failed ? "FAILED" : "AWAITING_AUTH",
          provider_state: failed ? "FAILED" : "SCAN_QR_CODE",
          group_count: 0,
          webhook_state: "ACTIVE",
        }),
      }),
    );
    const safeError =
      "WhatsApp accepted the request, but WasalX could not finalize its status. Refresh the connection before trying again.";
    await page.route(`**${returnsPath}/auth/pairing-code`, async (route) => {
      expect(route.request().method()).toBe("POST");
      requests.push({
        key: route.request().headers()["idempotency-key"],
        body: route.request().postDataJSON(),
      });
      failed = true;
      expectFailure(page, `${returnsPath}/auth/pairing-code`, 503);
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: safeError }),
      });
    });

    await open(page, "connections");
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
    });
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.pairing.useInstead"),
      })
      .click();
    const phone = dialog.getByRole("textbox", {
      name: t("tenant.connection.authorization.pairing.number"),
    });
    await phone.fill("+12025550131");
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.pairing.request"),
      })
      .click();
    const alert = dialog.getByRole("alert");
    await expect(alert).toContainText(t("common.errors.unavailable"));
    await expect(
      alert.getByRole("button", { name: t("tenant.actions.retrySameRequest") }),
    ).toBeVisible();
    await phone.fill("");
    await expect(
      dialog.locator(".connection-detail-shell"),
    ).not.toHaveAttribute("data-unsaved");
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.connection.guidance.failed.title"),
      }),
    ).toBeVisible();
    await expect(alert).toContainText(t("common.errors.unavailable"));
    await expect(
      alert.getByRole("button", { name: t("tenant.actions.retrySameRequest") }),
    ).toBeVisible();
    expect(requests).toEqual([{
      key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      body: { phoneNumber: "+12025550131" },
    }]);
    expect(await readSimulatedConnection(page, returnsPath)).toMatchObject({
      state: "FAILED",
      provider_state: "FAILED",
    });
    await expectAxeClean(page);
  });

  test("disconnect confirmation focuses input and Cancel restores trigger without relaxing typed gate", async ({
    page,
  }) => {
    const writes: string[] = [];
    await page.route("**/api/connections/*/disconnect", async (route) => {
      writes.push(route.request().method());
      await route.abort("blockedbyclient");
    });
    await open(page, "connections");
    const operationsPath = "/api/connections/12000000-0000-4000-8000-000000000001";
    const before = admin ? await readSimulatedConnection(page, operationsPath) : null;
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Operations line" }),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    const trigger = dialog.getByRole("button", {
      name: t("tenant.connection.disconnect.open"),
      exact: true,
    });
    await expect(trigger).toBeEnabled();
    await pressWhenReady(trigger, "Enter");
    const panel = dialog.locator(".connection-detail-disconnect");
    const input = panel.getByRole("textbox");
    const confirm = panel.getByRole("button", {
      name: t("tenant.connection.disconnect.confirm"),
      exact: true,
    });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(confirm).toBeDisabled();
    for (const invalid of [
      "disconnect",
      "DISCONNEC",
      " DISCONNECT",
      "DISCONNECT ",
    ]) {
      await input.fill(invalid);
      await expect(confirm).toBeDisabled();
    }
    await input.fill("DISCONNECT");
    await expect(confirm).toBeEnabled();
    await panel
      .getByRole("button", { name: t("number.disconnect.keep"), exact: true })
      .click();
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(confirm).toBeDisabled();
    await panel
      .getByRole("button", { name: t("number.disconnect.keep"), exact: true })
      .click();
    await expect(trigger).toBeFocused();
    expect(writes).toEqual([]);
    if (admin) {
      expect(await readSimulatedConnection(page, operationsPath)).toEqual(before);
    }
  });

  test("member number validation explains invalid and normalized duplicate numbers without PATCH", async ({
    page,
  }) => {
    await open(page, "team");
    const readTeam = () =>
      page.evaluate(async () => {
        const response = await fetch("/api/team", { cache: "no-store" });
        if (!response.ok) throw new Error("Team fixture readback failed");
        return response.json() as Promise<TeamAccessData>;
      });
    const before = await readTeam();
    const member = before.members.find(
      (row) => row.role !== "tenant_owner" && !row.is_current_user,
    );
    expect(member).toBeTruthy();
    if (!member) throw new Error("Non-owner fixture member missing");
    const storedNumbers = member.whatsapp_numbers ?? [];
    if (
      !Array.isArray(storedNumbers) ||
      !storedNumbers.every((value) => typeof value === "string") ||
      typeof member.display_name !== "string"
    )
      throw new Error("Invalid team fixture shape");
    const originalNumbers = storedNumbers.join("\n");
    const patches: string[] = [];
    await page.route("**/api/team/members/*", async (route) => {
      if (route.request().method() === "PATCH") {
        patches.push(new URL(route.request().url()).pathname);
        await route.abort("blockedbyclient");
      } else await route.continue();
    });
    const row = page
      .getByRole("row")
      .filter({ has: page.getByText(member.display_name, { exact: true }) });
    await expect(row).toHaveCount(1);
    await row
      .getByRole("button", {
        name: t("tenant.team.actions.manage"),
        exact: true,
      })
      .click();
    const dialog = page
      .getByRole("dialog")
      .filter({ has: page.locator("#member-whatsapp") });
    const numbers = dialog.locator("#member-whatsapp");
    const save = dialog.getByRole("button", {
      name: t("tenant.team.member.save"),
      exact: true,
    });
    await expect(numbers).toHaveValue(originalNumbers);
    await numbers.fill("not-a-number");
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText(
      t("tenant.team.errors.numberFormat"),
    );
    expect(patches).toEqual([]);
    await numbers.fill("+12025550142\n+1 (202) 555-0142");
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText(
      t("tenant.team.errors.numberDuplicate"),
    );
    await expect(dialog.getByRole("alert")).not.toContainText(
      t("tenant.team.errors.numberFormat"),
    );
    expect(patches).toEqual([]);
    const after = await readTeam();
    expect(after.members.find((entry) => entry.id === member.id)).toEqual(
      member,
    );
    if (admin) {
      expect(after.members.find((entry) => entry.id === member.id)?.whatsapp_numbers ?? []).toEqual(storedNumbers);
    }
    await numbers.fill(originalNumbers);
    await expect(save).toBeDisabled();
  });
}

async function readSimulatedConnection(page: Page, path: string) {
  return page.evaluate(async (url) => {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`Connection readback failed: ${response.status}`);
    return response.json();
  }, path);
}

export function registerConnectionTabletJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  const t = createTranslator(getMessages(locale));
  const tablet = { tag: ["@tablet", "@tablet-only"] };
  const openDetail = async (page: Page) => {
    await page.getByRole("button", {
      name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      exact: true,
    }).tap();
    return page.getByRole("dialog", { name: t("tenant.connection.detailsLabel"), exact: true });
  };

  if (role !== "tenant_owner" && role !== "tenant_admin") {
    test("tablet read-only roles cannot set up or disconnect a linked device by control or API", tablet, async ({ page }) => {
      await open(page, "connections");
      await expect(page.getByRole("button", { name: t("tenant.connections.connect"), exact: true })).toHaveCount(0);
      const dialog = await openDetail(page);
      await expect(dialog.getByText(t("tenant.connection.authorization.ownerRequired"), { exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: t("tenant.connection.authorization.pairing.useInstead"), exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: t("tenant.connection.disconnect.open"), exact: true })).toHaveCount(0);

      const qr = await page.request.get(`${returnsPath}/auth/qr`);
      expect(qr.status(), "read-only QR request").toBe(403);
      expect(await qr.json()).toEqual({ error: `Role ${role} lacks connection:write` });
      const before = await readSimulatedConnection(page, returnsPath);
      const denied = await page.request.post(`${returnsPath}/disconnect`, {
        headers: { "idempotency-key": "tablet-read-only-disconnect" },
        data: { confirmation: "DISCONNECT" },
      });
      expect(denied.status(), "read-only disconnect request").toBe(403);
      expect(await denied.json()).toEqual({ error: `Role ${role} lacks connection:disconnect` });
      expect(await readSimulatedConnection(page, returnsPath)).toEqual(before);
    });
    return;
  }

  test("tablet provider cards expose selection and keyboard focus in Chromium forced colors", tablet, async ({ page }) => {
    await verifyConnectionsProviderPickerForcedColors(page, locale, open);
  });

  test("tablet Meta signup recovers the same attempt after an uncertain response", tablet, async ({ page }, testInfo) => {
    await metaSignupJourney(page, locale, role, testInfo);
  });

  test("tablet linked-device details show QR, request a pairing code, and require typed disconnect", tablet, async ({ page }) => {
    const issuedAt = new Date("2026-01-01T00:00:00Z");
    await page.clock.setFixedTime(issuedAt);
    const disconnects: unknown[] = [];
    await page.route(`**${returnsPath}`, async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const disconnected = disconnects.length > 0;
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          state: disconnected ? "REVOKED" : "AWAITING_AUTH",
          provider_session_state: disconnected ? "STOPPED" : "AWAITING_AUTH",
          provider_state: disconnected ? "STOPPED" : "SCAN_QR_CODE",
          engine: "GOWS",
          action_reason: null,
          latest_operation_state: "SUCCEEDED",
          onboarding_qr_ready_at: disconnected ? null : issuedAt.toISOString(),
        },
      });
    });
    await page.route(`**${returnsPath}/auth/qr`, (route) => route.fulfill({
      json: {
        imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        providerState: "SCAN_QR_CODE",
        issuedAt: issuedAt.toISOString(),
        expiresAt: new Date(issuedAt.getTime() + 60_000).toISOString(),
        sequence: 1,
        expired: false,
      },
    }));
    await page.route(`**${returnsPath}/auth/pairing-code`, async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ phoneNumber: "+12025550131" });
      await route.fulfill({ json: { code: "ABCD-1234" } });
    });
    await page.route(`**${returnsPath}/disconnect`, async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/u);
      disconnects.push(route.request().postDataJSON());
      await route.fulfill({ status: 202, json: { operation: { type: "DISCONNECT", state: "QUEUED" } } });
    });

    await open(page, "connections");
    const dialog = await openDetail(page);
    const qr = dialog.getByRole("img", { name: t("tenant.connection.authorization.qr.alt") });
    await qr.scrollIntoViewIfNeeded();
    await expect(qr).toBeInViewport();
    const pairing = dialog.getByRole("button", { name: t("tenant.connection.authorization.pairing.useInstead"), exact: true });
    await pairing.tap();
    await expect(pairing).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("textbox", { name: t("tenant.connection.authorization.pairing.number") }).fill("+12025550131");
    await dialog.getByRole("button", { name: t("tenant.connection.authorization.pairing.request"), exact: true }).tap();
    const code = dialog.getByText("ABCD-1234", { exact: true });
    await expect(code).toBeVisible();
    await expect(code).toHaveAttribute("dir", "ltr");

    const trigger = dialog.getByRole("button", { name: t("tenant.connection.disconnect.open"), exact: true });
    await trigger.tap();
    const confirmation = dialog.locator(".connection-detail-disconnect");
    const input = confirmation.getByRole("textbox");
    const submit = confirmation.getByRole("button", { name: t("tenant.connection.disconnect.confirm"), exact: true });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("dir", "ltr");
    await input.fill("disconnect");
    await expect(submit).toBeDisabled();
    expect(disconnects).toEqual([]);
    await input.fill("DISCONNECT");
    await submit.tap();
    await expect(dialog.getByRole("heading", { name: t("tenant.connection.guidance.revoked.title"), exact: true })).toBeVisible();
    await expect(qr).toHaveCount(0);
    await expect(code).toHaveCount(0);
    expect(disconnects).toEqual([{ confirmation: "DISCONNECT" }]);
  });
}
