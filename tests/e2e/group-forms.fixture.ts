import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { expectFieldError } from "./field-errors";
import { expectFocusOn, runHeldAction } from "./held-action";

// Issues 1516 and 1529 on a group's setup. Runs as an administrator, who may configure
// groups; the owner shards have no spare time.
const bindingPath = "/api/groups/grp_riyadh/binding";
const historyPath = "/api/group-workspace/groups/grp_riyadh";
const catalogPath = "/api/zammad/routing-catalogs";
const groupName = "Riyadh · Field team";

export function registerGroupFormJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));
  const number = (value: number) => formatNumber(value, locale);
  const openGroup = async (page: Page) => {
    await open(page, "groups");
    await page
      .getByRole("button", {
        name: t("tenant.group.configureNamed", { name: groupName }),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator("#group-rule-set")).toBeVisible();
    return dialog;
  };
  const tab = (dialog: Locator, name: "cases" | "access") =>
    dialog.getByRole("tab", { name: t(`groupSetup.tab.${name}`), exact: true });

  test("group setup opens the tab and section of the first rejected field, then keeps focus while it saves", async ({
    page,
  }) => {
    const writes: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (
        request.method() !== "GET" &&
        [bindingPath, historyPath].includes(pathname)
      )
        writes.push(pathname);
    });
    const dialog = await openGroup(page);
    const save = dialog.locator('.group-drawer-footer button[type="submit"]');
    const more = dialog.locator("details").first();
    const name = dialog.locator("#group-wasalx-name");
    const references = dialog.locator("#group-max-identifiers");
    const retention = dialog.locator("#group-history-retention");
    const range = (key: "identifierLimit" | "retention", max: number) =>
      t(`tenant.group.configuration.blockers.${key}`, {
        min: number(1),
        max: number(max),
      });
    await expect(save).toBeDisabled();
    await more.locator("summary").click();
    await name.fill(" ");
    await references.fill("101");
    await more.locator("summary").click();
    await tab(dialog, "access").click();
    await retention.fill("0");

    await save.click();
    await expect(tab(dialog, "cases")).toHaveAttribute("aria-selected", "true");
    await expectFieldError(
      locale,
      dialog,
      name,
      "group-wasalx-name-error",
      t("tenant.group.configuration.blockers.name"),
      "group-wasalx-name-error group-wasalx-name-help",
    );
    await expectFieldError(
      locale,
      dialog,
      references,
      "group-max-identifiers-error",
      range("identifierLimit", 100),
    );
    await expectFocusOn(page, name);
    await expectAxeClean(page);

    await name.fill(`${groupName} 2`);
    await references.fill("20");
    await save.click();
    await expect(tab(dialog, "access")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expectFieldError(
      locale,
      dialog,
      retention,
      "group-history-retention-error",
      range("retention", 3650),
      "group-history-retention-error group-history-retention-help",
    );
    await expectFocusOn(page, retention);
    expect(writes).toEqual([]);

    // One Save writes both records; the button is busy until the second answer.
    await retention.fill("41");
    await runHeldAction(page, save, {
      path: historyPath,
      method: "PUT",
      settled: async () => {
        await expect(save).toBeDisabled();
        const result = dialog.locator(".group-drawer-footer > span");
        await expect(result).toHaveText(
          t("tenant.group.configuration.footer.saved"),
        );
        await expectFocusOn(page, result);
      },
    });
    expect(writes).toEqual([bindingPath, historyPath]);
  });

  test("group access and the team list keep focus while they change and load", async ({
    page,
  }) => {
    let failed = false;
    await page.route(`**${catalogPath}`, (route) => {
      if (failed) return route.fallback();
      failed = true;
      expectFailure(page, catalogPath, 503);
      return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
    });
    const grant = {
      id: "99000000-0000-4000-8000-000000000001",
      subject_type: "TEAM",
      subject_external_id: "3",
    };
    let grants = [grant];
    await page.route(`**${historyPath}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      return route.fulfill({
        response,
        json: { ...(await response.json()), visibility: "RESTRICTED", grants },
      });
    });
    const dialog = await openGroup(page);
    await runHeldAction(
      page,
      dialog.locator(".routing-catalog-status").getByRole("button"),
      {
        path: catalogPath,
        method: "GET",
        settled: () => expectFocusOn(page, tab(dialog, "cases")),
      },
    );

    await tab(dialog, "access").click();
    const rows = dialog.locator(".group-history-grants > div");
    const team = dialog.locator("#group-history-subject");
    const add = dialog.locator(
      ".group-history-access .group-config-grid > button",
    );
    await add.click();
    await expectFieldError(
      locale,
      dialog,
      team,
      "group-history-subject-error",
      t("tenant.group.configuration.blockers.destination"),
    );
    await expectFocusOn(page, team);
    await team.fill("Riyadh");
    await dialog.getByRole("option", { name: /Riyadh Operations/u }).click();
    await runHeldAction(page, add, {
      path: `${historyPath}/grants`,
      respond: (route) => {
        grants = [grant, { ...grant, id: "99-new", subject_external_id: "2" }];
        return route.fulfill({ json: grants[1] });
      },
      settled: async () => {
        await expect(rows).toHaveCount(2);
        await expect(add).not.toHaveAttribute("aria-busy");
        await expectFocusOn(page, add);
      },
    });
    await runHeldAction(page, rows.first().getByRole("button"), {
      path: `${historyPath}/grants/${grant.id}`,
      method: "DELETE",
      respond: (route) => {
        grants = grants.slice(1);
        return route.fulfill({ json: { revoked: true } });
      },
      settled: async () => {
        await expect(rows).toHaveCount(1);
        await expectFocusOn(
          page,
          dialog
            .getByRole("status")
            .filter({ hasText: t("tenant.group.history.access.revoked") }),
        );
      },
    });
  });
}
