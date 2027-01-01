import { expect, test } from "@playwright/test";
import { formatDateTime } from "../../lib/i18n/format.ts";
import { textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { arabicSocialHealth } from "../../lib/i18n/messages/ar/meta-social-health.ts";
import { englishSocialHealth } from "../../lib/i18n/messages/en/meta-social-health.ts";
import {
  axeOnReady,
  pressWhenReady,
  readStableLayout,
} from "../helpers/browser-readiness.mjs";

for (const locale of ["en", "ar"] as const) {
  for (const width of [390, 1440]) {
    test(`Meta social health (${locale}, ${width})`, async ({
      page,
    }, testInfo) => {
      const ar = locale === "ar";
      const m = ar ? arabicSocialHealth : englishSocialHealth;
      const messages = getMessages(locale);
      const active = messages["common.status.active"];
      const inactive = messages["common.status.inactive"];
      const retry = messages["common.actions.retry"];
      const id = `product-meta-social-health--${ar ? "arabic" : "english"}`;
      await page.setViewportSize({ width, height: 900 });
      await page.clock.setFixedTime(new Date("2027-01-01T00:00:00Z"));
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(
        `/iframe.html?id=${id}&viewMode=story&globals=a11y.manual:!true`,
      );
      const main = page.getByRole("main");
      const panel = main.getByRole("region");
      const status = panel.getByRole("status");
      const check = panel.getByRole("button");
      const choose = (value: string) =>
        main.getByRole("combobox").selectOption(value);
      const finish = (name: string) =>
        main.getByRole("button", { name, exact: true }).click();
      const requests = async () =>
        JSON.parse((await main.getAttribute("data-requests"))!);
      const binding = {
        provider: "instagram",
        connectionId: "aa000000-0000-4000-8000-000000000001",
        expectedVersion: 7,
      };
      await expect(panel).toHaveAccessibleName(m.instagram);
      await expect(panel).toHaveCSS("direction", textDirection(locale));
      await expect(check).toHaveAccessibleName(m.check);
      await expect(status).toBeEmpty();
      expect(await requests()).toEqual([]);
      const calls: string[] = [];
      page.on("request", (request) => {
        if (["fetch", "xhr"].includes(request.resourceType()))
          calls.push(request.method());
      });
      await pressWhenReady(check, "Enter");
      await expect(check).toBeFocused();
      await expect(check).toHaveAttribute("aria-busy", "true");
      await expect(check).toBeDisabled();
      await expect(status).toHaveText(m.checking);
      await check.dispatchEvent("click");
      expect(await requests()).toEqual([binding]);
      await finish("unsubscribed");
      const expiry = "2030-01-01T00:00:00.000Z";
      const formatted = formatDateTime(expiry, locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: testInfo.project.use.timezoneId,
      });
      await expect(status.locator("dt")).toHaveText([
        m.verification,
        m.subscription,
        m.route,
        m.expiry,
      ]);
      await expect(status.locator("dd")).toHaveText([
        m.verified,
        inactive,
        active,
        formatted,
      ]);
      await expect(status.locator("time")).toHaveAttribute("datetime", expiry);
      await expect(panel).not.toContainText(binding.connectionId);
      expect(
        await readStableLayout(page, () =>
          panel.evaluate((root) => {
            const label = root.querySelector("dt")!.getBoundingClientRect();
            const value = root.querySelector("dd")!.getBoundingClientRect();
            return {
              rtl: label.x > value.x,
              overflow:
                document.documentElement.scrollWidth > innerWidth ||
                [root, ...root.querySelectorAll("dt,dd,button")].some(
                  (el) => el.scrollWidth > el.clientWidth + 1,
                ),
            };
          }),
        ),
      ).toEqual({ rtl: ar, overflow: false });
      const audit = await axeOnReady(page, "#storybook-root");
      const { violations } = await audit
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(violations).toEqual([]);
      await panel.screenshot({
        path: testInfo.outputPath("instagram.png"),
        animations: "disabled",
      });

      await choose("messenger");
      await expect(panel).toHaveAccessibleName(m.messenger);
      await expect(status).toBeEmpty();
      await check.click();
      expect(await requests()).toEqual([
        binding,
        { ...binding, provider: "messenger" },
      ]);
      await finish("unrouted");
      await expect(status.locator("dd")).toHaveText([
        m.verified,
        active,
        inactive,
        messages["tenant.connection.notReported"],
      ]);
      await expect(status.locator("time")).toHaveCount(0);
      await panel.screenshot({
        path: testInfo.outputPath("messenger.png"),
        animations: "disabled",
      });

      for (const outcome of ["unavailable", "failed", "malformed", "reject"]) {
        await pressWhenReady(check, "Space");
        await expect(status).toHaveText(m.checking);
        await finish(outcome);
        await expect(status).toHaveText(
          outcome === "unavailable" ? m.UNAVAILABLE : m.PROBE_FAILED,
        );
        await expect(check).toHaveAccessibleName(retry);
        await expect(panel).not.toContainText("synthetic private detail");
      }
      await check.click();
      await expect(check).toHaveAccessibleName(retry);
      await finish("expired");
      await expect(status).toContainText(m.expired);
      await expect(check).toHaveAccessibleName(m.check);
      await choose("denied");
      await expect(panel).toHaveCount(0);
      await choose("instagram");
      await expect(status).toBeEmpty();
      expect(calls).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

test("Meta social health discards late replies and completed results across scope changes", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=product-meta-social-health--english&viewMode=story&globals=a11y.manual:!true",
  );
  const main = page.getByRole("main");
  const check = main.getByRole("region").getByRole("button");
  const status = main.getByRole("status");
  const choose = (value: string) =>
    main.getByRole("combobox").selectOption(value);
  for (const next of [
    "workspace",
    "session",
    "authority",
    "connection",
    "version",
    "messenger",
    "callback",
    "denied",
  ]) {
    await check.click();
    await choose(next);
    if (next !== "denied") await expect(status).toBeEmpty();
    else await expect(check).toHaveCount(0);
    await choose("instagram");
    await expect(status).toBeEmpty();
    await check.click();
    await main.getByRole("button", { name: "unrouted", exact: true }).click();
    const facts = [
      englishSocialHealth.verified,
      "Active",
      "Inactive",
      "Not reported",
    ];
    await expect(status.locator("dd")).toHaveText(facts);
    await main.getByRole("button", { name: "verified", exact: true }).click();
    await expect(status.locator("dd")).toHaveText(facts);
    await choose(next);
    await choose("instagram");
    await expect(status).toBeEmpty();
  }
});
