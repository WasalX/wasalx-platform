// The Billing page over the preview workspace's synthetic plan and invoices, for roles that may only read it.
// tests/billing-api.test.mjs and tests/billing-postgres.mjs cover the changes an owner makes.
import { expect, test } from "@playwright/test";
import { fixtureBillingOverview } from "../../lib/fixture-billing.ts";
import { formatBytes, formatNumber, isolate } from "../../lib/i18n/format.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { axeOnReady, readStableLayout } from "../helpers/browser-readiness.mjs";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";
import { waitForTenantView } from "./tenant-view-ready";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const role = process.env.WASALX_E2E_ROLE ?? "tenant_admin";
const t = createTranslator<Readonly<Record<string, string>>>(
  getMessages(locale),
);
const readerTest = ["tenant_admin", "auditor"].includes(role)
  ? test
  : test.skip;

test.beforeEach(async ({ page }) => {
  await installWorkspaceReadFixture(page, role);
});

readerTest(
  "tenant billing shows localized quota modes, thresholds and actual usage",
  async ({ page }) => {
    const overview = fixtureBillingOverview();
    const custom = {
      labelEn: "Outbound alerts (API)",
      labelAr: "التنبيهات الصادرة (API)",
    };
    overview.usage = [
      {
        key: "NUMBERS",
        kind: "COUNT",
        used: 79,
        limit: 100,
        enforcement: "OBSERVE",
      },
      {
        key: "OUTBOUND_MESSAGES",
        ...custom,
        kind: "PERIOD",
        used: 80,
        limit: 100,
        enforcement: "WARN",
        thresholdState: "WARNING",
        percentUsed: 80,
      },
      {
        key: "ACTIVE_GROUPS",
        kind: "COUNT",
        used: 5,
        limit: 5,
        enforcement: "BLOCK",
        thresholdState: "BLOCKED",
        percentUsed: 100,
      },
      {
        key: "INBOUND_MESSAGES",
        kind: "PERIOD",
        used: 125,
        limit: 100,
        enforcement: "NOTIFY",
      },
      {
        key: "TEAM_MEMBERS",
        kind: "COUNT",
        used: 0,
        limit: 0,
        enforcement: "BLOCK",
      },
      {
        key: "MEDIA_BYTES",
        kind: "PERIOD",
        used: 1024,
        limit: null,
        enforcement: null,
      },
    ];
    await page.route("**/api/billing/overview", (route) =>
      route.fulfill({ json: overview }),
    );
    await page.goto("/app?view=billing");
    const main = await waitForTenantView(page, "billing");
    const usage = main.getByRole("region", { name: t("billing.usage.title") });
    const rtl = locale === "ar";
    await expect(usage).toHaveCSS("direction", rtl ? "rtl" : "ltr");
    const customLabel = rtl ? custom.labelAr : custom.labelEn;
    await expect(usage.getByText(customLabel, { exact: true })).toHaveCSS(
      "unicode-bidi",
      "isolate",
    );
    await expect(usage.getByRole("meter")).toHaveCount(4);
    const row = (name: string) =>
      usage.getByRole("listitem").filter({
        has: page.getByText(name, { exact: true }),
      });
    const number = (value: number) => isolate(formatNumber(value, locale));
    const amount = (used: number, limit: number) =>
      t("billing.usage.of", { used: number(used), limit: number(limit) });
    for (const [name, mode, status, used, limit, percent] of [
      [t("billing.limit.numbers"), "OBSERVE", null, 79, 100, 79],
      [customLabel, "WARN", "warning", 80, 100, 80],
      [t("billing.limit.groups"), "BLOCK", "blocked", 5, 5, 100],
      [t("billing.limit.received"), "WARN", "reached", 125, 100, 125],
    ] as const) {
      const item = row(name);
      const meter = item.getByRole("meter", { name, exact: true });
      const modeText = t(`billing.usage.${mode}`);
      const statusText = status && t(`billing.usage.${status}`);
      const share = formatNumber(percent / 100, locale, { style: "percent" });
      const summary = `${amount(used, limit)} (${isolate(share)})`;
      await expect(item.getByText(modeText, { exact: true })).toBeVisible();
      if (statusText) {
        await expect(item.getByText(statusText, { exact: true })).toBeVisible();
      } else {
        await expect(item).toHaveAttribute("data-threshold", "OK");
      }
      await expect(item.locator("b")).toHaveText(summary);
      await expect(meter).toHaveAttribute("aria-valuemin", "0");
      await expect(meter).toHaveAttribute("aria-valuemax", String(limit));
      await expect(meter).toHaveAttribute(
        "aria-valuenow",
        String(Math.min(used, limit)),
      );
      await expect(meter).toHaveAttribute(
        "aria-valuetext",
        statusText
          ? `${summary} · ${modeText} · ${statusText}`
          : `${summary} · ${modeText}`,
      );
    }

    const zero = row(t("billing.limit.people"));
    await expect(zero.getByRole("meter")).toHaveCount(0);
    await expect(zero.locator("b")).toHaveText(amount(0, 0));
    await expect(zero.getByText(t("billing.usage.blocked"))).toBeVisible();
    const unlimited = row(t("billing.limit.media"));
    await expect(unlimited.getByRole("meter")).toHaveCount(0);
    await expect(unlimited.locator("b")).toHaveText(
      `${isolate(formatBytes(1024, locale))} · ${t("billing.plan.unlimited")}`,
    );
    await expect(unlimited.locator("[data-hue]")).toHaveCount(0);
    await expect(usage).not.toContainText(
      /OUTBOUND_MESSAGES|NOTIFY|NaN|Infinity/u,
    );

    const warning = usage.getByRole("meter", { name: customLabel });
    const layout = await readStableLayout(page, () =>
      warning.evaluate((meter) => {
        const track = meter.getBoundingClientRect();
        const fill = meter.firstElementChild!.getBoundingClientRect();
        const root = document.documentElement;
        return {
          fits: root.scrollWidth <= root.clientWidth,
          fraction: fill.width / track.width,
          leftGap: fill.left - track.left,
          rightGap: track.right - fill.right,
        };
      }),
    );
    expect(layout.fits).toBe(true);
    expect(layout.fraction).toBeCloseTo(0.8, 2);
    expect(rtl ? layout.rightGap : layout.leftGap).toBeCloseTo(0, 1);
    await axeOnReady(page, 'section[aria-labelledby="billing-usage-title"]');
  },
);

readerTest(
  "an administrator or auditor reads billing and opens an invoice but changes nothing",
  async ({ page }) => {
    await page.goto("/app?view=billing");
    await waitForTenantView(page, "billing");
    const main = page.getByRole("main");
    await expect(
      main.getByRole("heading", {
        name: t("billing.invoices.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(main.getByText(t("billing.ownerOnly"))).toBeVisible();
    for (const key of [
      "billing.plan.change",
      "billing.plan.cancel",
      "billing.details.edit",
    ])
      await expect(
        main.getByRole("button", { name: t(key), exact: true }),
      ).toHaveCount(0);
    await axeOnReady(page);
    await main.getByRole("button", { name: "INV-000003" }).click();
    await expect(
      page.getByRole("dialog", {
        name: t("billing.invoice.title", { number: "INV-000003" }),
      }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  },
);
