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

for (const locale of ["en", "ar"] as const) {
  test(`X and TikTok catalog staging (${locale})`, async ({ page }) => {
    const ar = locale === "ar";
    const m = ar ? arabicXTikTokSetup : englishXTikTokSetup;
    const name = ar ? "خدمة العملاء" : "Customer care";
    const id = `product-x-tiktok-setup--${ar ? "arabic" : "english"}`;
    const calls: unknown[] = [];
    const release = Promise.withResolvers<void>();
    await page.setViewportSize({ width: 390, height: 900 });
    await page.route("**/api/connections/catalog", (route) =>
      route.fulfill({ json: { data: [] } }),
    );
    await page.route("**/api/messaging/connections/stage", async (route) => {
      const request = route.request();
      calls.push(request.postDataJSON());
      expect(request.method()).toBe("POST");
      expect(request.headers()["x-wasalx-csrf"]).toBe("synthetic");
      await release.promise;
      await route.fulfill({
        status: 201,
        json:
          calls.length === 1
            ? {
                connectionId: "44000000-0000-4000-8000-000000000001",
                version: 1,
              }
            : { message: "synthetic private detail" },
      });
    });
    await page.goto(
      `/iframe.html?id=${id}&viewMode=story&globals=a11y.manual:!true`,
    );
    const main = page.getByRole("main");
    const choose = (key: string) =>
      main.getByRole("combobox").selectOption(key);
    await choose("catalog");
    const row = (provider: string) =>
      main.locator(`[data-catalog-provider="${provider}"]`);
    const toggle = (provider: string) =>
      row(provider).locator("button[aria-expanded]");
    const submit = main.getByRole("button", { name: m.submit, exact: true });
    const field = main.getByRole("textbox", { name: m.name });
    await expect(main).toHaveCSS("direction", textDirection(locale));
    await toggle("x").click();
    await field.fill(name);
    await submit.click();
    await expect(submit).toHaveAttribute("aria-busy", "true");
    await toggle("x").click();
    await toggle("x").click();
    await expect(submit).toHaveAttribute("aria-busy", "true");
    const reload = page.waitForRequest("**/api/connections/catalog");
    release.resolve();
    await reload;
    await expect(row("x")).toContainText(m.pending);
    await expect(row("x")).not.toContainText(m.verified);
    await toggle("x").click();
    await toggle("tiktok").click();
    await expect(field).toHaveValue("");
    await field.fill(name);
    await submit.click();
    await expect(row("tiktok")).toContainText(m.uncertain);
    await toggle("tiktok").click();
    await toggle("tiktok").click();
    await expect(row("tiktok")).toContainText(m.uncertain);
    await expect(main).not.toContainText("synthetic private detail");
    await expect(submit).toHaveCount(0);
    await choose("revoked");
    await expect(toggle("x")).toHaveCount(0);
    await expect(toggle("tiktok")).toHaveCount(0);
    await expect(main.getByRole("form")).toHaveCount(0);
    expect(calls).toEqual([
      { provider: "x", name },
      { provider: "tiktok", name },
    ]);
  });
}
