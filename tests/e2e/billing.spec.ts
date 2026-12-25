// The Billing page over the preview workspace's synthetic plan and invoices, for roles that may only read it.
// tests/billing-api.test.mjs and tests/billing-postgres.mjs cover the changes an owner makes.
import { expect, test } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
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
