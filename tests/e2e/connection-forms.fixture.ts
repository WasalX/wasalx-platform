import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { expectAxeClean } from "../helpers/axe";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { expectFieldError } from "./field-errors";
import { waitForTenantView } from "./tenant-view-ready";

// Issues #1516 and #1529 on app/ConnectionDetail.tsx:
// - Pairing phone, passkey manual assertion, and WAHA group-messaging reason keep
//   their action button enabled, show one catalogue error in .field-error with
//   aria-invalid and aria-describedby on press, and move focus to the rejected field.
// - DISCONNECT typed confirmation keeps its button disabled until the exact phrase
//   matches and links the phrase instruction with aria-describedby.
// - Busy buttons keep focus with aria-busy and aria-disabled, send once, and never
//   drop focus to document.body.
// Runs in the tenant_admin shard at desktop and 390 px in EN and AR; the send-policy
// write journey needs settings:write, so it alone runs as tenant_owner.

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

async function runHeldConnectionAction(
  page: Page,
  button: Locator,
  {
    path,
    method = "POST",
    from = button,
    respond,
    settled,
  }: {
    path: string;
    method?: string;
    from?: Locator;
    respond: (route: Route) => Promise<void>;
    settled: () => Promise<void>;
  },
) {
  let requests = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const matches = (url: URL) => url.pathname === path;
  const hold = async (route: Route) => {
    if (route.request().method() !== method) return route.fallback();
    requests += 1;
    await held;
    return respond(route);
  };
  await page.route(matches, hold);
  try {
    await pressWhenReady(from, "Enter");
    await expect.poll(() => requests).toBe(1);
    await expectFocusOn(page, button);
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await button.dispatchEvent("click");
    await expectFocusOn(page, button);
  } finally {
    release();
  }
  await settled();
  expect(requests).toBe(1);
  await page.unroute(matches, hold);
}

export function registerConnectionFormJourneys(
  locale: Locale,
  role: string,
) {
  if (role !== "tenant_admin" && role !== "tenant_owner") return;
  // Register each journey for its one role; a skipped case would still cost shard time.
  const only = (owner: string): typeof test =>
    role === owner ? test : ((() => undefined) as unknown as typeof test);
  const adminTest = only("tenant_admin");
  const ownerTest = only("tenant_owner");
  const t = createTranslator(getMessages(locale));
  const required = t("common.forms.required");

  adminTest(
    `connection detail names pairing, passkey and disconnect requirements and keeps focus while busy (${locale})`,
    async ({ page }) => {
      let state = "AWAITING_AUTH";
      let providerState = "SCAN_QR_CODE";
      const pairingPayloads: Array<{ key: string | undefined; body: unknown }> = [];
      const passkeyPayloads: Array<{ key: string | undefined; body: unknown }> = [];
      const disconnectPayloads: Array<{ key: string | undefined; body: unknown }> = [];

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
      await expect(dialog.locator("#connection-pairing-phone-error")).toHaveCount(0);
      await expect(phone).not.toHaveAttribute("aria-invalid", "true");
      await runHeldConnectionAction(page, getCode, {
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
          await expect(dialog.getByText("ABCD-1234", { exact: true })).toBeVisible();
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
      await expect(dialog.locator("#connection-passkey-assertion-label")).toHaveText(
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
      await runHeldConnectionAction(page, submitAssertion, {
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
      await runHeldConnectionAction(page, confirm, {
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
        await dialog.evaluate(
          (node) => node.scrollWidth <= node.clientWidth + 1,
        ),
      ).toBe(true);
    },
  );

  ownerTest(
    `WAHA group-messaging reason names its requirement and Save keeps focus while busy (${locale})`,
    async ({ page }) => {
      let currentPolicy = { ...basePolicy };
      const patches: Array<{ key: string | undefined; body: unknown }> = [];

      await page.route(`**${connectionPath}`, (route) =>
        route.fulfill({
          json: {
            id: connectionId,
            name: "Support Desk",
            phone_e164: "+12025550131",
            provider: "WAHA",
            engine: "GOWS",
            state: "WORKING",
            provider_session_state: "WORKING",
            provider_state: "WORKING",
            webhook_state: "ACTIVE",
            last_heartbeat_at: fixedNow.toISOString(),
            last_provider_event_at: fixedNow.toISOString(),
            last_processed_provider_message_at: fixedNow.toISOString(),
            group_count: 0,
            latest_operation_type: "START",
            latest_operation_state: "SUCCEEDED",
            latest_operation_attempts: 1,
            latest_operation_created_at: fixedNow.toISOString(),
          },
        }),
      );
      await page.route("**/api/waha-outbound-safety", (route) => {
        if (route.request().method() === "GET") {
          return route.fulfill({ json: { policies: [currentPolicy] } });
        }
        patches.push({
          key: route.request().headers()["idempotency-key"],
          body: route.request().postDataJSON(),
        });
        return route.fulfill({ status: 500, json: { error: "Unexpected write" } });
      });

      await page.clock.setFixedTime(fixedNow);
      await page.goto(`/app?view=connections&connection=${connectionId}`);
      await waitForTenantView(page, "connections");
      const dialog = page.getByRole("dialog", {
        name: t("tenant.connection.detailsLabel"),
        exact: true,
      });
      const policyRegion = dialog.getByRole("region", {
        name: t("tenant.connection.sendPolicy.title"),
        exact: true,
      });
      const toggle = policyRegion.getByRole("button", {
        name: t("tenant.connection.sendPolicy.initiationToggle"),
        exact: true,
      });
      await expect(toggle).toBeEnabled();
      await toggle.click();

      const reason = policyRegion.getByRole("textbox", {
        name: t("tenant.connection.sendPolicy.reason"),
        exact: true,
      });
      const save = policyRegion.locator('button[type="submit"]');
      const minError = t("tenant.connection.sendPolicy.reasonTooShort", {
        min: formatNumber(3, locale),
      });
      const maxError = t("common.forms.tooLong", {
        max: formatNumber(500, locale),
      });
      const describedWithError =
        "waha-send-policy-reason-error waha-send-policy-reason-help";

      await expect(policyRegion.locator("#waha-send-policy-reason-label")).toHaveText(
        `${t("tenant.connection.sendPolicy.reason")} ${required}`,
      );
      await expect(reason).toHaveAttribute("required", "");
      await expect(reason).toHaveAttribute(
        "aria-describedby",
        "waha-send-policy-reason-help",
      );
      await expect(policyRegion.locator(".field-error")).toHaveCount(0);
      await expect(save).toBeEnabled();

      // Empty submit names the error first in aria-describedby and focuses the reason field.
      await save.click();
      await expectFieldError(
        locale,
        policyRegion,
        reason,
        "waha-send-policy-reason-error",
        minError,
        describedWithError,
      );
      await expectFocusOn(page, reason);
      expect(patches).toEqual([]);

      // Too-short reason stays rejected on Enter.
      await reason.fill("ab");
      await pressWhenReady(reason, "Enter");
      await expectFieldError(
        locale,
        policyRegion,
        reason,
        "waha-send-policy-reason-error",
        minError,
        describedWithError,
      );
      await expectFocusOn(page, reason);

      // Overlong paste is kept intact (not truncated) and names the limit.
      const overlong = (locale === "ar" ? "س" : "r").repeat(501);
      await reason.fill(overlong);
      await expect(reason).toHaveValue(overlong);
      await expectFieldError(
        locale,
        policyRegion,
        reason,
        "waha-send-policy-reason-error",
        maxError,
        describedWithError,
      );

      // Control character is rejected before any network write.
      await reason.fill(locale === "ar" ? "سبب\tتغيير" : "Change\treason");
      await expectFieldError(
        locale,
        policyRegion,
        reason,
        "waha-send-policy-reason-error",
        t("common.forms.controlCharacters"),
        describedWithError,
      );
      expect(patches).toEqual([]);
      await expectAxeClean(page);

      // Valid trimmed reason clears the error, keeps focus on Save while in flight, and returns focus to toggle.
      await reason.fill("  Approved group operations  ");
      await expect(
        policyRegion.locator("#waha-send-policy-reason-error"),
      ).toHaveCount(0);
      await expect(reason).not.toHaveAttribute("aria-invalid", "true");
      await expect(reason).toHaveAttribute(
        "aria-describedby",
        "waha-send-policy-reason-help",
      );

      await runHeldConnectionAction(page, save, {
        path: "/api/waha-outbound-safety",
        method: "PATCH",
        from: reason,
        respond: async (route) => {
          const payload = route.request().postDataJSON() as Record<
            string,
            unknown
          >;
          patches.push({
            key: route.request().headers()["idempotency-key"],
            body: payload,
          });
          currentPolicy = {
            ...currentPolicy,
            allow_human_group_workspace_initiation: Boolean(
              payload.allowHumanGroupWorkspaceInitiation,
            ),
            version: currentPolicy.version + 1,
          };
          await route.fulfill({ json: currentPolicy });
        },
        settled: async () => {
          await expect(policyRegion.getByRole("status")).toContainText(
            t("tenant.connection.sendPolicy.saved"),
          );
          await expectFocusOn(page, toggle);
        },
      });
      expect(patches).toEqual([
        {
          key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
          body: {
            connectionId,
            expectedVersion: basePolicy.version,
            enabled: basePolicy.enabled,
            inboundResponseOnly: basePolicy.inbound_response_only,
            allowHumanGroupWorkspaceInitiation: true,
            responseWindowSeconds: basePolicy.response_window_seconds,
            connectionCapacity: basePolicy.connection_capacity,
            connectionRefillTokens: basePolicy.connection_refill_tokens,
            connectionRefillSeconds: basePolicy.connection_refill_seconds,
            numberCapacity: basePolicy.number_capacity,
            numberRefillTokens: basePolicy.number_refill_tokens,
            numberRefillSeconds: basePolicy.number_refill_seconds,
            minimumSpacingSeconds: basePolicy.minimum_spacing_seconds,
            reason: "Approved group operations",
          },
        },
      ]);
      expect(
        await dialog.evaluate(
          (node) => node.scrollWidth <= node.clientWidth + 1,
        ),
      ).toBe(true);
    },
  );
}
