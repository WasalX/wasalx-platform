import {
  expect,
  test,
  type ConsoleMessage,
  type Page,
  type Request,
} from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { waitForTenantView } from "./tenant-view-ready";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import {
  journeyCapturePath,
  ownerPrivacyCaptureTitle,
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
  await page.goto("/app?view=settings");
  const workspace = await waitForTenantView(page, "settings");
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );
  const privacy = t("tenant.settings.sections.privacy");
  await workspace.getByRole("tab", { name: privacy, exact: true }).click();
  const panel = workspace.getByRole("tabpanel", { name: privacy });
  const application = page.locator('[data-application-ready="true"]');

  for (const theme of ["dark", "light"] as const) {
    if (theme === "light") {
      await page
        .getByRole("button", {
          name: t("tenant.theme.switchLight"),
          exact: true,
        })
        .click();
    }
    await expect(application).toHaveCSS("color-scheme", theme);
    for (const { capture, open, title, detail } of dialogs) {
      await panel.getByRole("button", { name: t(open), exact: true }).click();
      const dialog = panel.getByRole("dialog", { name: t(title), exact: true });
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
  const canRead = ["tenant_owner", "tenant_admin", "auditor"].includes(role);
  const canExport = ["tenant_owner", "tenant_admin"].includes(role);
  const owner = role === "tenant_owner";

  if (role === "tenant_admin") {
    test(privacyExportCaptureTitle, async ({ page }, info) => {
      await capturePrivacyDialogs(page, locale, info.project.name, role);
    });
  }
  if (owner) {
    // Keep owner-only captures on shard 3 (#527) with genuine desktop and phone contexts.
    test(
      ownerPrivacyCaptureTitle,
      { tag: ["@tablet", "@tablet-only"] },
      async ({ browser }) => {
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
            await capturePrivacyDialogs(page, locale, name, role);
          } finally {
            await page.close();
          }
        }
      },
    );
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
        await page.route(`**${path}`, (route) =>
          empty && route.request().method() === "GET"
            ? route.fulfill({ json: [] })
            : route.fallback(),
        );
      }

      await page.goto("/app?view=settings");
      await expect(
        page.locator('[data-application-ready="true"]'),
      ).toBeVisible();
      const tab = page.getByRole("tab", {
        name: t("tenant.settings.sections.privacy"),
        exact: true,
      });
      if (!canRead) {
        await expect(tab).toHaveCount(0);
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
      await tab.click();
      const panel = page.getByRole("tabpanel", {
        name: t("tenant.settings.sections.privacy"),
      });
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
      await tab.click();
      await expect(
        panel.getByRole("heading", {
          name: t("tenant.privacy.requests.title"),
        }),
      ).toBeVisible();
      await expect(
        panel.getByRole("heading", { name: t("tenant.privacy.holds.title") }),
      ).toBeVisible();
      await expect(panel.getByRole("table")).toHaveCount(2);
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
        for (const name of [
          t("tenant.privacy.policy.resolvedDays"),
          t("tenant.privacy.policy.mediaDays"),
          t("tenant.privacy.policy.diagnosticHours"),
          t("tenant.privacy.policy.exportHours"),
        ]) {
          const field = panel.getByRole("spinbutton", { name });
          await expect(field).toBeVisible();
          await expect(field).not.toBeEditable();
        }
        await expect(
          panel.getByRole("combobox", {
            name: t("tenant.privacy.policy.lifecycle"),
          }),
        ).toBeDisabled();
        await expect(
          panel.getByRole("button", {
            name: t("tenant.privacy.policy.includeOpenAria"),
            exact: true,
          }),
        ).toBeDisabled();
        await expect(
          panel.getByRole("button", {
            name: t("tenant.privacy.action.savePolicy"),
            exact: true,
          }),
        ).toBeDisabled();
        expect(policyWrites).toEqual([]);
      }
    });

    if (canExport) {
      test(
        "inspects and recovers exports from the requests table",
        { tag: owner ? "@desktop-only" : [] },
        async ({ page }) => {
          await page.goto("/app?view=settings");
          await expect(
            page.locator('[data-application-ready="true"]'),
          ).toBeVisible();
          await page
            .getByRole("tab", {
              name: t("tenant.settings.sections.privacy"),
              exact: true,
            })
            .click();
          const panel = page.getByRole("tabpanel", {
            name: t("tenant.settings.sections.privacy"),
          });
          await page.route(`**${readyExport}`, async (route) => {
            const response = await route.fetch();
            await route.fulfill({
              response,
              json: { ...(await response.json()), created_at: createdAt },
            });
          });
          const readyRow = panel
            .getByRole("row")
            .filter({ hasText: "ABC1234567" });
          await readyRow
            .getByRole("button", {
              name: t("tenant.privacy.action.inspect"),
              exact: true,
            })
            .click();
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
            .getByRole("row")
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

        await page.goto("/app?view=settings");
        await expect(
          page.locator('[data-application-ready="true"]'),
        ).toBeVisible();
        const tab = page.getByRole("tab", {
          name: t("tenant.settings.sections.privacy"),
          exact: true,
        });
        await tab.click();
        const panel = page.getByRole("tabpanel", {
          name: t("tenant.settings.sections.privacy"),
        });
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
        await expect(resolved).toHaveValue("365");
        await expect(media).toHaveValue("90");
        for (const [field, label, valid] of [
          [resolved, t("tenant.privacy.policy.resolvedRetention"), "1"],
          [media, t("tenant.privacy.policy.mediaRetention"), "3650"],
        ] as const) {
          for (const invalid of ["0", "3651"]) {
            await field.fill(invalid);
            await expect(save).toBeDisabled();
            await expect(
              panel.getByText(
                t("tenant.privacy.validation.range", {
                  name: label,
                  min: formatNumber(1, locale),
                  max: formatNumber(3650, locale),
                }),
                { exact: true },
              ),
            ).toBeVisible();
          }
          await field.fill(valid);
          await expect(save).toBeEnabled();
        }
        expect(writes).toEqual([]);

        await save.click();
        await expect(saved).toBeVisible();
        await expect(save).toBeDisabled();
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
        await tab.click();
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
        await expect(save).toBeDisabled();
      });

      test("rejects wrong deletion confirmation and blocks deletion under an active legal hold", async ({
        page,
      }, info) => {
        const reference = `PRIVACY-HOLD-${info.project.name}`;
        const reason = "Preserve synthetic case evidence";
        const submitted: unknown[] = [];
        page.on("request", (request) => {
          if (
            request.method() === "POST" &&
            new URL(request.url()).pathname === requestsPath
          ) {
            submitted.push(request.postDataJSON());
          }
        });

        await page.goto("/app?view=settings");
        const workspace = await waitForTenantView(page, "settings");
        await expect(page.locator("html")).toHaveAttribute(
          "dir",
          locale === "ar" ? "rtl" : "ltr",
        );
        await workspace
          .getByRole("tab", {
            name: t("tenant.settings.sections.privacy"),
            exact: true,
          })
          .click();
        const panel = workspace.getByRole("tabpanel", {
          name: t("tenant.settings.sections.privacy"),
        });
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
        const holdRow = panel.getByRole("row").filter({ hasText: reference });
        await expect(holdRow.getByText(reason, { exact: true })).toBeVisible();

        await panel
          .getByRole("button", {
            name: t("tenant.privacy.action.requestDeletion"),
            exact: true,
          })
          .click();
        const deletion = panel.getByRole("dialog", {
          name: t("tenant.privacy.requestDialog.deleteTitle"),
        });
        await deletion.locator("#privacy-request-target").fill(reference);
        const confirmation = deletion.getByRole("textbox", {
          name: t("tenant.privacy.requestDialog.confirmationAria", {
            phrase: "DELETE",
          }),
        });
        const submit = deletion.getByRole("button", {
          name: t("tenant.privacy.action.permanentDelete"),
          exact: true,
        });
        await confirmation.fill("DELETE");
        await expect(submit).toBeEnabled();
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

        await holdRow
          .getByRole("button", {
            name: t("tenant.privacy.action.release"),
            exact: true,
          })
          .click();
        const release = panel.getByRole("dialog", {
          name: t("tenant.privacy.release.title"),
        });
        await release
          .getByRole("button", {
            name: t("tenant.privacy.action.releaseHold"),
            exact: true,
          })
          .click();
        await expect(
          panel.getByText(t("tenant.privacy.notice.holdReleased"), {
            exact: true,
          }),
        ).toBeVisible();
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

        await page.goto("/app?view=settings");
        await expect(
          page.locator('[data-application-ready="true"]'),
        ).toBeVisible();
        const tab = page.getByRole("tab", {
          name: t("tenant.settings.sections.privacy"),
          exact: true,
        });
        const exportButton = page.getByRole("button", {
          name: t("tenant.privacy.action.requestExport"),
          exact: true,
        });
        const dialog = page.getByRole("dialog", {
          name: t("tenant.privacy.requestDialog.exportTitle"),
        });
        await tab.click();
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
        await tab.click();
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
          page.getByRole("row").filter({ hasText: reference }),
        ).toHaveCount(1);
        expect(submissions).toHaveLength(1);
      });
    }
  });
}
