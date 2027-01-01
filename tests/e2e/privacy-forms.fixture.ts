import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { expectFieldError } from "./field-errors";
import { expectFocusOn, runHeldAction } from "./held-action";
import { openSettingsSection } from "./tenant-view-ready";

// Issues 1516 and 1529 on the privacy request forms an administrator may use. The owner's
// hold and deletion dialogs run on the same components in tests/privacy-form-browser.mjs.
const requestsPath = "/api/privacy/requests";
const failedExport = `${requestsPath}/72000000-0000-4000-8000-000000000003`;

export function registerPrivacyFormJourneys(
  locale: Locale,
  role: string,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

  test("a correction request submits the neutral lifecycle type", async ({
    page,
  }) => {
    const writes: unknown[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === requestsPath
      )
        writes.push(request.postDataJSON());
    });
    const panel = await openSettingsSection(page, "privacy");
    const correction = {
      name: t("people.roles.may.privacy:correction"),
      exact: true,
    };
    await panel.getByRole("button", correction).click();
    const dialog = page.getByRole("dialog", correction);
    await dialog.locator("#privacy-request-target").fill("ABC2760001");
    await expect(dialog.locator(".privacy-confirm-input")).toHaveCount(0);
    await expect(
      dialog.getByText(t("tenant.privacy.requestDialog.irreversible"), {
        exact: true,
      }),
    ).toHaveCount(0);
    await dialog
      .getByRole("button", {
        name: t("tenant.privacy.action.requestCorrection"),
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toEqual([
      {
        requestType: "CORRECTION",
        scopeType: "REFERENCE",
        scopeValue: "ABC2760001",
      },
    ]);
    await expect(
      panel.getByText(t("tenant.privacy.notice.correctionSubmitted"), {
        exact: true,
      }),
    ).toBeVisible();

    // Open the newest request, including when another viewport used the same reference.
    const newest = panel
      .getByRole("region", {
        name: t("tenant.privacy.requests.title"),
        exact: true,
      })
      .getByRole("listitem")
      .first();
    await newest.getByRole("button", { name: /ABC2760001/u }).click();
    const detail = page.getByRole("dialog", {
      name: t("tenant.privacy.detail.title"),
      exact: true,
    });
    await expect(
      detail.getByText(t("tenant.privacy.request.correction"), { exact: true }),
    ).toBeVisible();
    await expect(detail.getByRole("listitem")).toHaveText([
      new RegExp(t("security.privacy.step.received"), "u"),
      t("tenant.status.inProgress"),
      t("tenant.privacy.stage.completed"),
    ]);
  });

  test("a privacy export names what its target needs and keeps focus through a lost answer and its recovery", async ({
    page,
  }) => {
    const writes: unknown[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === requestsPath
      )
        writes.push(request.postDataJSON());
    });
    const panel = await openSettingsSection(page, "privacy");
    await panel
      .getByRole("button", {
        name: t("tenant.privacy.action.requestExport"),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.privacy.requestDialog.exportTitle"),
      exact: true,
    });
    const target = dialog.locator("#privacy-request-target");
    const submit = dialog.locator("form > .modal-actions > button").last();
    const check = dialog.locator(".privacy-dialog-wide > button");
    const expectTargetError = async (key: MessageKey) => {
      await expectFieldError(
        locale,
        dialog,
        target,
        "privacy-request-target-error",
        t(key),
        "privacy-request-target-error privacy-request-target-help",
      );
      await expectFocusOn(page, target);
    };
    await submit.click();
    await expectTargetError("automation.fields.enter");
    await expectAxeClean(page);

    // Another kind of data starts clean, and asks for a checked case.
    await dialog.getByRole("combobox").selectOption("ZAMMAD_TICKET");
    await expect(target).not.toHaveAttribute("aria-invalid");
    await check.click();
    await expectTargetError("tenant.privacy.target.caseInvalid");
    await target.fill("1042");
    await submit.click();
    await expectTargetError("tenant.privacy.target.caseUnchecked");
    expect(writes).toEqual([]);

    await runHeldAction(page, check, {
      path: "/api/privacy/target",
      respond: (route) =>
        route.fulfill({
          json: {
            scope_type: "ZAMMAD_TICKET",
            display: "#1042 · Delivery request",
            selection_sha256: "a".repeat(64),
          },
        }),
      settled: async () => {
        await expect(dialog.locator(".privacy-target-readback")).toBeVisible();
        await expect(target).not.toHaveAttribute("aria-invalid");
        await expectFocusOn(page, check);
      },
    });
    // Enter in the field submits, and the fields turn off while the request runs.
    await runHeldAction(page, submit, {
      from: target,
      path: requestsPath,
      respond: (route) => {
        expectFailure(page, requestsPath, 502);
        return route.fulfill({ status: 502, json: { code: "UNAVAILABLE" } });
      },
      settled: async () => {
        await expect(submit).toBeDisabled();
        await expectFocusOn(page, dialog.getByRole("alert"));
      },
    });
    expect(writes).toEqual([
      {
        requestType: "EXPORT",
        scopeType: "ZAMMAD_TICKET",
        scopeValue: "1042",
        selection_sha256: "a".repeat(64),
      },
    ]);

    const recovery = (key: "check" | "cancel") =>
      dialog.getByRole("button", {
        name: t(`tenant.privacy.recovery.${key}`),
        exact: true,
      });
    await runHeldAction(page, recovery("check"), {
      path: "/api/privacy/receipt",
      respond: (route) => route.fulfill({ json: { state: "UNKNOWN" } }),
      settled: async () => {
        await expect(recovery("check")).not.toHaveAttribute("aria-busy");
        await expectFocusOn(page, recovery("check"));
      },
    });
    await runHeldAction(page, recovery("cancel"), {
      path: "/api/privacy/receipt",
      respond: (route) =>
        route.fulfill({
          json: { state: "NOT_APPLIED", terminal: true, effect: "NONE" },
        }),
      settled: () =>
        expectFocusOn(
          page,
          dialog
            .getByRole("status")
            .filter({ hasText: t("tenant.privacy.recovery.cancelled") }),
        ),
    });
  });

  test("retrying a failed privacy export keeps focus until its dialog closes", async ({
    page,
  }) => {
    const panel = await openSettingsSection(page, "privacy");
    const retry = panel
      .getByRole("listitem")
      .filter({ hasText: "12025550100" })
      .getByRole("button", {
        name: t("tenant.privacy.action.retry"),
        exact: true,
      });
    await retry.click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.privacy.retry.exportTitle"),
      exact: true,
    });
    await runHeldAction(
      page,
      dialog.locator(".modal-actions > button").last(),
      {
        path: `${failedExport}/retry`,
        respond: (route) =>
          route.fulfill({
            status: 202,
            json: { id: failedExport.split("/").at(-1), state: "QUEUED" },
          }),
        settled: async () => {
          await expect(dialog).toHaveCount(0);
          await expect(retry).toHaveCount(0);
          await expectFocusOn(
            page,
            page.locator("main").getByRole("heading", { level: 1 }),
          );
        },
      },
    );
  });
}
