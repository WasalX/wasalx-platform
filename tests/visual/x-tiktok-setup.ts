import { expect, test } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { textDirection } from "../../lib/i18n/locales.ts";
import { arabicXTikTokSetup } from "../../lib/i18n/messages/ar/x-tiktok-setup.ts";
import { englishXTikTokSetup } from "../../lib/i18n/messages/en/x-tiktok-setup.ts";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";

for (const locale of ["en", "ar"] as const) {
  for (const width of [390, 1440]) {
    test(`X and TikTok setup (${locale}, ${width})`, async ({
      page,
    }, testInfo) => {
      const ar = locale === "ar";
      const m = ar ? arabicXTikTokSetup : englishXTikTokSetup;
      const id = `product-x-tiktok-setup--${ar ? "arabic" : "english"}`;
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `/iframe.html?id=${id}&viewMode=story&globals=a11y.manual:!true`,
      );
      const main = page.getByRole("main");
      const status = main.getByRole("status");
      const field = main.getByRole("textbox", { name: m.name });
      const button = (name: string) =>
        main.getByRole("button", { name, exact: true });
      const choose = (key: string) =>
        main.getByRole("combobox").selectOption(key);
      const submit = button(m.submit);
      const name = ar ? "خدمة العملاء" : "Customer care";
      await expect(main).toHaveCSS("direction", textDirection(locale));
      await pressWhenReady(submit, "Enter");
      await expect(field).toBeFocused();
      await field.fill("https://example.org");
      await submit.click();
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(main).toHaveAttribute("data-requests", "[]");
      await field.fill(name);
      await submit.click();
      await expect(submit).toHaveAttribute("aria-busy", "true");
      await main
        .getByRole("form")
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      await expect(main).toHaveAttribute(
        "data-requests",
        JSON.stringify([{ provider: "x", name }]),
      );
      await button("VALIDATION_ERROR").click();
      await expect(field).toHaveValue(name);
      await submit.click();
      await button("OK").click();
      await expect(status).toContainText(m.pending);
      await expect(status).not.toContainText(m.verified);
      await expect(submit).toHaveCount(0);
      await pressWhenReady(button(m.refresh), "Enter");
      await expect(status).toBeFocused();
      await button(m.signIn).click();
      await expect(main).toHaveAttribute("data-authorizations", "1");
      await expect(status).toContainText(m.pending);
      await choose("x");
      await field.fill(name);
      await choose("workspace");
      await expect(field).toHaveValue("");
      await field.fill(name);
      await submit.click();
      await choose("tiktok");
      await button("OK").click();
      await expect(field).toHaveValue("");
      for (const [code, reason] of [
        ["REAUTHENTICATION_REQUIRED", m.mfa],
        ["FORBIDDEN", m.stale],
        ["TIMEOUT", m.uncertain],
      ]) {
        await choose("preview");
        await expect(main.getByRole("button")).toHaveCount(0);
        await choose("tiktok");
        await field.fill(name);
        await submit.click();
        await button(code).click();
        await expect(status).toContainText(reason);
        await expect(submit).toHaveCount(0);
        await expect(main).not.toContainText("synthetic private detail");
      }
      await choose("throttle");
      await expect(status).toContainText(formatNumber(0, locale));
      await expect(status).toContainText(formatNumber(42, locale));
      for (const [key, message] of [
        ["throttle", m.throttled],
        ["region", m.region],
        ["verified", m.customerFirst],
        ["mentions", m.mentions],
      ]) {
        await choose(key);
        await expect(status).toContainText(message);
        expect(
          await main.evaluate(
            (root) =>
              root.scrollWidth <= root.clientWidth &&
              document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await main.screenshot({
          path: testInfo.outputPath(key + ".png"),
          animations: "disabled",
        });
      }
      await expect(status).not.toContainText(m.replies);
    });
  }
}
