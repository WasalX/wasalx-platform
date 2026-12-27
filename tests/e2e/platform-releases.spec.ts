import { expect, test } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { openPlatformPlace } from "../support/platform-console.mjs";
import { requireSignedOperatorFixture } from "./fixture-prerequisites.mjs";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
const tenantName = process.env.WASALX_E2E_PLATFORM_TENANT_NAME;

test.beforeAll(() => requireSignedOperatorFixture({ tenantName: true }));

test("an operator writes, publishes, withdraws and deletes a release", async ({
  page,
}, testInfo) => {
  // Every project writes to the same database, so each has its own version.
  const number = `9.${String(testInfo.project.name.length)}.0`;
  await page.context().addCookies([
    {
      name: "wasalx_locale",
      value: locale,
      url: new URL(platformUrl!).origin,
    },
  ]);
  await page.goto(platformUrl!);
  await openPlatformPlace(page, "releases");
  const releases = page.getByRole("main").locator("#releases");
  const button = (name: string) =>
    releases.getByRole("button", { name, exact: true });
  await expect(
    releases.getByRole("cell", { name: tenantName!, exact: true }),
  ).toBeVisible();

  await button(t("operator.releases.new")).click();
  const version = releases.getByLabel(t("operator.releases.number"));
  await expect(version).toBeFocused();
  await version.fill(number);
  await releases
    .getByLabel(t("operator.releases.date"), { exact: true })
    .fill("2026-12-01");
  await releases.getByLabel(t("operator.releases.titleEn")).fill("Test title");
  await releases
    .getByLabel(t("operator.releases.titleAr"))
    .fill("عنوان تجريبي");
  await releases.getByLabel(t("operator.releases.textEn")).fill("Test note");
  await button(t("operator.releases.saveDraft")).click();
  await expect(releases.getByRole("alert")).toHaveText(
    t("operator.releases.problem.notes"),
  );
  await releases
    .getByLabel(t("operator.releases.textAr"))
    .fill("ملاحظة تجريبية");
  await button(t("operator.releases.saveDraft")).click();

  for (const [action, next] of [
    ["publish", "withdraw"],
    ["withdraw", "publish"],
  ] as const) {
    await button(t(`operator.releases.${action}Label`, { number })).click();
    await button(t(`operator.releases.${action}`)).click();
    await expect(
      button(t(`operator.releases.${next}Label`, { number })),
    ).toBeVisible();
  }
  const remove = button(t("operator.releases.deleteLabel", { number }));
  await remove.click();
  await button(t("operator.releases.delete")).click();
  await expect(releases.getByRole("status")).toHaveText(
    t("operator.releases.saved"),
  );
  await expect(remove).toHaveCount(0);
});
