import { expect, test, type Page } from "@playwright/test";
import { formatList, formatNumber } from "../../lib/i18n/format.ts";
import { textDirection, type Locale } from "../../lib/i18n/locales.ts";
import { arabicMappingMessages } from "../../lib/i18n/messages/ar/provider-mapping.ts";
import { arabicPing } from "../../lib/i18n/messages/ar/provider-ping.ts";
import { arabicReview } from "../../lib/i18n/messages/ar/provider-review.ts";
import { arabicShellMessages } from "../../lib/i18n/messages/ar/shell.ts";
import { englishMappingMessages } from "../../lib/i18n/messages/en/provider-mapping.ts";
import { englishPing } from "../../lib/i18n/messages/en/provider-ping.ts";
import { englishReview } from "../../lib/i18n/messages/en/provider-review.ts";
import { englishShellMessages } from "../../lib/i18n/messages/en/shell.ts";
import {
  pressWhenReady,
  readStableLayout,
} from "../helpers/browser-readiness.mjs";

async function openReview(page: Page, locale: Locale, scenario = "ready") {
  const story = locale === "ar" ? "arabic" : "english";
  const m = locale === "ar" ? arabicReview : englishReview;
  const shell = locale === "ar" ? arabicShellMessages : englishShellMessages;
  const mobile = locale === "ar" || scenario !== "ready";
  if (mobile) await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(
    `/iframe.html?id=product-provider-review--${story}&viewMode=story&globals=a11y.manual:!true&args=scenario:${scenario}`,
  );
  const main = page.getByRole("main");
  const panel = main.getByRole("region", { name: m.title });
  const button = (name: string) =>
    main.getByRole("button", { name, exact: true });
  await expect(panel).toHaveCSS("direction", textDirection(locale));
  return {
    main,
    panel,
    button,
    publish: button(m.publish),
    back: button(shell["shell.back"]),
    status: panel.getByRole("status"),
  };
}

for (const locale of ["en", "ar"] as const) {
  const m = locale === "ar" ? arabicReview : englishReview;
  const labels = locale === "ar" ? arabicPing : englishPing;
  const mapping =
    locale === "ar" ? arabicMappingMessages : englishMappingMessages;
  test(`review redacted provider settings and publish once (${locale})`, async ({
    page,
  }) => {
    const { main, panel, button, publish, back, status } = await openReview(
      page,
      locale,
    );
    await expect(panel).toContainText(m.CHAT);
    await expect(panel).toContainText("2.3.1");
    await expect(panel).toContainText(
      formatList([m.sendText, m.receiveText, m.receipts], locale),
    );
    await expect(panel).toContainText(m.HMAC);
    await expect(panel).toContainText("HMAC-SHA512");
    await expect(panel).toContainText(
      formatNumber(300, locale, {
        style: "unit",
        unit: "second",
        unitDisplay: "long",
      }),
    );
    await expect(
      panel.getByText("POST https://gateway.example.test", { exact: true }),
    ).toHaveAttribute("dir", "ltr");
    await expect(panel).toContainText(
      `${mapping.inbound} ${formatNumber(5, locale)} · ${mapping.outbound} ${formatNumber(1, locale)}`,
    );
    await expect(panel).toContainText(labels.REACHABLE);
    await expect(panel).toContainText(labels.scope);
    await expect(panel).not.toContainText("503");
    expect(await panel.innerHTML()).not.toMatch(
      /secret:|synthetic|SHA256|\{\{/iu,
    );
    expect(
      await readStableLayout(page, () =>
        panel.evaluate((root) => ({
          overflow:
            document.documentElement.scrollWidth > window.innerWidth ||
            root.scrollWidth > root.clientWidth,
          stacked:
            root
              .querySelector(".wx-card-actions button:last-child")!
              .getBoundingClientRect().top >
            root
              .querySelector(".wx-card-actions button")!
              .getBoundingClientRect().bottom,
        })),
      ),
    ).toEqual({ overflow: false, stacked: locale === "ar" });

    for (const step of ["details", "inbound", "outbound", "mapping"] as const) {
      await pressWhenReady(button(m[step]), "Enter");
      await expect(main).toHaveAttribute("data-step", step);
    }
    await pressWhenReady(back, "Space");
    await expect(main).toHaveAttribute("data-step", "back");
    await expect(main).toHaveAttribute("data-calls", "0");
    await pressWhenReady(publish, "Enter");
    await expect(status).toHaveText(m.pending);
    await expect(publish).toBeFocused();
    await expect(publish).toHaveAttribute("aria-busy", "true");
    await expect(publish).toBeDisabled();
    await expect(back).toBeDisabled();
    await expect(button(m.mapping)).toBeDisabled();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await publish.dispatchEvent("click");
    await expect(main).toHaveAttribute("data-calls", "1");
    await button(m.simulateFailure).dispatchEvent("click");
    await expect(status).toHaveText(m.failed);
    await expect(publish).toBeFocused();
    await expect(publish).toHaveAccessibleDescription(m.failed);
    expect(await panel.innerHTML()).not.toMatch(/synthetic/iu);

    await pressWhenReady(publish, "Space", { alreadyFocused: true });
    await button(m.simulateSuccess).dispatchEvent("click");
    await expect(status).toHaveText(m.published);
    await expect(publish).toBeFocused();
    await expect(publish).toBeDisabled();
    await publish.dispatchEvent("click");
    await expect(main).toHaveAttribute("data-calls", "2");
  });

  test(`block duplicate publication after a revision conflict (${locale})`, async ({
    page,
  }) => {
    const { main, button, publish, status, back } = await openReview(
      page,
      locale,
    );
    await pressWhenReady(publish, "Enter");
    await button(m.simulateConflict).dispatchEvent("click");
    await expect(status).toHaveText(m.conflict);
    await expect(publish).toHaveAccessibleDescription(m.conflict);
    await expect(publish).toBeFocused();
    await expect(publish).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(main).toHaveAttribute("data-calls", "1");
    await back.click();
    await expect(main).toHaveAttribute("data-step", "back");
  });

  test(`require current server and independent signing settings (${locale})`, async ({
    page,
  }) => {
    for (const [scenario, reason] of [
      ["stale", m.unchecked],
      ["timeout", labels.TIMEOUT],
      ["unsafe", labels.INVALID_URL],
      ["unsigned", m.incomplete],
      ["collision", m.incomplete],
    ] as const) {
      const { main, panel, publish } = await openReview(page, locale, scenario);
      await expect(publish).toBeDisabled();
      await expect(publish).toHaveAccessibleDescription(reason);
      await expect(panel.getByText(reason, { exact: true })).toBeVisible();
      if (reason !== m.incomplete)
        await expect(panel).not.toContainText(labels.REACHABLE);
      expect(await panel.innerHTML()).not.toMatch(
        /secret:|synthetic|previous\.example|SHA256/iu,
      );
      await publish.dispatchEvent("click");
      await expect(main).toHaveAttribute("data-calls", "0");
    }
  });
}
