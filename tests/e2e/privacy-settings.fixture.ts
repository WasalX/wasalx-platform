import {
  expect,
  test,
  type Browser,
  type ConsoleMessage,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { expectFieldError } from "./field-errors";
import { runHeldAction } from "./held-action";
import {
  openSettingsSection,
  tenantWorkspace,
  waitForTenantView,
} from "./tenant-view-ready";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import {
  journeyCapturePath,
  privacyExportCaptureTitle,
} from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";

const requestsPath = "/api/privacy/requests";
const holdsPath = "/api/privacy/holds";
const policyPath = "/api/privacy/policy";
const receiptPath = "/api/privacy/receipt";
const readyExport = `${requestsPath}/72000000-0000-4000-8000-000000000001`;
const failedExport = `${requestsPath}/72000000-0000-4000-8000-000000000003`;
const createdAt = "2026-11-25T22:15:00.000Z";
const privacyClock = new Date("2026-11-26T12:00:00.000Z");
const uuid = /^[0-9a-f-]{36}$/u;
type ExpectedPrivacyResponse = {
  request: Request;
  status: 409 | 502;
  matches: number;
};
const expectedPrivacyResponses = new WeakMap<Page, ExpectedPrivacyResponse>();

async function capturePrivacyDialogs(
  page: Page,
  locale: Locale,
  viewport: string,
  role: "tenant_owner" | "tenant_admin",
) {
  const t = createTranslator(getMessages(locale));
  const dialogs =
    role === "tenant_owner"
      ? ([
          {
            capture: "privacy-deletion-dialog",
            open: "tenant.privacy.action.requestDeletion",
            title: "tenant.privacy.requestDialog.deleteTitle",
            detail: "tenant.privacy.requestDialog.irreversible",
          },
          {
            capture: "privacy-legal-hold-dialog",
            open: "tenant.privacy.action.createHold",
            title: "tenant.privacy.holdDialog.title",
            detail: "tenant.privacy.table.reason",
          },
        ] as const)
      : ([
          {
            capture: "privacy-export-dialog",
            open: "tenant.privacy.action.requestExport",
            title: "tenant.privacy.requestDialog.exportTitle",
            detail: "tenant.privacy.requestDialog.exportLimits",
          },
        ] as const);

  await page.clock.setFixedTime(privacyClock);
  const application = page.locator('[data-application-ready="true"]');

  for (const theme of ["dark", "light"] as const) {
    if (theme === "light")
      await page.evaluate(() => localStorage.setItem("wasalx.theme", "light"));
    const panel = await openSettingsSection(page, "privacy");
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    await expect(application).toHaveCSS("color-scheme", theme);
    for (const { capture, open, title, detail } of dialogs) {
      await panel.getByRole("button", { name: t(open), exact: true }).click();
      const dialog = page.getByRole("dialog", { name: t(title), exact: true });
      const field =
        capture === "privacy-legal-hold-dialog"
          ? dialog.getByRole("textbox", { name: t(detail) })
          : dialog.getByText(t(detail), { exact: true });
      await captureViewport(
        page,
        dialog,
        [dialog.getByRole("heading", { name: t(title), exact: true }), field],
        {
          path: journeyCapturePath(capture, viewport, theme, locale),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        },
      );
      await dialog
        .getByRole("button", {
          name: t("tenant.privacy.action.cancel"),
          exact: true,
        })
        .click();
      await expect(dialog).toHaveCount(0);
    }
  }
}

export async function captureOwnerPrivacyDialogs(
  browser: Browser,
  locale: Locale,
) {
  for (const [name, width, height] of [
    ["desktop", 1440, 1000],
    ["mobile-390", 390, 844],
  ] as const) {
    const mobile = name === "mobile-390";
    const page = await browser.newPage({
      viewport: { width, height },
      isMobile: mobile,
      hasTouch: mobile,
    });
    try {
      await capturePrivacyDialogs(page, locale, name, "tenant_owner");
    } finally {
      await page.close();
    }
  }
}

export function consumeExpectedPrivacyResponse(
  page: Page,
  message: ConsoleMessage,
) {
  const expected = expectedPrivacyResponses.get(page);
  if (
    !expected ||
    expected.matches !== 0 ||
    message.location().url !== expected.request.url()
  )
    return false;
  const responseError =
    /^Failed to load resource: the server responded with a status of (409|502)(?: \([^\r\n]*\))?$/u;
  if (Number(responseError.exec(message.text())?.[1]) !== expected.status)
    return false;
  expected.matches++;
  return true;
}

export function registerPrivacySettingsJourneys(locale: Locale, role: string) {
  const t = createTranslator(getMessages(locale));
  const rtl = locale === "ar";
  const canRead = ["tenant_owner", "tenant_admin", "auditor"].includes(role);
  const canExport = ["tenant_owner", "tenant_admin"].includes(role);
  const owner = role === "tenant_owner";

  // #1385 gives both deletion confirmation inputs dir="ltr": the typed phrase reads left to
  // right from the left edge on an Arabic page, whatever script is typed into it.
  async function expectLeftToRight(input: Locator, expectedValue: string) {
    const state = await input.evaluate((element) => {
      const inputEl = element as HTMLInputElement;
      const computed = getComputedStyle(inputEl);
      const dialogEl = inputEl.closest('dialog, [role="dialog"]');
      return {
        value: inputEl.value,
        dirAttr: inputEl.getAttribute("dir"),
        direction: computed.direction,
        textAlign: computed.textAlign,
        ltr: inputEl.matches(":dir(ltr)"),
        dialogDirection: dialogEl ? getComputedStyle(dialogEl).direction : null,
      };
    });
    expect(state).toMatchObject({
      value: expectedValue,
      dirAttr: "ltr",
      direction: "ltr",
      ltr: true,
      dialogDirection: rtl ? "rtl" : "ltr",
    });
    // Under left-to-right, start alignment puts the text at the left edge.
    expect(["start", "left"]).toContain(state.textAlign);
  }

  // Latin, Arabic and mixed values stay left to right; only the exact phrase enables the action.
  async function expectPhraseGate(
    dialog: Locator,
    phrase: string,
    submit: Locator,
  ) {
    const input = dialog.getByRole("textbox", {
      name: t("tenant.privacy.requestDialog.confirmationAria", { phrase }),
      exact: true,
    });
    await expect(input).toHaveValue("");
    await expect(input).toHaveAccessibleDescription(new RegExp(phrase, "u"));
    // The exact phrase first proves the action can enable, so each near miss disables it.
    for (const value of [
      phrase,
      phrase.toLowerCase(),
      "حذف البيانات",
      `${phrase} حذف`,
      `${phrase} `,
      phrase.slice(0, -1),
      phrase,
    ]) {
      await input.fill(value);
      await expectLeftToRight(input, value);
      if (value === phrase) await expect(submit).toBeEnabled();
      else await expect(submit).toBeDisabled();
    }
    return input;
  }

  if (role === "tenant_admin") {
    test(privacyExportCaptureTitle, async ({ page }, info) => {
      await capturePrivacyDialogs(page, locale, info.project.name, role);
    });
  }
  test.describe("Privacy and retention", () => {
    if (role === "tenant_admin")
      test.use({ timezoneId: "America/Los_Angeles" });
    test.beforeEach(async ({ page }) => {
      await page.clock.setFixedTime(privacyClock);
    });

    test("lists requests and holds with role-appropriate privacy access", async ({
      page,
    }) => {
      const policyWrites: Request[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "PUT" &&
          new URL(request.url()).pathname === policyPath
        ) {
          policyWrites.push(request);
        }
      });
      let empty = true;
      for (const path of [requestsPath, holdsPath]) {
        await page.route(`**${path}`, async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          if (empty) return route.fulfill({ json: [] });
          if (path !== requestsPath) return route.fallback();
          const response = await route.fetch();
          const rows = (await response.json()) as { id: string }[];
          return route.fulfill({
            response,
            json: rows.map((row) =>
              readyExport.endsWith(row.id) ? { ...row, export_part: 2 } : row,
            ),
          });
        });
      }

      await page.goto("/app?view=settings&tab=privacy");
      await expect(
        page.locator('[data-application-ready="true"]'),
      ).toBeVisible();
      if (!canRead) {
        // The address alone must not open a section the role cannot read.
        if (role === "agent") {
          // An agent has no Settings at all and lands in the Inbox.
          await waitForTenantView(page, "inbox");
          await expect(page).toHaveURL(/\/app\?view=inbox$/u);
          await expect(page.locator("#settings-panel")).toHaveCount(0);
        } else {
          const fallback = await openSettingsSection(page, "privacy");
          await expect(fallback).toHaveAccessibleName(
            t("tenant.settings.sections.general"),
          );
        }
        for (const path of [policyPath, requestsPath, holdsPath]) {
          expect((await page.request.get(path)).status()).toBe(403);
        }
        expect(policyWrites).toEqual([]);
        return;
      }

      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      const panel = tenantWorkspace(page).locator("#settings-panel");
      await expect(
        panel.getByText(t("tenant.privacy.requests.emptyTitle"), {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        panel.getByText(t("tenant.privacy.holds.emptyTitle"), { exact: true }),
      ).toBeVisible();
      empty = false;
      await page.reload();
      await expect(
        panel.getByRole("heading", {
          name: t("tenant.privacy.requests.title"),
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        panel.getByRole("heading", { name: t("tenant.privacy.holds.title") }),
      ).toBeVisible();
      await expect(panel.getByRole("list")).toHaveCount(2);
      await expect(
        panel
          .getByRole("listitem")
          .filter({
            hasText: t("tenant.privacy.requests.part", { number: 2 }),
          }),
      ).toHaveCount(1);
      await expect(
        panel.getByRole("button", {
          name: t("tenant.privacy.action.requestExport"),
          exact: true,
        }),
      ).toHaveCount(canExport ? 1 : 0);
      await expect(
        panel.getByRole("button", {
          name: t("tenant.privacy.action.requestDeletion"),
          exact: true,
        }),
      ).toHaveCount(owner ? 1 : 0);
      await expect(
        panel.getByRole("button", {
          name: t("tenant.privacy.action.createHold"),
        }),
      ).toHaveCount(owner ? 1 : 0);
      await expect(
        panel.getByRole("button", {
          name: t("tenant.privacy.action.release"),
          exact: true,
        }),
      ).toHaveCount(owner ? 1 : 0);
      if (!canExport) {
        await expect(
          panel.getByRole("button", {
            name: t("tenant.privacy.action.download"),
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(
          panel.getByRole("button", {
            name: t("tenant.privacy.action.retry"),
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(
          panel.getByText("ABC1234567", { exact: true }),
        ).toHaveCount(0);
        expect(
          (
            await page.request.post(requestsPath, {
              data: { requestType: "EXPORT", scopeType: "TENANT" },
            })
          ).status(),
        ).toBe(403);
      }
      if (!owner) {
        await expect(
          panel.getByText(t("tenant.privacy.policy.readOnly"), {
            exact: true,
          }),
        ).toBeVisible();
        // Every saved value is readable; nothing on the card can change it.
        for (const label of [
          t("tenant.privacy.policy.resolvedRetention"),
          t("tenant.privacy.policy.mediaRetention"),
        ])
          await expect(
            panel.getByRole("term").filter({ hasText: label }),
          ).toBeVisible();
        for (const control of ["spinbutton", "combobox"] as const)
          await expect(panel.getByRole(control)).toHaveCount(0);
        for (const name of [
          t("security.privacy.edit"),
          t("tenant.privacy.action.savePolicy"),
        ])
          await expect(
            panel.getByRole("button", { name, exact: true }),
          ).toHaveCount(0);
        expect(policyWrites).toEqual([]);
      }
    });

    if (canExport) {
      test(
        "inspects and recovers exports from the requests table",
        { tag: owner ? "@desktop-only" : [] },
        async ({ page }) => {
          await page.goto("/app?view=settings&tab=privacy");
          await expect(
            page.locator('[data-application-ready="true"]'),
          ).toBeVisible();
          const panel = tenantWorkspace(page).locator("#settings-panel");
          await page.route(`**${readyExport}`, async (route) => {
            const response = await route.fetch();
            await route.fulfill({
              response,
              json: { ...(await response.json()), created_at: createdAt },
            });
          });
          const readyRow = panel
            .getByRole("listitem")
            .filter({ hasText: "ABC1234567" });
          await readyRow.getByRole("button", { name: /ABC1234567/u }).click();
          const detail = page.getByRole("dialog", {
            name: t("tenant.privacy.detail.title"),
          });
          const localTime = await page.evaluate(
            ({ timestamp, language }) =>
              new Intl.DateTimeFormat(language, {
                dateStyle: "medium",
                timeStyle: "short",
              }).format(new Date(timestamp)),
            { timestamp: createdAt, language: languageTag(locale) },
          );
          await expect(
            detail.getByText(localTime, { exact: true }),
          ).toBeVisible();
          if (!owner) {
            const utc = new Intl.DateTimeFormat(languageTag(locale), {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone: "UTC",
            }).format(new Date(createdAt));
            expect(localTime).not.toBe(utc);
          }
          await detail
            .getByRole("button", {
              name: t("tenant.privacy.action.close"),
              exact: true,
            })
            .filter({ hasText: t("tenant.privacy.action.close") })
            .click();

          const download = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === `${readyExport}/download`,
          );
          await readyRow
            .getByRole("button", {
              name: t("tenant.privacy.action.download"),
              exact: true,
            })
            .click();
          const signedLink = await download;
          expect(signedLink.status()).toBe(200);
          expect(await signedLink.json()).toEqual({
            url: expect.stringMatching(/^https:\/\//u),
            expiresIn: 300,
          });
          await expect(
            panel.getByText(t("tenant.privacy.download.previewVerified"), {
              exact: true,
            }),
          ).toBeVisible();

          // The shared fixture server survives both viewport cases. Give each a fresh retry acknowledgement.
          await page.route(`**${failedExport}/retry`, (route) =>
            route.fulfill({
              status: 202,
              json: {
                id: failedExport.split("/").at(-1),
                state: "QUEUED",
                duplicate: false,
              },
            }),
          );
          const failedRow = panel
            .getByRole("listitem")
            .filter({ hasText: "12025550100" });
          await failedRow
            .getByRole("button", {
              name: t("tenant.privacy.action.retry"),
              exact: true,
            })
            .click();
          const retry = page.waitForRequest(
            (request) =>
              new URL(request.url()).pathname === `${failedExport}/retry`,
          );
          await page
            .getByRole("dialog")
            .getByRole("button", {
              name: t("tenant.privacy.action.retryRequest"),
              exact: true,
            })
            .click();
          const retried = await retry;
          expect(retried.method()).toBe("POST");
          expect(retried.headers()["idempotency-key"]).toMatch(uuid);
          expect(retried.postDataJSON()).toEqual({});
          await expect(
            panel.getByText(t("tenant.privacy.notice.requestRetried"), {
              exact: true,
            }),
          ).toBeVisible();
          await expect(
            failedRow.getByRole("button", {
              name: t("tenant.privacy.action.retry"),
              exact: true,
            }),
          ).toHaveCount(0);
        },
      );
    }

    if (owner) {
      test("saves retention boundaries and preserves edits on a stale policy write", async ({
        page,
      }) => {
        let policy = {
          state: "ACTIVE",
          resolved_case_days: 365,
          media_days: 90,
          include_open_cases: false,
          unmatched_diagnostic_hours: 24,
          export_ttl_hours: 24,
          next_sweep_at: createdAt,
          updated_at: createdAt,
          zammad_privacy_configured: true,
          version: 3,
        };
        const writes: unknown[] = [];
        await page.route(`**${policyPath}`, (route) => {
          const request = route.request();
          if (request.method() === "GET")
            return route.fulfill({ json: policy });
          if (request.method() !== "PUT") return route.fallback();
          const input = request.postDataJSON();
          writes.push(input);
          if (input.expectedVersion !== policy.version) {
            expectedPrivacyResponses.set(page, {
              request,
              status: 409,
              matches: 0,
            });
            return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
          }
          policy = {
            ...policy,
            resolved_case_days: input.resolvedCaseDays,
            media_days: input.mediaDays,
            version: policy.version + 1,
          };
          return route.fulfill({ json: policy });
        });

        await page.goto("/app?view=settings&tab=privacy");
        await expect(
          page.locator('[data-application-ready="true"]'),
        ).toBeVisible();
        const panel = tenantWorkspace(page).locator("#settings-panel");
        const resolved = panel.getByRole("spinbutton", {
          name: t("tenant.privacy.policy.resolvedDays"),
        });
        const media = panel.getByRole("spinbutton", {
          name: t("tenant.privacy.policy.mediaDays"),
        });
        const save = panel.getByRole("button", {
          name: t("tenant.privacy.action.savePolicy"),
          exact: true,
        });
        const saved = panel
          .getByRole("status")
          .filter({ hasText: t("tenant.privacy.notice.policySaved") });
        const edit = panel.getByRole("button", {
          name: t("security.privacy.edit"),
          exact: true,
        });
        await edit.click();
        await expect(save).toHaveCount(0);
        await expect(resolved).toHaveValue("365");
        await expect(media).toHaveValue("90");
        for (const [field, label, valid] of [
          [resolved, t("tenant.privacy.policy.resolvedRetention"), "1"],
          [media, t("tenant.privacy.policy.mediaRetention"), "3650"],
        ] as const) {
          for (const invalid of ["0", "3651"]) {
            await field.fill(invalid);
            await save.click();
            await expect(field).toBeFocused();
            const id = await field.getAttribute("id");
            await expectFieldError(
              locale,
              panel,
              field,
              `${id}-error`,
              t("tenant.privacy.validation.range", {
                name: label,
                min: formatNumber(1, locale),
                max: formatNumber(3650, locale),
              }),
              field === resolved ? `${id}-error ${id}-help` : `${id}-error`,
            );
          }
          await field.fill(valid);
          await expect(save).toBeEnabled();
        }
        expect(writes).toEqual([]);

        await save.click();
        await expect(saved).toBeVisible();
        await expect(save).toHaveCount(0);
        // Save goes with the unsaved change, so the result takes focus (#1529).
        await expect(saved).toBeFocused();
        const submitted = {
          state: "ACTIVE",
          resolvedCaseDays: 1,
          mediaDays: 3650,
          includeOpenCases: false,
          unmatchedDiagnosticHours: 24,
          exportTtlHours: 24,
          expectedVersion: 3,
        };
        expect(writes).toEqual([submitted]);
        await page.reload();
        await edit.click();
        await expect(resolved).toHaveValue("1");
        await expect(media).toHaveValue("3650");

        await resolved.fill("30");
        await media.fill("60");
        policy = {
          ...policy,
          version: 5,
          resolved_case_days: 15,
          media_days: 45,
        };
        await save.click();
        const alert = panel.getByRole("alert");
        await expect(alert).toContainText(t("common.errors.conflict"));
        await expect
          .poll(() => expectedPrivacyResponses.get(page)?.matches)
          .toBe(1);
        await expect(resolved).toHaveValue("30");
        await expect(media).toHaveValue("60");
        await expect(save).toBeEnabled();
        await expect(saved).toHaveCount(0);
        expect(writes).toEqual([
          submitted,
          {
            ...submitted,
            resolvedCaseDays: 30,
            mediaDays: 60,
            expectedVersion: 4,
          },
        ]);

        page.once("dialog", (prompt) => prompt.accept());
        await alert
          .getByRole("button", {
            name: t("tenant.privacy.action.reload"),
            exact: true,
          })
          .click();
        await expect(resolved).toHaveValue("15");
        await expect(media).toHaveValue("45");
        await expect(save).toHaveCount(0);
      });

      test("rejects wrong deletion confirmation and blocks deletion under an active legal hold", async ({
        page,
      }, info) => {
        const reference = `PRIVACY-HOLD-${info.project.name}`;
        const reason = "Preserve synthetic case evidence";
        const submitted: unknown[] = [];
        const retryWrites: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (request.method() === "POST" && path === requestsPath) {
            submitted.push(request.postDataJSON());
          } else if (
            request.method() !== "GET" &&
            path.startsWith(`${requestsPath}/`)
          ) {
            retryWrites.push(`${request.method()} ${path}`);
          }
        });
        type StoredRequest = { id: string; state: string };
        const storedRequests = async () => {
          const response = await page.request.get(requestsPath);
          const stored = (await response.json()) as StoredRequest[];
          return stored.map((row) => `${row.id}:${row.state}`);
        };

        await page.goto("/app?view=settings&tab=privacy");
        const workspace = await waitForTenantView(page, "settings");
        await expect(page.locator("html")).toHaveAttribute(
          "dir",
          rtl ? "rtl" : "ltr",
        );
        const panel = workspace.locator("#settings-panel");
        const requestsSection = panel.getByRole("region", {
          name: t("tenant.privacy.requests.title"),
          exact: true,
        });
        const retry = { name: t("tenant.privacy.action.retry"), exact: true };
        // The synthetic support-case deletion is blocked by a legal hold, so the owner may retry it.
        const blockedDeletion = requestsSection
          .getByRole("listitem")
          .filter({ hasText: t("security.privacy.deleteFor") })
          .filter({ hasText: t("tenant.privacy.scope.case") })
          .filter({ has: page.getByRole("button", retry) });
        await expect(blockedDeletion).toHaveCount(1);
        const requestRowCount = await requestsSection
          .getByRole("listitem")
          .count();
        const storedBefore = await storedRequests();

        await panel
          .getByRole("button", {
            name: t("tenant.privacy.action.createHold"),
          })
          .click();
        const hold = panel.getByRole("dialog", {
          name: t("tenant.privacy.holdDialog.title"),
        });
        await hold.getByRole("combobox").selectOption("REFERENCE");
        await hold.locator("#privacy-hold-target").fill(reference);
        await hold
          .getByRole("textbox", { name: t("tenant.privacy.table.reason") })
          .fill(reason);
        await hold
          .getByRole("button", {
            name: t("tenant.privacy.action.createHold"),
            exact: true,
          })
          .click();
        await expect(
          panel.getByText(t("tenant.privacy.notice.holdCreated"), {
            exact: true,
          }),
        ).toBeVisible();
        const holdRow = panel
          .getByRole("listitem")
          .filter({ hasText: reference });
        await expect(holdRow.getByText(reason, { exact: true })).toBeVisible();

        const requestDeletionButton = panel.getByRole("button", {
          name: t("tenant.privacy.action.requestDeletion"),
          exact: true,
        });
        const deletion = panel.getByRole("dialog", {
          name: t("tenant.privacy.requestDialog.deleteTitle"),
        });
        const submit = deletion.getByRole("button", {
          name: t("tenant.privacy.action.permanentDelete"),
          exact: true,
        });
        // Check whole-workspace confirmation phrase BiDi and discard without creating a request.
        await requestDeletionButton.click();
        await deletion.getByRole("combobox").selectOption("TENANT");
        await expectPhraseGate(deletion, "DELETE TENANT DATA", submit);
        await deletion
          .getByRole("button", {
            name: t("tenant.privacy.action.cancel"),
            exact: true,
          })
          .click();
        await deletion
          .getByRole("button", {
            name: t("tenant.dialog.discard.confirm"),
            exact: true,
          })
          .click();
        await expect(deletion).toBeHidden();
        expect(submitted).toEqual([]);

        await requestDeletionButton.click();
        await deletion.locator("#privacy-request-target").fill(reference);
        const confirmation = await expectPhraseGate(deletion, "DELETE", submit);
        await confirmation.fill("DELETE ");
        await pressWhenReady(confirmation, "Enter");
        await expect(submit).toBeDisabled();
        expect(submitted).toEqual([]);

        await page.route(`**${requestsPath}`, async (route) => {
          const request = route.request();
          if (request.method() !== "POST") return route.fallback();
          const response = await route.fetch();
          if (response.status() === 409)
            expectedPrivacyResponses.set(page, {
              request,
              status: 409,
              matches: 0,
            });
          await route.fulfill({ response });
        });
        await confirmation.fill("DELETE");
        const blocked = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === requestsPath,
        );
        await submit.click();
        const refusal = await blocked;
        expect(refusal.status()).toBe(409);
        expect(await refusal.json()).toMatchObject({
          code: "LEGAL_HOLD_ACTIVE",
        });
        await expect(
          deletion
            .getByRole("alert")
            .getByText(t("tenant.privacy.error.holdBlocksDeletion"), {
              exact: true,
            }),
        ).toBeVisible();
        await expect
          .poll(() => expectedPrivacyResponses.get(page)?.matches)
          .toBe(1);
        expect(submitted).toEqual([
          {
            requestType: "DELETE",
            scopeType: "REFERENCE",
            scopeValue: reference,
            confirmation: "DELETE",
          },
        ]);
        await deletion
          .getByRole("button", {
            name: t("tenant.privacy.action.cancel"),
            exact: true,
          })
          .click();
        await expect(deletion).toBeHidden();

        await blockedDeletion.getByRole("button", retry).click();
        const retryDialog = panel.getByRole("dialog", {
          name: t("tenant.privacy.retry.deleteTitle"),
          exact: true,
        });
        await expectPhraseGate(
          retryDialog,
          "DELETE",
          retryDialog.getByRole("button", {
            name: t("tenant.privacy.action.retryRequest"),
            exact: true,
          }),
        );
        await retryDialog
          .getByRole("button", {
            name: t("tenant.privacy.action.cancel"),
            exact: true,
          })
          .click();
        await expect(retryDialog).toBeHidden();
        for (const notice of [
          "tenant.privacy.notice.deleteSubmitted",
          "tenant.privacy.notice.requestRetried",
        ] as const) {
          await expect(panel.getByText(t(notice), { exact: true })).toHaveCount(
            0,
          );
        }
        await expect(requestsSection.getByRole("listitem")).toHaveCount(
          requestRowCount,
        );
        await expect(blockedDeletion.getByRole("button", retry)).toBeVisible();
        expect(await storedRequests()).toEqual(storedBefore);
        expect(retryWrites).toEqual([]);

        await holdRow
          .getByRole("button", {
            name: t("tenant.privacy.action.release"),
            exact: true,
          })
          .click();
        const release = panel.getByRole("dialog", {
          name: t("tenant.privacy.release.title"),
        });
        await runHeldAction(
          page,
          release.locator(".modal-actions > button").last(),
          {
            path: /^\/api\/privacy\/holds\/[^/]+\/release$/u,
            settled: () =>
              expect(
                panel.getByText(t("tenant.privacy.notice.holdReleased"), {
                  exact: true,
                }),
              ).toBeVisible(),
          },
        );
        await expect(page.locator("body")).not.toBeFocused();
        await expect(
          holdRow.getByRole("button", {
            name: t("tenant.privacy.action.release"),
            exact: true,
          }),
        ).toHaveCount(0);
        const holds = (await (await page.request.get(holdsPath)).json()) as {
          scope_value: string;
          state: string;
        }[];
        expect(holds.filter((row) => row.scope_value === reference)).toEqual([
          expect.objectContaining({ state: "RELEASED" }),
        ]);
        const requests = (await (
          await page.request.get(requestsPath)
        ).json()) as { scope_value: string }[];
        expect(requests.filter((row) => row.scope_value === reference)).toEqual(
          [],
        );
      });
    }

    if (canExport) {
      test("recovers a lost export response with the original receipt and a single write", async ({
        page,
      }, info) => {
        const reference = `PRIVACY-EXPORT-${info.project.name}`;
        const submissions: { key: string; status: number; id: string }[] = [];
        await page.route(`**${requestsPath}`, async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          const response = await route.fetch();
          submissions.push({
            key: route.request().headers()["idempotency-key"],
            status: response.status(),
            id: (await response.json()).id,
          });
          expectedPrivacyResponses.set(page, {
            request: route.request(),
            status: 502,
            matches: 0,
          });
          await route.fulfill({
            status: 502,
            json: { error: "Synthetic lost response" },
          });
        });

        await page.goto("/app?view=settings&tab=privacy");
        await expect(
          page.locator('[data-application-ready="true"]'),
        ).toBeVisible();
        const exportButton = page.getByRole("button", {
          name: t("tenant.privacy.action.requestExport"),
          exact: true,
        });
        const dialog = page.getByRole("dialog", {
          name: t("tenant.privacy.requestDialog.exportTitle"),
        });
        await exportButton.click();
        await dialog.locator("#privacy-request-target").fill(reference);
        const lost = page.waitForResponse(
          (response) =>
            response.request() === expectedPrivacyResponses.get(page)?.request,
        );
        await dialog
          .getByRole("button", {
            name: t("tenant.privacy.action.requestExport"),
            exact: true,
          })
          .click();
        expect((await lost).status()).toBe(502);
        await expect(dialog.getByRole("alert")).toBeVisible();
        await expect
          .poll(() => expectedPrivacyResponses.get(page)?.matches)
          .toBe(1);
        expect(submissions).toEqual([
          {
            key: expect.stringMatching(uuid),
            status: 202,
            id: expect.stringMatching(uuid),
          },
        ]);

        await page.reload();
        await exportButton.click();
        await expect(
          dialog.getByRole("button", {
            name: t("tenant.privacy.action.requestExport"),
            exact: true,
          }),
        ).toBeDisabled();
        const receipt = page.waitForResponse(
          (response) => new URL(response.url()).pathname === receiptPath,
        );
        await dialog
          .getByRole("button", {
            name: t("tenant.privacy.recovery.check"),
            exact: true,
          })
          .click();
        const recovered = await receipt;
        expect(recovered.request().method()).toBe("POST");
        expect(recovered.request().postDataJSON()).toEqual({
          operationId: submissions[0].key,
          kind: "EXPORT",
          action: "LOOKUP",
        });
        expect(await recovered.json()).toEqual({
          state: "APPLIED",
          id: submissions[0].id,
        });
        await expect(dialog).toHaveCount(0);
        await expect(
          page.getByText(t("tenant.privacy.recovery.confirmed"), {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole("listitem").filter({ hasText: reference }),
        ).toHaveCount(1);
        expect(submissions).toHaveLength(1);
      });
    }
  });
}
