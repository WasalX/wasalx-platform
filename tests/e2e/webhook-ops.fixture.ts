import { expect, test } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";

export function registerWebhookOps(locale: "en" | "ar") {
  const t = createTranslator(getMessages(locale));
  test("recover a webhook, replay a dead letter and manually copy a secret and code", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      document.execCommand = () => false;
    });
    await page.goto("/app?view=settings&tab=developer&filter=webhooks");
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Order system").click();
    const replay = button(t("developer.log.replay", { count: formatNumber(1, locale) }));
    await expect(replay).toBeDisabled();
    await expect(page.getByText(t("developer.log.error.HTTP_ERROR", { status: 503 }))).toBeVisible();
    await button(t("developer.log.state.DEAD_LETTER")).click();
    await expect(page.getByText(t("developer.log.error.TIMED_OUT"), { exact: true })).toBeVisible();
    await expect(page.getByText(t("developer.log.error.HTTP_ERROR", { status: 503 }))).toHaveCount(0);
    await button(t("developer.circuit.reset")).click();
    await expect(replay).toBeEnabled();
    await replay.click();
    await expect(page.getByText(t("developer.log.empty"))).toBeVisible();
    await expect(replay).toHaveCount(0);

    await button(t("developer.webhooks.replaceSecret")).click();
    await button(t("developer.webhooks.replaceConfirm")).click();
    const secret = page.getByRole("textbox", { name: t("developer.webhooks.secret") });
    await button(t("developer.copy")).click();
    await expect(page.getByText(t("developer.copyFailed"))).toBeVisible();
    expect(await secret.evaluate((input: HTMLInputElement) =>
      input.selectionStart === 0 && input.selectionEnd === input.value.length && input.value.length > 0)).toBe(true);
    await button(t("developer.done")).click();
    await button(t("developer.area.reference")).click();
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await button(t("developer.copy")).first().click();
    await expect(page.getByText(t("developer.copyFailed"))).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(await page.locator("pre").first().textContent());
  });
}
