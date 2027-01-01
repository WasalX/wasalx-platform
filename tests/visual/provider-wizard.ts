import { expect, test, type Page } from "@playwright/test";
import { providerMessages } from "../../app/custom-provider/configuration.ts";
import { textDirection, type Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { arabicMappingMessages } from "../../lib/i18n/messages/ar/provider-mapping.ts";
import { arabicPing } from "../../lib/i18n/messages/ar/provider-ping.ts";
import { arabicReview } from "../../lib/i18n/messages/ar/provider-review.ts";
import { englishMappingMessages } from "../../lib/i18n/messages/en/provider-mapping.ts";
import { englishPing } from "../../lib/i18n/messages/en/provider-ping.ts";
import { englishReview } from "../../lib/i18n/messages/en/provider-review.ts";

async function openWizard(page: Page, locale: Locale) {
  const ar = locale === "ar";
  const m = providerMessages[locale];
  const t = getMessages(locale);
  const mapping = ar ? arabicMappingMessages : englishMappingMessages;
  const ping = ar ? arabicPing : englishPing;
  const review = ar ? arabicReview : englishReview;
  if (ar) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `/iframe.html?id=product-provider-wizard--${ar ? "arabic" : "english"}&viewMode=story&globals=a11y.manual:!true`,
  );
  const main = page.getByRole("main");
  const button = (name: string) =>
    main.getByRole("button", { name, exact: true });
  const field = (name: string) => main.getByLabel(name, { exact: true });
  const next = button(m.continue);
  const back = button(t["shell.back"]);
  const cancel = button(t["automation.common.cancel"]);
  const check = button(ping.check);
  const release = button(ping.release);
  const inspect = button(m.review);
  const publish = button(review.publish);

  async function step(name: string) {
    await expect(
      main.getByRole("heading", { name, exact: true }),
    ).toBeFocused();
    await expect(main.locator('[aria-current="step"]')).toHaveText(name);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }

  await expect(main.getByRole("heading", { name: m.title })).toHaveCSS(
    "direction",
    textDirection(locale),
  );
  await step(m.step1);
  await main.getByRole("radio", { name: m.genericRestWebhookChat }).check();
  await next.click();
  await step(m.step2);
  await field(m.id).fill("example-chat");
  await next.click();
  await step(m.step3);
  await field(m.signatureHeader).fill("X-Signature");
  await field(m.timestampHeader).fill("X-Time");
  await field(m.hmacAlgorithm).selectOption("SHA256");
  await field(m.webhookSecretRef).fill("secret://example/incoming");
  await field(m.token).fill("secret://example/outgoing");
  await next.click();
  await step(m.step4);
  await next.click();
  await step(mapping.title);
  return {
    main,
    button,
    field,
    step,
    next,
    back,
    cancel,
    check,
    release,
    inspect,
    publish,
    t,
    m,
    mapping,
    ping,
    review,
  };
}

for (const locale of ["en", "ar"] as const) {
  test(`compose, check and publish a custom provider (${locale})`, async ({
    page,
  }) => {
    const {
      main,
      button,
      field,
      step,
      next,
      back,
      cancel,
      check,
      release,
      inspect,
      publish,
      t,
      m,
      mapping,
      ping,
      review,
    } = await openWizard(page, locale);
    const requests: string[] = [];
    page.on("request", (request) => {
      if (["xhr", "fetch"].includes(request.resourceType()))
        requests.push(request.method());
    });
    const pointer = main
      .getByRole("textbox", { name: mapping.pointer })
      .first();
    await pointer.fill("bad");
    await next.click();
    await expect(pointer).toBeFocused();
    await expect(main.getByRole("alert")).toHaveText(m.fixMappings);
    await back.click();
    await next.click();
    await expect(pointer).toHaveValue("bad");
    await pointer.fill("/event/id");
    await button(mapping.outbound).click();
    await pointer.fill("/secret://example/ref");
    await button(mapping.inbound).click();
    await next.click();
    await expect(main.getByRole("alert")).toHaveText(m.fixMappings);
    await button(mapping.outbound).click();
    await pointer.fill("/text");
    await field(mapping.sample).fill(
      '{"participantId":"sender","text":"sample-only"}',
    );
    await next.click();
    await step(ping.title);
    await expect(inspect).toBeDisabled();
    await check.click();
    await button(ping.TIMEOUT).click();
    await expect(main.getByRole("status")).toContainText(ping.TIMEOUT);
    await expect(inspect).toBeDisabled();
    await button(ping.again).click();
    await release.click();
    await inspect.click();
    await step(review.title);
    await button(review.outbound).click();
    await step(m.step4);
    await field(m.url).fill(
      "https://api.example.invalid/changed?mode=synthetic",
    );
    await next.click();
    await expect(pointer).toHaveValue("/event/id");
    await next.click();
    await expect(inspect).toBeDisabled();
    await check.click();
    await back.click();
    await next.click();
    await release.click();
    await expect(release).toHaveCount(0);
    await expect(inspect).toBeDisabled();
    await check.click();
    await release.click();
    await inspect.click();
    await step(review.title);
    expect(await main.innerHTML()).not.toMatch(
      /secret:|sample-only|changed\?|synthetic|\/event\/id/iu,
    );
    await publish.click();
    await expect(cancel).toBeDisabled();
    await expect(back).toBeDisabled();
    await publish.dispatchEvent("click");
    await expect(main).toHaveAttribute("data-calls", "1");
    await expect(main).toHaveAttribute("data-valid", "true");
    await button(review.simulateFailure).click();
    await expect(publish).toHaveAccessibleDescription(review.failed);
    await expect(main).not.toContainText("synthetic-private-response");
    await publish.click();
    await button(review.simulateSuccess).click();
    await expect(publish).toHaveAccessibleDescription(review.published);
    await expect(publish).toBeDisabled();
    await back.click();
    await step(m.step1);
    await expect(main).toHaveAttribute("data-calls", "2");
    await expect(main.getByRole("radio", { name: m.resume })).toHaveCount(0);
    expect(requests).toEqual([]);
    await cancel.click();
    await expect(main).toHaveAttribute("data-draft", "2");
    await expect(button(t["tenant.dialog.discard.confirm"])).toHaveCount(0);
  });
}

test("discard safely and ignore publication after a draft replacement", async ({
  page,
}) => {
  const {
    main,
    button,
    step,
    next,
    cancel,
    check,
    release,
    inspect,
    publish,
    t,
    m,
    mapping,
    review,
  } = await openWizard(page, "en");
  await cancel.click();
  await expect(button(t["tenant.dialog.discard.keepEditing"])).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(cancel).toBeFocused();
  await expect(main.locator('[aria-current="step"]')).toHaveText(mapping.title);
  await next.click();
  await check.click();
  await release.click();
  await inspect.click();
  await publish.click();
  await button(m.title).click();
  await step(m.step1);
  await button(review.simulateSuccess).click();
  await expect(main).not.toContainText(review.published);
  await expect(main.getByRole("radio", { name: m.resume })).toHaveCount(0);
  await main.getByRole("radio", { name: m.twilioSms }).check();
  await next.click();
  await cancel.click();
  await button(t["tenant.dialog.discard.confirm"]).click();
  await step(m.step1);
  await expect(main).toHaveAttribute("data-draft", "2");
});

test("a revision conflict closes the stale draft without resubmitting", async ({
  page,
}) => {
  const {
    main,
    button,
    next,
    back,
    check,
    release,
    inspect,
    publish,
    step,
    m,
    review,
  } = await openWizard(page, "ar");
  await next.click();
  await check.click();
  await release.click();
  await inspect.click();
  await publish.click();
  await button(review.simulateConflict).click();
  await expect(publish).toHaveAccessibleDescription(review.conflict);
  await expect(button(review.details)).toBeDisabled();
  await publish.dispatchEvent("click");
  await back.click();
  await step(m.step1);
  await expect(main).toHaveAttribute("data-calls", "1");
  await expect(main.getByRole("radio", { name: m.resume })).toHaveCount(0);
});
