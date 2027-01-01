import { expect, test } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";

export function registerDeveloperJourneys(locale: "en" | "ar") {
  const t = createTranslator(getMessages(locale));
  for (const action of ["expire", "revoke"]) {
    test(`rotate an API key and ${action} its predecessor during grace`, async ({
      page,
    }) => {
      await page.clock.install();
      await page.goto("/app?view=settings&tab=developer");
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      const dialog = page.getByRole("dialog");
      const rotate = { name: t("developer.keys.rotate"), exact: true };
      const keys = page.getByLabel(t("developer.area.keys"), { exact: true });
      const state = (name: "active" | "overlap" | "revoked") =>
        keys.getByText(t(`developer.keys.state.${name}`), { exact: true });
      const revoke = keys.getByRole("button", {
        name: t("developer.keys.revoke"),
      });
      const name = await revoke.getAttribute("aria-label");
      const previous = keys.getByRole("button", { name: name!, exact: true });
      await keys.getByRole("button", rotate).click();
      await dialog.getByRole("button", rotate).click();
      await expect(dialog.getByLabel(t("developer.keys.key"))).toBeVisible();
      await dialog.getByRole("button", { name: t("developer.done") }).click();
      await expect(state("overlap")).toBeVisible();
      await expect(state("active")).toHaveCount(1);
      await expect(previous).toBeEnabled();
      if (action === "expire") {
        await page.clock.fastForward("01:00:01");
      } else {
        await previous.click();
        await dialog
          .getByRole("button", { name: t("developer.keys.revoke") })
          .click();
      }
      await expect(previous).toHaveCount(0);
      await expect(state("overlap")).toHaveCount(0);
      await expect(state("revoked")).toHaveCount(2);
      await expect(keys.getByRole("button", rotate)).toHaveCount(1);
    });
  }

  test("recover a webhook, replay and copy manually", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
      document.execCommand = () => false;
    });
    await page.goto("/app?view=settings&tab=developer&filter=webhooks");
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await button("Order system").click();
    const replay = button(
      t("developer.log.replay", { count: formatNumber(1, locale) }),
    );
    await expect(replay).toBeDisabled();
    const failure = page.getByText(
      t("developer.log.error.HTTP_ERROR", { status: 503 }),
    );
    await expect(failure).toBeVisible();
    await button(t("developer.log.state.DEAD_LETTER")).click();
    await expect(
      page.getByText(t("developer.log.error.TIMED_OUT"), { exact: true }),
    ).toBeVisible();
    await expect(failure).toHaveCount(0);
    await button(t("developer.circuit.reset")).click();
    await expect(replay).toBeEnabled();
    await replay.click();
    await expect(page.getByText(t("developer.log.empty"))).toBeVisible();
    await expect(replay).toHaveCount(0);

    await button(t("developer.webhooks.replaceSecret")).click();
    await button(t("developer.webhooks.replaceConfirm")).click();
    const secret = page.getByRole("textbox", {
      name: t("developer.webhooks.secret"),
    });
    await button(t("developer.copy")).click();
    await expect(page.getByText(t("developer.copyFailed"))).toBeVisible();
    expect(
      await secret.evaluate(
        (input: HTMLInputElement) =>
          input.selectionStart === 0 &&
          input.selectionEnd === input.value.length &&
          input.value.length > 0,
      ),
    ).toBe(true);
    await button(t("developer.done")).click();
    await button(t("developer.area.reference")).click();
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
    });
    await button(t("developer.copy")).first().click();
    await expect(page.getByText(t("developer.copyFailed"))).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      await page.locator("pre").first().textContent(),
    );
  });
}
