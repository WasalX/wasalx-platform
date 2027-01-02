import { expect, test } from "@playwright/test";
import { textDirection } from "../../lib/i18n/locales.ts";
import { arabicSlackTelegram as ar } from "../../lib/i18n/messages/ar/slack-telegram-setup.ts";
import { englishSlackTelegram as en } from "../../lib/i18n/messages/en/slack-telegram-setup.ts";
import {
  pressWhenReady,
  readStableLayout,
} from "../helpers/browser-readiness.mjs";

const journey = test.extend({ screenshot: "off", video: "off", trace: "off" });
for (const locale of ["en", "ar"] as const) {
  for (const width of [390, 1440]) {
    journey(
      `Slack and Telegram setup (${locale}, ${width})`,
      async ({ page }) => {
        const m = { en, ar }[locale];
        const id =
          "product-slack-telegram-setup--" +
          (locale === "ar" ? "arabic" : "english");
        const secret = "123456:synthetic_sample";
        let leaked = false;
        page.on("console", (message) => {
          leaked ||= message.text().includes(secret);
        });
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (
            url.hostname === "127.0.0.1" &&
            !decodeURIComponent(url.href).includes(secret)
          )
            return route.continue();
          leaked = true;
          return route.abort();
        });
        await page.setViewportSize({ width, height: 900 });
        await page.goto(
          `/iframe.html?id=${id}&viewMode=story&globals=a11y.manual:!true`,
        );
        const main = page.getByRole("main");
        const status = main.getByRole("status");
        const field = main.locator('input[type="password"]');
        const button = (name: string) =>
          main.getByRole("button", { name, exact: true });
        const choose = (key: string) =>
          main.getByRole("combobox").selectOption(key);
        const fits = async () =>
          expect(
            await readStableLayout(page, () =>
              main.evaluate(
                (root) =>
                  root.scrollWidth <= root.clientWidth &&
                  document.documentElement.scrollWidth <= innerWidth,
              ),
            ),
          ).toBe(true);
        await expect(main).toHaveCSS("direction", textDirection(locale));
        await expect(field).toHaveAccessibleName(m.token);
        await fits();
        await pressWhenReady(button(m.connect), "Enter");
        await expect(field).toBeFocused();
        await expect(field).toHaveAccessibleDescription(m.invalidToken);
        await field.fill(secret);
        await pressWhenReady(field, "Escape");
        await expect(field).toHaveValue("");
        for (const option of ["workspace", "telegram", "revised"]) {
          await field.fill(secret);
          const previous = await field.elementHandle();
          await choose(option);
          expect(
            await previous.evaluate(
              (input) => (input as HTMLInputElement).value === "",
            ),
          ).toBe(true);
          await expect(field).toHaveValue("");
        }
        await field.fill(secret);
        await button(m.connect).click();
        await expect(field).toHaveValue("");
        await expect(button(m.connect)).toHaveAttribute("aria-busy", "true");
        await main
          .getByRole("form")
          .evaluate((form) => (form as HTMLFormElement).requestSubmit());
        await expect(main).toHaveAttribute("data-calls", "1");
        await expect(button(m.connect)).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(status).toHaveText(m.uncertain);
        await expect(status).toBeFocused();
        await button("OK").click();
        await expect(main).toHaveAttribute("data-changes", "0");
        await expect(field).toHaveCount(0);
        await button(m.check).click();
        await expect(status).toContainText(m.telegramAccess + m.verified);
        await expect(status).toContainText(m.telegramWebhook + m.mismatch);
        await fits();
        await choose("telegram");
        await field.fill(secret);
        await button(m.connect).click();
        await button("Timeout").click();
        await expect(status).toHaveText(m.uncertain);
        await expect(main).not.toContainText("synthetic private detail");
        await expect(field).toHaveCount(0);
        for (const key of ["preview", "denied", "stale"] as const) {
          await choose(key);
          await expect(status).toHaveText(m[key]);
          await expect(main.getByRole("button")).toHaveCount(0);
        }
        await choose("telegram");
        await field.fill(secret);
        await button(m.connect).click();
        const changes = await main.getAttribute("data-changes");
        await choose("slack");
        await button("OK").click();
        await expect(main).toHaveAttribute("data-changes", changes!);
        await expect(field).toHaveCount(0);
        await button(m.authorize).click();
        await button("OK").click();
        await expect(status).toHaveText(m.pending);
        await expect(main).toHaveAttribute("data-calls", "4");
        await button(m.check).click();
        await expect(status).toContainText(m.slackAccess + m.degraded);
        await expect(status).toContainText(m.slackWebhook + m.failed);
        await fits();
        expect(
          await page.evaluate(
            (value) =>
              [localStorage, sessionStorage].some((store) =>
                JSON.stringify(store).includes(value),
              ) ||
              document.body.textContent?.includes(value) ||
              location.href.includes(value),
            secret,
          ),
        ).toBe(false);
        expect(leaked).toBe(false);
      },
    );
  }
}
