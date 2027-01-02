import { expect, test } from "@playwright/test";
import { customHttpPresets } from "../../packages/connectors/src/custom-http/presets.ts";
import {
  configurationSchema,
  providerMessages,
  startDraft,
} from "../../app/custom-provider/configuration.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";

test("outgoing HMAC cannot replace signed webhook settings", () => {
  const draft = startDraft(customHttpPresets.lineViberWebhookBridge);
  draft.webhookSecretRef = "secret://example/inbound";
  draft.definition.auth.secret = "secret://example/outbound";
  expect(draft.definition.capabilities.receiveText).toBe(true);
  expect(draft.definition.capabilities.receipts).toBe(true);
  expect(configurationSchema.safeParse(draft).success).toBe(true);
  delete draft.definition.inbound.hmacAlgorithm;
  expect(configurationSchema.safeParse(draft).success).toBe(false);
});

for (const locale of ["en", "ar"] as const) {
  test(`custom provider settings and edits (${locale})`, async ({ page }) => {
    const m = providerMessages[locale];
    const rtl = locale === "ar";
    if (rtl) await page.setViewportSize({ width: 390, height: 844 });
    const story = rtl ? "arabic" : "english";
    await page.goto(
      `/iframe.html?id=product-provider-configuration--${story}&viewMode=story`,
    );
    const next = page.getByRole("button", { name: m.continue });
    const backName = getMessages(locale)["shell.back"];
    const back = page.getByRole("button", { name: backName });
    const field = (name: string) => page.getByLabel(name, { exact: true });
    const radio = page.getByRole("radio");
    await expect(radio).toHaveCount(5);
    const main = page.getByRole("main");
    await expect(main).toHaveCSS("direction", rtl ? "rtl" : "ltr");
    await next.click();
    await expect(radio.first()).toBeFocused();
    await page.getByRole("radio", { name: /Twilio/ }).check();
    await next.click();
    const id = field(m.id);
    await expect(id).toHaveValue("twilio-sms");
    await expect(id).toHaveAttribute("dir", "ltr");
    await expect(field(m.sendText)).toBeChecked();
    await expect(field(m.receiveText)).not.toBeChecked();
    await expect(field(m.receipts)).not.toBeChecked();
    await field(m.receiveText).check();
    await id.fill("invalid id");
    await next.click();
    await expect(id).toBeFocused();
    await expect(id).toHaveAccessibleDescription(m.idError);
    await id.fill("example-sms");
    await field(m.groups).check();
    await next.click();
    const webhook = field(m.webhookSecretRef);
    const scheme = field(m.scheme);
    await expect(page.locator('input[type="password"]')).toHaveCount(3);
    for (const input of await page.locator('input[type="password"]').all())
      await expect(input).toHaveValue("");
    const timestamp = field(m.timestampHeader);
    const signature = field(m.signatureHeader);
    await expect(signature).toHaveValue("");
    await expect(timestamp).toHaveValue("");
    await next.click();
    await expect(signature).toBeFocused();
    await signature.fill("X-Signature");
    await timestamp.fill("x-signature");
    await next.click();
    await expect(timestamp).toBeFocused();
    await expect(timestamp).toHaveAccessibleDescription(m.distinct);
    await timestamp.fill("X-Time");
    await next.click();
    await expect(field(m.hmacAlgorithm)).toBeFocused();
    await field(m.hmacAlgorithm).selectOption("SHA256");
    await webhook.fill("invalid");
    await next.click();
    await expect(webhook).toBeFocused();
    await expect(webhook).toHaveAccessibleDescription(m.referenceError);
    await webhook.fill("secret://example/inbound");
    await field(m.username).fill("secret://example/user");
    await scheme.selectOption("API_KEY_HEADER");
    await expect(field(m.header)).toHaveValue("X-API-Key");
    await scheme.selectOption("BEARER");
    await field(m.token).fill("secret://example/outbound");
    await scheme.selectOption("HMAC");
    await next.click();
    await expect(field(m.secret)).toBeFocused();
    await scheme.selectOption("OAUTH2_CLIENT_CREDENTIALS");
    await field(m.tokenUrl).fill("https://example.invalid/token");
    await field(m.clientId).fill("secret://example/id");
    await field(m.clientSecret).fill("secret://example/client");
    await next.click();
    await expect(field(m.body)).toHaveValue(/participantPhone/);
    await back.click();
    await expect(webhook).toHaveValue("");
    await expect(webhook).toHaveAccessibleDescription(m.supplied);
    await expect(main).not.toContainText("secret://example/");
    await back.click();
    await expect(id).toHaveValue("example-sms");
    await expect(field(m.groups)).toBeChecked();
    await expect(field(m.receiveText)).toBeChecked();
    await expect(field(m.receipts)).not.toBeChecked();
    await next.click();
    await next.click();
    const url = field(m.url);
    await url.fill("https://example.invalid/?api_key=invalid");
    const body = field(m.body);
    const headers = field(m.headers);
    await headers.fill('{"Authorization":"invalid"}');
    await body.fill("{");
    await next.click();
    await expect(url).toBeFocused();
    await expect(body).toHaveAccessibleDescription(m.bodyError);
    await expect(headers).toHaveAccessibleDescription(m.headersError);
    await headers.fill('{"X-Trace":"{{/messageId}}"}');
    await url.fill("https://example.invalid/send");
    await body.fill('{"message":"{{/text}}"}');
    const options = page.getByText(m.outboundOptions);
    await options.click();
    const retries = field(m.retries);
    await retries.fill("3");
    await options.click();
    await next.click();
    await expect(retries).toBeFocused();
    await retries.fill("2");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await next.click();
    await expect(page.getByRole("status")).toHaveText(m.complete);
  });
}
