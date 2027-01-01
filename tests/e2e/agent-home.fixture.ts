import { expect, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { waitForTenantView } from "./tenant-view-ready";

export async function expectAgentHome(page: Page, locale: Locale) {
  const copy = getMessages(locale);
  const main = await waitForTenantView(page, "overview");
  const health = main.getByRole("region", {
    name: copy["tenant.health.title"],
    exact: true,
  });
  // The fixture has no health measurements. Agents can read the same five
  // workspace aggregates as other members, separately from their own counts.
  await expect(health.locator("dl > div")).toHaveText([
    `${copy["tenant.health.connections"]}—`,
    `${copy["tenant.health.deliveryRate"]}—`,
    `${copy["tenant.health.deliveryQueue"]}—`,
    `${copy["inbox.title"]}—`,
    `${copy["tenant.health.helpDesk"]}—`,
  ]);
  const lists = main.locator("dl");
  const conversations = lists.filter({
    has: page.getByText(copy["home.waitingForYou"], { exact: true }),
  });
  const zero = locale === "ar" ? "٠" : "0";
  await expect(conversations.locator(":scope > div")).toHaveText([
    `${copy["home.waitingForYou"]}${zero}`,
    `${copy["home.mine"]}${zero}`,
    `${copy["home.answered"]}${zero}`,
  ]);
  await expect(lists).toHaveCount(2);
  // No activation checklist, audit activity or supervisor panels.
  await expect(main.getByRole("heading", { level: 2 })).toHaveText([
    copy["tenant.health.title"],
    copy["home.next"],
    copy["home.needs"],
  ]);
  await expect(main).not.toContainText(copy["home.setup.billingAction"]);
  await expect(main).not.toContainText(copy["home.setup.teamAction"]);
}
