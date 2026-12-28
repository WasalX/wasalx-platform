import { expect, test } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { expectAxeClean } from "../helpers/axe";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { expectFieldError } from "./field-errors";
import { expectFocusOn, runHeldAction } from "./held-action";
import { waitForTenantView } from "./tenant-view-ready";

// Issues #1516 and #1529 on app/ConnectionDetail.tsx:
// - Pairing phone and passkey manual assertion keep their action button enabled,
//   show one catalogue error in .field-error with aria-invalid and aria-describedby
//   on press, and move focus to the rejected field.
// - DISCONNECT typed confirmation keeps its button disabled until the exact phrase
//   matches and links the phrase instruction with aria-describedby.
// - Busy buttons keep focus with aria-busy and aria-disabled, send once, and never
//   drop focus to document.body.
// Runs in the tenant_admin shard at desktop and 390 px in EN and AR. The owner's
// writable WAHA group-messaging reason form runs on the same component in Storybook
// (tests/connection-send-policy-browser.mjs) because owner shards have no planned spare.

const connectionId = "12000000-0000-4000-8000-000000001516";
const connectionPath = `/api/connections/${connectionId}`;
const fixedNow = new Date("2026-12-01T09:00:00.000Z");

const validAssertion = {
  id: "synthetic_id_0001",
  rawId: "synthetic_raw_id_0001",
  type: "public-key",
  response: {
    clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
    authenticatorData: "SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAAAQ",
    signature: "MEUCIQDSyntheticSignature0001",
    userHandle: null,
  },
} as const;

const basePolicy = {
  connection_id: connectionId,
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
  version: 4,
};

export function registerConnectionFormJourneys(locale: Locale, role: string) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));
  const required = t("common.forms.required");

  test(`connection detail names pairing, passkey and disconnect requirements and keeps focus while busy (${locale})`, async ({
    page,
  }) => {
    let state = "AWAITING_AUTH";
    let providerState = "SCAN_QR_CODE";
    const pairingPayloads: Array<{ key: string | undefined; body: unknown }> =
      [];
    const passkeyPayloads: Array<{ key: string | undefined; body: unknown }> =
      [];
    const disconnectPayloads: Array<{
      key: string | undefined;
      body: unknown;
    }> = [];

    await page.route(`**${connectionPath}`, (route) =>
      route.fulfill({
        json: {
          id: connectionId,
          name: "Support Desk",
          phone_e164: "+12025550131",
          provider: "WAHA",
          engine: "GOWS",
          state,
          provider_session_state: providerState,
          provider_state: providerState,
          webhook_state: state === "REVOKED" ? "REVOKED" : "ACTIVE",
          last_heartbeat_at: fixedNow.toISOString(),
          last_provider_event_at: fixedNow.toISOString(),
          last_processed_provider_message_at:
            state === "WORKING" ? fixedNow.toISOString() : null,
          group_count: 0,
          latest_operation_type: state === "REVOKED" ? "DISCONNECT" : "START",
          latest_operation_state: "SUCCEEDED",
          latest_operation_attempts: 1,
          latest_operation_created_at: fixedNow.toISOString(),
        },
      }),
    );
    await page.route("**/api/waha-outbound-safety", (route) =>
      route.fulfill({ json: { policies: [basePolicy] } }),
    );
    await page.route(`**${connectionPath}/auth/qr`, (route) =>
      route.fulfill({
        json: {
          imageDataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          providerState: "SCAN_QR_CODE",
          issuedAt: fixedNow.toISOString(),
          expiresAt: new Date(fixedNow.getTime() + 60_000).toISOString(),
          sequence: 1,
          expired: false,
        },
      }),
    );
    // Fail closed if any invalid submission reaches the network before a held request.
    await page.route(`**${connectionPath}/auth/pairing-code`, (route) => {
      pairingPayloads.push({
        key: route.request().headers()["idempotency-key"],
        body: route.request().postDataJSON(),
      });
      return route.fulfill({ json: { code: "ABCD-1234" } });
    });
    await page.route(`**${connectionPath}/auth/passkey`, (route) => {
      passkeyPayloads.push({
        key: route.request().headers()["idempotency-key"],
        body: route.request().postDataJSON(),
      });
      return route.fulfill({ json: { ok: true } });
    });
    await page.route(`**${connectionPath}/disconnect`, (route) => {
      disconnectPayloads.push({
        key: route.request().headers()["idempotency-key"],
        body: route.request().postDataJSON(),
      });
      return route.fulfill({
        status: 202,
        json: { operation: { type: "DISCONNECT", state: "QUEUED" } },
      });
    });

    await page.clock.setFixedTime(fixedNow);
    await page.goto(`/app?view=connections&connection=${connectionId}`);
    await waitForTenantView(page, "connections");
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Support Desk" }),
    ).toBeVisible();

    // Permissions stay identical to main: tenant_admin sees send-policy read-only.
    const policyToggle = dialog.getByRole("button", {
      name: t("tenant.connection.sendPolicy.initiationToggle"),
      exact: true,
    });
    await expect(policyToggle).toBeDisabled();

    // 1. Pairing phone: button stays enabled, pressing names the error, focuses field, and sends once.
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.authorization.pairing.useInstead"),
        exact: true,
      })
      .click();
    const phone = dialog.getByRole("textbox", {
      name: t("tenant.connection.authorization.pairing.number"),
      exact: true,
    });
    const getCode = dialog.getByRole("button", {
      name: t("tenant.connection.authorization.pairing.request"),
      exact: true,
    });
    await expect(dialog.locator("#connection-pairing-phone-label")).toHaveText(
      `${t("tenant.connection.authorization.pairing.number")} ${required}`,
    );
    await expect(phone).toHaveAttribute("required", "");
    await expect(dialog.locator(".field-error")).toHaveCount(0);
    await expect(getCode).toBeEnabled();

    await getCode.click();
    await expectFieldError(
      locale,
      dialog,
      phone,
      "connection-pairing-phone-error",
      t("tenant.connection.authorization.pairing.invalidNumber"),
    );
    await expectFocusOn(page, phone);
    expect(pairingPayloads).toEqual([]);

    await phone.fill("12345");
    await pressWhenReady(phone, "Enter");
    await expectFieldError(
      locale,
      dialog,
      phone,
      "connection-pairing-phone-error",
      t("tenant.connection.authorization.pairing.invalidNumber"),
    );
    await expectFocusOn(page, phone);
    expect(pairingPayloads).toEqual([]);
    await expectAxeClean(page);

    await phone.fill(" +12025550131 ");
    await expect(dialog.locator("#connection-pairing-phone-error")).toHaveCount(
      0,
    );
    await expect(phone).not.toHaveAttribute("aria-invalid", "true");
    await runHeldAction(page, getCode, {
      path: `${connectionPath}/auth/pairing-code`,
      from: phone,
      respond: async (route) => {
        pairingPayloads.push({
          key: route.request().headers()["idempotency-key"],
          body: route.request().postDataJSON(),
        });
        await route.fulfill({ json: { code: "ABCD-1234" } });
      },
      settled: async () => {
        await expect(
          dialog.getByText("ABCD-1234", { exact: true }),
        ).toBeVisible();
        await expect(getCode).not.toHaveAttribute("aria-busy");
        await expectFocusOn(page, getCode);
      },
    });
    expect(pairingPayloads).toEqual([
      {
        key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        body: { phoneNumber: "+12025550131" },
      },
    ]);

    // 2. Passkey manual assertion: button stays enabled, names empty & invalid JSON, focuses textarea, keeps focus while busy.
    providerState = "PASSKEY_REQUIRED";
    const passkeyRefresh = page.waitForResponse(
      (response) => new URL(response.url()).pathname === connectionPath,
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await passkeyRefresh;
    const showAdvanced = dialog.getByRole("button", {
      name: t("tenant.connection.authorization.passkey.showAdvanced"),
      exact: true,
    });
    await expect(showAdvanced).toBeVisible();
    await showAdvanced.click();

    const assertion = dialog.getByRole("textbox", {
      name: t("tenant.connection.authorization.passkey.assertionLabel"),
      exact: true,
    });
    const submitAssertion = dialog.getByRole("button", {
      name: t("tenant.connection.authorization.passkey.submitAssertion"),
      exact: true,
    });
    await expect(
      dialog.locator("#connection-passkey-assertion-label"),
    ).toHaveText(
      `${t("tenant.connection.authorization.passkey.assertionLabel")} ${required}`,
    );
    await expect(assertion).toHaveAttribute("required", "");
    await expect(dialog.locator(".field-error")).toHaveCount(0);
    await expect(submitAssertion).toBeEnabled();

    await submitAssertion.click();
    await expectFieldError(
      locale,
      dialog,
      assertion,
      "connection-passkey-assertion-error",
      t("tenant.connection.authorization.passkey.assertionRequired"),
    );
    await expectFocusOn(page, assertion);
    expect(passkeyPayloads).toEqual([]);

    await assertion.fill("not-json");
    await submitAssertion.click();
    await expectFieldError(
      locale,
      dialog,
      assertion,
      "connection-passkey-assertion-error",
      t("tenant.connection.errors.assertionInvalid"),
    );
    await expectFocusOn(page, assertion);
    expect(passkeyPayloads).toEqual([]);
    await expectAxeClean(page);

    await assertion.fill(JSON.stringify(validAssertion));
    await expect(
      dialog.locator("#connection-passkey-assertion-error"),
    ).toHaveCount(0);
    await expect(assertion).not.toHaveAttribute("aria-invalid", "true");
    await runHeldAction(page, submitAssertion, {
      path: `${connectionPath}/auth/passkey`,
      respond: async (route) => {
        passkeyPayloads.push({
          key: route.request().headers()["idempotency-key"],
          body: route.request().postDataJSON(),
        });
        state = "WORKING";
        providerState = "WORKING";
        await route.fulfill({ json: { ok: true } });
      },
      settled: async () => {
        await expect(
          dialog.getByText(
            t("tenant.connection.authorization.passkey.accepted"),
            { exact: true },
          ),
        ).toBeVisible();
        await expect(
          dialog.getByRole("heading", {
            name: t("tenant.connection.authorization.title"),
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          dialog.getByText(
            t("tenant.connection.authorization.unavailableForState", {
              state: t("tenant.connection.lifecycle.state.working"),
            }),
            { exact: true },
          ),
        ).toHaveCount(0);
        expect(
          await page.evaluate(
            () =>
              document.activeElement !== null &&
              document.activeElement !== document.body &&
              document.activeElement !== document.documentElement,
          ),
        ).toBe(true);
      },
    });
    expect(passkeyPayloads).toEqual([
      {
        key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        body: { assertion: validAssertion },
      },
    ]);

    // 3. DISCONNECT typed confirmation: phrase linked by aria-describedby, button stays disabled until exact match, keeps focus while busy.
    const disconnectOpen = dialog.getByRole("button", {
      name: t("tenant.connection.disconnect.open"),
      exact: true,
    });
    await pressWhenReady(disconnectOpen, "Enter");
    const confirmDialog = page.getByRole("dialog", {
      name: t("number.disconnect.title", { name: "Support Desk" }),
      exact: true,
    });
    const phrase = confirmDialog.getByRole("textbox", {
      name: t("tenant.connection.disconnect.confirmationLabel"),
      exact: true,
    });
    const confirm = confirmDialog.getByRole("button", {
      name: t("tenant.connection.disconnect.confirm"),
      exact: true,
    });
    const phrasePattern = new RegExp(
      t("tenant.connection.disconnect.phrase"),
      "u",
    );
    await expectFocusOn(page, phrase);
    await expect(phrase).toHaveAttribute(
      "aria-describedby",
      "connection-disconnect-instruction",
    );
    await expect(phrase).toHaveAccessibleDescription(phrasePattern);
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveAttribute(
      "aria-describedby",
      "connection-disconnect-instruction",
    );
    await phrase.fill("disconnect");
    await expect(confirm).toBeDisabled();
    expect(disconnectPayloads).toEqual([]);
    await expectAxeClean(page);

    await phrase.fill(t("tenant.connection.disconnect.phrase"));
    await expect(confirm).toBeEnabled();
    await expect(confirm).not.toHaveAttribute("aria-describedby");
    await runHeldAction(page, confirm, {
      path: `${connectionPath}/disconnect`,
      respond: async (route) => {
        disconnectPayloads.push({
          key: route.request().headers()["idempotency-key"],
          body: route.request().postDataJSON(),
        });
        state = "REVOKED";
        providerState = "STOPPED";
        await route.fulfill({
          status: 202,
          json: { operation: { type: "DISCONNECT", state: "QUEUED" } },
        });
      },
      settled: async () => {
        await expect(confirmDialog).toHaveCount(0);
        const revokedHeading = dialog.getByRole("heading", {
          level: 3,
          name: t("tenant.connection.guidance.revoked.title"),
          exact: true,
        });
        await expectFocusOn(page, revokedHeading);
      },
    });
    expect(disconnectPayloads).toEqual([
      {
        key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        body: { confirmation: "DISCONNECT" },
      },
    ]);
    expect(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    ).toBe(true);
  });
}
