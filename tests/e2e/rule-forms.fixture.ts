import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages, type MessageKey } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { expectFieldError } from "./field-errors";
import { expectFocusOn, runHeldAction } from "./held-action";

// Issues 1516 and 1529 on the case rule editor and its versions. Every write is answered
// here. Runs as an administrator, who may write rules; the owner shards have no spare time.
const setsPath = "/api/rule-sets";
const retired = "62000000-0000-4000-8000-000000000001";
const draft = "62000000-0000-4000-8000-000000000003";

export function registerRuleFormJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));
  const button = (scope: Page | Locator, key: MessageKey) =>
    scope.getByRole("button", { name: t(key), exact: true });
  // A running action shows another label, so its button is found by either one.
  const action = (scope: Locator, idle: MessageKey, running: MessageKey) =>
    scope
      .getByRole("button", { name: t(idle), exact: true })
      .or(scope.getByRole("button", { name: t(running), exact: true }));
  const openVersions = async (page: Page) => {
    await button(page, "tenant.rules.compareVersions").click();
    return page.getByRole("dialog", {
      name: t("tenant.rules.governance.title"),
      exact: true,
    });
  };

  test("a new case rule names each rejected field and keeps focus while it is tried and published", async ({
    page,
  }) => {
    const writes: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() === "POST" && pathname.startsWith("/api/rule"))
        writes.push(pathname);
    });
    await open(page, "rules");
    await page
      .getByRole("button", { name: t("tenant.rules.new") })
      .first()
      .click();
    const editor = page.getByRole("region", {
      name: t("library.rule.newTitle"),
      exact: true,
    });
    const text = (key: MessageKey) =>
      editor.getByRole("textbox", { name: t(key), exact: true });
    const publish = action(
      editor,
      "library.rule.publish",
      "tenant.rules.actions.saving",
    );
    const tryIt = action(
      editor,
      "tenant.rules.actions.runSafeTest",
      "tenant.rules.actions.testingSafely",
    );
    const name = text("tenant.rules.modal.name");
    const sample = text("tenant.rules.modal.representativeMessage");
    const digits = editor.getByRole("spinbutton", {
      name: t("tenant.rules.modal.digitLength"),
      exact: true,
    });
    const expectError = async (field: Locator, message: string) =>
      expectFieldError(
        locale,
        editor,
        field,
        `${await field.getAttribute("id")}-error`,
        message,
      );
    const enter = t("automation.fields.enter");
    // A list of its own has no other rules to compare with, so a try sends one request.
    await editor
      .getByRole("combobox", { name: t("library.rule.addTo"), exact: true })
      .selectOption("new");

    await publish.click();
    await expectError(name, enter);
    await expectError(sample, t("tenant.rules.errors.testBeforeSave"));
    await expectFocusOn(page, name);
    await expectAxeClean(page);

    await name.fill("Request number");
    await sample.fill("  ");
    await tryIt.click();
    await expectError(sample, enter);
    await expect(name).not.toHaveAttribute("aria-invalid");
    await expectFocusOn(page, sample);

    await sample.fill("Please check REQ1234");
    await editor
      .getByRole("combobox", {
        name: t("tenant.rules.modal.matcherType"),
        exact: true,
      })
      .selectOption("prefix_length");
    await digits.fill("65");
    await tryIt.click();
    const prefix = text("tenant.rules.modal.prefix");
    await expectError(prefix, enter);
    await expectError(
      digits,
      t("automation.fields.integer", {
        min: formatNumber(1, locale),
        max: formatNumber(64, locale),
      }),
    );
    await expectFocusOn(page, prefix);
    expect(writes).toEqual([]);

    await prefix.fill("REQ");
    await digits.fill("4");
    await runHeldAction(page, tryIt, {
      path: "/api/rules/test",
      settled: async () => {
        await expect(
          editor.getByText(t("tenant.rules.modal.testPassed"), { exact: true }),
        ).toBeVisible();
        await expectFocusOn(page, tryIt);
      },
    });
    await runHeldAction(page, publish, {
      path: "/api/rules",
      respond: (route) => {
        expectFailure(page, "/api/rules", 503);
        return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      },
      settled: async () => {
        await expect(editor.getByRole("alert")).toBeVisible();
        await expectFocusOn(page, publish);
      },
    });

    // A group command adds its own fields; only publishing asks for them.
    await editor
      .getByRole("switch", { name: t("tenant.rules.command.enable") })
      .check();
    await text("tenant.rules.command.successReply").fill("");
    await publish.click();
    await expectError(text("tenant.rules.command.successReply"), enter);
    await expectError(sample, t("tenant.rules.errors.testBeforeSave"));
    await expectFocusOn(page, sample);
  });

  test("rule versions keep focus while they load, compare, copy, restore and publish", async ({
    page,
  }) => {
    let failed = false;
    let published = false;
    await page.route(
      (url) => url.pathname === setsPath && !url.searchParams.has("state"),
      async (route) => {
        if (!failed) {
          failed = true;
          expectFailure(page, `${setsPath}?limit=200`, 503);
          return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
        }
        const response = await route.fetch();
        const rows = (await response.json()) as { id: string }[];
        return route.fulfill({
          response,
          json: rows.map((row) =>
            published && row.id === draft ? { ...row, state: "ACTIVE" } : row,
          ),
        });
      },
    );
    await page.route(`**${setsPath}/*/readiness`, (route) =>
      route.fulfill({
        json: { ready: true, enabledRuleCount: 2, checkedExamples: 2 },
      }),
    );
    await open(page, "rules");
    const versions = await openVersions(page);
    const heading = versions.getByRole("heading", { level: 2 });
    const notice = versions.locator(".settings-feedback.success");
    const row = (id: string) => versions.locator(`#rule-version-${id}`);

    await runHeldAction(page, versions.getByRole("alert").getByRole("button"), {
      path: setsPath,
      method: "GET",
      settled: async () => {
        await expect(row(draft)).toBeVisible();
        await expectFocusOn(page, heading);
      },
    });
    // Its label says "Refreshing" while it runs.
    const refresh = versions.locator(
      ".rule-version-list > .connection-detail-section-head button",
    );
    await runHeldAction(page, refresh, {
      path: setsPath,
      method: "GET",
      settled: async () => {
        await expect(refresh).not.toHaveAttribute("aria-busy");
        await expectFocusOn(page, refresh);
      },
    });
    const compare = versions.locator(".rule-compare-selectors > button");
    await runHeldAction(page, compare, {
      path: `${setsPath}/compare`,
      method: "GET",
      settled: async () => {
        await expect(versions.locator(".rule-comparison-result")).toBeVisible();
        await expectFocusOn(page, compare);
      },
    });
    const copy = row(retired).getByRole("button").first();
    await runHeldAction(page, copy, {
      path: `${setsPath}/${retired}/clone`,
      respond: (route) => route.fulfill({ json: { resultId: draft } }),
      settled: async () => {
        await expect(notice).toContainText(t("tenant.rules.notice.cloned"));
        await expect(copy).not.toHaveAttribute("aria-busy");
        await expectFocusOn(page, copy);
      },
    });

    const restore = button(
      row(retired),
      "tenant.rules.actions.rollbackEllipsis",
    );
    await restore.click();
    const confirmation = versions.getByRole("alertdialog");
    const confirm = confirmation.locator(".modal-actions button").last();
    const phrase = confirmation.getByRole("textbox", {
      name: t("tenant.rules.operation.confirmationLabel"),
      exact: true,
    });
    await expect(phrase).toHaveAccessibleDescription(
      new RegExp(t("tenant.rules.operation.rollbackConfirmation"), "u"),
    );
    await expect(
      confirmation.getByText(t("tenant.rules.readiness.passed"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(confirm).toBeDisabled();
    await phrase.fill("ROLLBACK");
    await runHeldAction(page, confirm, {
      path: `${setsPath}/${retired}/rollback`,
      respond: (route) => route.fulfill({ json: {} }),
      settled: async () => {
        await expect(confirmation).toHaveCount(0);
        await expect(refresh).not.toHaveAttribute("aria-busy");
        await expectFocusOn(page, restore);
      },
    });

    // Publishing a draft removes the button that opened its confirmation.
    const publish = button(row(draft), "tenant.rules.actions.activateEllipsis");
    await publish.click();
    await runHeldAction(page, confirm, {
      path: `${setsPath}/${draft}/activate`,
      respond: (route) => {
        published = true;
        return route.fulfill({ json: {} });
      },
      settled: async () => {
        await expect(publish).toHaveCount(0);
        await expectFocusOn(page, notice);
      },
    });
  });

  test("the last page of rule versions moves focus to its first row", async ({
    page,
  }) => {
    const version = (number: number) => ({
      id: `62000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
      family_id: "61000000-0000-4000-8000-000000000001",
      name: "Operational references",
      version: number,
      state: "RETIRED",
      revision: 1,
      rules: [],
    });
    await page.route(
      (url) => url.pathname === setsPath,
      (route) =>
        route.fulfill({
          json: new URL(route.request().url()).searchParams.has("before")
            ? [version(1)]
            : Array.from({ length: 200 }, (_, index) => version(201 - index)),
        }),
    );
    await open(page, "rules");
    const versions = await openVersions(page);
    const older = versions.locator(".audit-pagination button");
    await runHeldAction(page, older, {
      path: setsPath,
      method: "GET",
      settled: async () => {
        await expect(older).toHaveCount(0);
        await expectFocusOn(
          page,
          versions.locator(`#rule-version-${version(1).id}`),
        );
      },
    });
  });
}
