import { setTheme } from "./shell";
import { expect, test, type Locator } from "@playwright/test";
import type {
  MetaCostStatementSummary,
  MetaCostUsageSnapshot,
} from "../../packages/core/src/meta-cost";
import { formatNativeDateValue } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import {
  journeyCapturePath,
  metaCostCaptureTitle,
} from "./journey-captures.mjs";
import {
  waitForConnectionsDataServices,
  waitForTenantView,
} from "./tenant-view-ready";
import { captureViewport } from "./viewport-capture";
import { frameDateFields } from "./native-date-frame";

const account = "31000000-0000-4000-8000-000000000001";
const statement: MetaCostStatementSummary = {
  id: "31000000-0000-4000-8000-000000000003",
  purpose: "UPSTREAM_CHARGE",
  basisKind: "UPSTREAM_SOURCE",
  evidenceMode: "SIMULATED",
  currency: "USD",
  periodFrom: "2026-10-01T00:00:00.000Z",
  periodTo: "2026-11-01T00:00:00.000Z",
  amount: "12345678901234567891.01",
  quantity: null,
  coverage: "ACCOUNT_PERIOD_SOURCE_CONFIRMED",
  publishedAt: "2026-11-02T00:00:00.000Z",
  predecessorId: null,
  publicationSha256: "a".repeat(64),
  superseded: false,
  sourceAvailability: "RETAINED_RESTRICTED",
};

// Design captures for the tenant cost screens. A tenant administrator produces
// them so the owner shard budget (#527) is unchanged.
export function registerMetaCostCaptures(
  usageFor: (accountId: string, count?: number) => MetaCostUsageSnapshot,
) {
  if ((process.env.WASALX_E2E_ROLE ?? "tenant_owner") !== "tenant_admin")
    return;
  const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
  const t = createTranslator(getMessages(locale));

  for (const theme of ["dark", "light"] as const) {
    test(`${metaCostCaptureTitle} in ${theme}`, async ({ page }, testInfo) => {
      await page.clock.setFixedTime(new Date("2026-10-15T12:00:00.000Z"));
      const usage = usageFor(account, 3);
      await page.route("**/api/meta-costs/**", (route) => {
        const url = new URL(route.request().url());
        const current = url.searchParams.get("accountId") === account;
        switch (url.pathname) {
          case "/api/meta-costs/accounts":
            return route.fulfill({
              json: [{ id: account, names: ["Customer service"] }],
            });
          case "/api/meta-costs/usage":
            return route.fulfill({
              json: current
                ? usage
                : {
                    ...usage,
                    accountId: null,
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
                  adjustments: [
                    {
                      statementVersionId:
                        "31000000-0000-4000-8000-000000000005",
                      amount: "-0.12",
                      treatment: "INCLUDED_IN_REPLACEMENT",
                    },
                  ],
                  upstreamPublications: [],
                },
              },
            });
          default:
            throw new Error(`Unexpected Meta cost request: ${url.pathname}`);
        }
      });

      if (theme === "light") {
        // Switch theme before holding the Connections chunk so setTheme's networkidle wait cannot deadlock.
        await page.goto("/app");
        await expect(
          page.locator('[data-application-ready="true"]'),
        ).toBeVisible();
        await setTheme(page, "light");
      }
      // Exercise the ordering where Meta costs renders before the lazy panel above it (#1469).
      const dataServicesChunk = Promise.withResolvers<void>();
      let dataServicesChunkHeld = false;
      await page.route(
        /\/(?:ClientRouting|ConnectedDataServices)-[^/]+\.js$/,
        async (route) => {
          dataServicesChunkHeld = true;
          await dataServicesChunk.promise;
          await route.continue();
        },
      );
      await page.goto("/app?view=connections");
      const main = await waitForTenantView(page, "connections");
      const application = page.locator('[data-application-ready="true"]');
      await expect(application).toHaveAttribute("data-locale", locale);
      await expect(application).toHaveCSS("color-scheme", theme);

      const summary = main
        .locator("summary")
        .filter({ hasText: t("cost.title") });
      try {
        await summary.click();
        const cost = summary.locator("..");
        await expect(
          cost.getByText(t("cost.empty"), { exact: true }),
        ).toBeVisible();
        await cost
          .getByRole("combobox", { name: t("cost.account"), exact: true })
          .selectOption(account);
        const table = cost.getByRole("table", {
          name: t("cost.tableCaption"),
          exact: true,
        });
        await expect(table.locator("tbody").getByRole("row")).toHaveCount(3);
        const history = cost.getByRole("region", {
          name: t("cost.statement.title"),
          exact: true,
        });
        await expect(
          history.getByText(`USD ${statement.amount}`, { exact: true }),
        ).toBeVisible();
        await expect(cost.getByRole("status")).toHaveCount(0);
        await expect
          .poll(() => dataServicesChunkHeld, {
            message: "Data services chunk is held while Meta costs are visible",
          })
          .toBe(true);
      } finally {
        dataServicesChunk.resolve();
      }
      await waitForConnectionsDataServices(main);
      const cost = summary.locator("..");
      const table = cost.getByRole("table", {
        name: t("cost.tableCaption"),
        exact: true,
      });
      const history = cost.getByRole("region", {
        name: t("cost.statement.title"),
        exact: true,
      });
      // Require every detail marked as fully visible to fit in the same frame (#1453).
      const capture = (
        name: string,
        subject: Locator,
        details: Locator[],
        fullyVisible: Locator[],
      ) =>
        captureViewport(page, subject, details, {
          fullyVisible,
          path: journeyCapturePath(name, testInfo.project.name, theme, locale),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });

      // #1445: the period fields show their values in the page locale below them.
      await cost
        .getByRole("combobox", {
          name: t("officialAdmin.costs.month"),
          exact: true,
        })
        .selectOption("custom");
      const period = (["cost.from", "cost.to"] as const).map((key) =>
        cost.getByLabel(t(key), { exact: true }),
      );
      const periodLines = ["2026-10-01T00:00", "2026-11-01T00:00"].map(
        (value) => formatNativeDateValue(value, "datetime-local", locale),
      );
      const shownLines: Locator[] = [];
      for (const [index, field] of period.entries()) {
        await expect(field).toHaveAccessibleDescription(periodLines[index]);
        const shown = page.locator(
          `[id="${await field.getAttribute("aria-describedby")}"]`,
        );
        await expect(shown).toHaveText(periodLines[index]);
        shownLines.push(shown);
      }
      // Both period inputs and both value lines must be whole in the frame (ratio 1), not
      // merely touching it: centre the period row, then prove each part again at capture time.
      const periodParts = [...period, ...shownLines];
      await frameDateFields(shownLines[1].locator("xpath=../.."), periodParts);
      await capture("meta-cost-period", shownLines[1], periodParts, periodParts);

      const usageRows = table.locator("tbody").getByRole("row");
      const usageAmounts = usage.rows.map((row, index) =>
        usageRows
          .nth(index)
          .getByText(`${row.currency} ${row.amount}`, { exact: true }),
      );
      expect(usageAmounts).toHaveLength(3);
      await capture(
        "meta-cost-usage",
        table,
        [usageRows.first(), usageRows.last()],
        usageAmounts,
      );

      // On a phone the open details fill the screen, so the statement's own row proves its amount first.
      const statementAmount = history.getByText(`USD ${statement.amount}`, {
        exact: true,
      });
      await history
        .locator("tbody")
        .getByRole("row")
        .first()
        .scrollIntoViewIfNeeded();
      await expect(statementAmount, "statement amount").toBeInViewport({
        ratio: 1,
      });
      await history
        .getByRole("button", { name: t("cost.statement.details"), exact: true })
        .click();
      const detail = history.getByRole("region", {
        name: t("cost.statement.details"),
        exact: true,
      });
      const difference = detail.getByText("USD 0.886544", { exact: true });
      const adjustment = detail.getByText("USD -0.12", { exact: true });
      await expect(difference).toBeVisible();
      await expect(adjustment).toBeVisible();
      await capture(
        "meta-cost-statements",
        detail,
        [difference, adjustment],
        testInfo.project.name === "mobile-390"
          ? [difference, adjustment]
          : [statementAmount, adjustment],
      );
    });
  }
}
