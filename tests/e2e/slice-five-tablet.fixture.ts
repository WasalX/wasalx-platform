import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type {
  MetaCostStatementSummary,
  MetaCostUsageSnapshot,
} from "../../packages/core/src/meta-cost";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { readStableLayout } from "../helpers/browser-readiness.mjs";
import { waitForTenantView } from "./tenant-view-ready";

const account = "31000000-0000-4000-8000-000000000001";
const retired = "31000000-0000-4000-8000-000000000002";
const period = {
  from: "2026-10-01T00:00:00.000Z",
  to: "2026-11-01T00:00:00.000Z",
};
const statement: MetaCostStatementSummary = {
  id: "31000000-0000-4000-8000-000000000003",
  purpose: "UPSTREAM_CHARGE",
  basisKind: "UPSTREAM_SOURCE",
  evidenceMode: "SIMULATED",
  currency: "USD",
  periodFrom: period.from,
  periodTo: period.to,
  amount: "12345678901234567891.01",
  quantity: null,
  coverage: "ACCOUNT_PERIOD_SOURCE_CONFIRMED",
  publishedAt: "2026-11-02T00:00:00.000Z",
  predecessorId: null,
  publicationSha256: "a".repeat(64),
  superseded: false,
  sourceAvailability: "RETAINED_RESTRICTED",
};
const statementCsv =
  '"id","amount","currency"\r\n' +
  `"${statement.id}","${statement.amount}","${statement.currency}"\r\n`;

export function registerSliceFiveTabletJourney(
  usageFor: (accountId: string) => MetaCostUsageSnapshot,
) {
  const role = process.env.WASALX_E2E_ROLE ?? "tenant_owner";
  // Keep tablet coverage within the planned owner shard budget.
  if (role === "tenant_owner") return;

  const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
  const canViewCost = role === "tenant_admin" || role === "auditor";
  const t = createTranslator(getMessages(locale));

  test(
    "tablet Meta costs preserve role access, exact usage and published statements",
    { tag: ["@tablet", "@tablet-only"] },
    async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-10-15T12:00:00.000Z"));
      const usage = usageFor(account);
      const reads: URL[] = [];
      await page.route("**/api/meta-costs/**", (route) => {
        const url = new URL(route.request().url());
        reads.push(url);
        if (!canViewCost) return route.fallback();
        const selected = url.searchParams.get("accountId");
        const current = selected === account;
        switch (url.pathname) {
          case "/api/meta-costs/accounts":
            return route.fulfill({
              json: [
                { id: account, names: ["Customer service"] },
                { id: retired, names: ["Retired account"] },
              ],
            });
          case "/api/meta-costs/usage":
            return route.fulfill({
              json: current
                ? usage
                : {
                    ...usage,
                    accountId: selected === "unattributed" ? null : selected,
                    selectedCount: 0,
                    rows: [],
                    totals: [],
                    coverage: [],
                  },
            });
          case "/api/meta-costs/statements":
            return route.fulfill({ json: current ? [statement] : [] });
          case `/api/meta-costs/statements/${statement.id}`:
            return route.fulfill({
              json: {
                id: statement.id,
                statement: {
                  quantity: null,
                  estimatedAmount: "12345678901234567890.123456",
                  difference: "0.886544",
                  adjustments: [],
                },
              },
            });
          case "/api/meta-costs/statement-export":
            return route.fulfill({
              contentType: "text/csv; charset=utf-8",
              body: statementCsv,
            });
          default:
            throw new Error(`Unexpected Meta cost request: ${url.pathname}`);
        }
      });

      await page.goto("/app?view=connections");
      const main = await waitForTenantView(page, "connections");
      expect(page.viewportSize()?.width).toBe(820);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      const panel = main.locator("details").filter({
        has: page.getByText(t("cost.title"), { exact: true }),
      });
      if (!canViewCost) {
        await expect(panel).toHaveCount(0);
        const query = new URLSearchParams({ accountId: account, ...period });
        for (const action of [
          "usage",
          "statements",
          "export",
          "statement-export",
        ]) {
          const response = await page.request.get(
            `/api/meta-costs/${action}?${query}`,
          );
          expect(response.status(), `${role} access to ${action}`).toBe(403);
        }
        expect(reads).toHaveLength(0);
        return;
      }

      await panel.locator("summary").click();
      await expect(
        panel.getByText(t("cost.empty"), { exact: true }),
      ).toBeVisible();
      const end = panel.getByLabel(t("cost.to"), { exact: true });
      const exportUsage = panel.getByRole("button", {
        name: t("cost.export"),
        exact: true,
      });
      await panel
        .getByRole("combobox", {
          name: t("officialAdmin.costs.month"),
          exact: true,
        })
        .selectOption("custom");
      const before = reads.length;
      await end.fill("2026-09-30T23:59");
      await expect(panel.getByRole("alert")).toHaveText(
        t("cost.invalidPeriod"),
      );
      await expect(exportUsage).toBeDisabled();
      expect(reads).toHaveLength(before);
      await end.fill("2026-11-01T00:00");

      const accounts = panel.getByRole("combobox", {
        name: t("cost.account"),
        exact: true,
      });
      await accounts.selectOption(account);
      const table = panel.getByRole("table", {
        name: t("cost.tableCaption"),
        exact: true,
      });
      const exactMoney = table.getByText("USD 12345678901234567890.12", {
        exact: true,
      });
      await expect(exactMoney).toBeVisible();
      await expect(exactMoney).toHaveAttribute("dir", "ltr");
      await expect(
        table.getByText(t("cost.mode.SIMULATED"), { exact: false }),
      ).toBeVisible();
      await expect(exportUsage).toBeEnabled();
      const history = panel.getByRole("region", {
        name: t("cost.statement.title"),
        exact: true,
      });
      await expect(
        history.getByText(`USD ${statement.amount}`, { exact: true }),
      ).toBeVisible();
      await history
        .getByRole("button", { name: t("cost.statement.details"), exact: true })
        .click();
      const detail = history.getByRole("region", {
        name: t("cost.statement.details"),
        exact: true,
      });
      await expect(
        detail.getByText(t("cost.statement.quantityUnknown"), { exact: false }),
      ).toBeVisible();
      await expect(
        detail.getByText("USD 0.886544", { exact: true }),
      ).toHaveAttribute("dir", "ltr");

      const download = page.waitForEvent("download");
      await history
        .getByRole("button", { name: t("cost.statement.export"), exact: true })
        .click();
      const file = await download;
      expect(file.suggestedFilename()).toBe("wasalx-cost-statements.csv");
      expect(await readFile((await file.path())!, "utf8")).toBe(statementCsv);
      for (const action of ["usage", "statements", "statement-export"]) {
        const request = reads
          .filter((url) => url.pathname === `/api/meta-costs/${action}`)
          .at(-1);
        expect(Object.fromEntries(request!.searchParams)).toEqual({
          accountId: account,
          ...period,
        });
      }
      expect(
        await readStableLayout(page, () =>
          page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth + 1,
          ),
        ),
      ).toBe(true);

      await accounts.selectOption(retired);
      await expect(
        history.getByText(t("cost.statement.empty"), { exact: true }),
      ).toBeVisible();
      await expect(detail).toHaveCount(0);
      await expect(table).toHaveCount(0);
    },
  );
}
