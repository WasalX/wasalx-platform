// The owner's hold and deletion dialogs with synthetic answers (#1516, #1529). They run in
// Storybook because the owner application shards have no planned time left for another case.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { formatNativeDateValue, formatNumber } from "../lib/i18n/format.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { createTranslator } from "../lib/i18n/translate.ts";
import { expectFieldError } from "./e2e/field-errors.ts";
import { expectFocusOn, runHeldAction } from "./e2e/held-action.ts";
import { axeOnReady } from "./helpers/browser-readiness.mjs";
import { syntheticBrowserTrace } from "./helpers/synthetic-browser-trace.mjs";

const base = process.env.WASALX_STORYBOOK_URL ?? "http://127.0.0.1:6227";
const output =
  process.env.WASALX_SYNTHETIC_UI_OUTPUT ?? "output/playwright/privacy-forms";
const [locale, ...extra] = process.argv.slice(2);
assert.ok(
  ["en", "ar"].includes(locale) && extra.length === 0,
  "Specify the en or ar locale",
);
const t = createTranslator(getMessages(locale));
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  ...(process.env.WASALX_VISUAL_BROWSER_PATH
    ? { executablePath: process.env.WASALX_VISUAL_BROWSER_PATH }
    : {}),
  headless: true,
});
const trace = syntheticBrowserTrace(browser, base, output);

async function openDialog(kind, width) {
  const context = await trace.newContext({ viewport: { width, height: 1000 } });
  const page = await context.newPage();
  const writes = [];
  page.on("request", (request) => {
    if (/\/api\/privacy\/(?:holds|requests)$/u.test(request.url()))
      writes.push(request.postDataJSON());
  });
  const language = locale === "ar" ? "arabic" : "english";
  await page.goto(
    `${base}/iframe.html?id=product-privacy-targets--${kind}-${language}&viewMode=story`,
  );
  const dialog = page.getByRole("dialog");
  const submit = dialog.locator("form > .modal-actions > button").last();
  const expectError = (field, text, help = "") => {
    const error = `${field}-error`;
    return expectFieldError(
      locale,
      dialog,
      dialog.locator(`#${field}`),
      error,
      text,
      help ? `${error} ${help}` : error,
    );
  };
  return { context, dialog, expectError, page, submit, writes };
}

async function expectReadable(page, dialog) {
  const audit = await axeOnReady(page, "dialog");
  const { violations } = await audit
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  assert.deepEqual(
    violations.map(({ id }) => id),
    [],
  );
  assert.equal(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    true,
  );
}

const refused = (route) =>
  route.fulfill({ status: 502, json: { code: "UNAVAILABLE" } });

async function hold(width) {
  const { context, dialog, expectError, page, submit, writes } =
    await openDialog("hold", width);
  const target = dialog.locator("#privacy-hold-target");
  const reason = dialog.locator("#privacy-hold-reason");
  const expiry = dialog.locator('input[type="date"]');
  await dialog.getByRole("combobox").selectOption("REFERENCE");
  await reason.fill("no");
  // The page's own minimum is tomorrow; a year already over is never accepted.
  await expiry.fill("2020-01-01");
  await submit.click();
  await expectError(
    "privacy-hold-target",
    t("automation.fields.enter"),
    "privacy-hold-target-help",
  );
  await expectError(
    "privacy-hold-reason",
    t("tenant.privacy.holdDialog.reasonInvalid", {
      min: formatNumber(3, locale),
    }),
    "privacy-hold-reason-help",
  );
  await expect(expiry).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.locator(".native-date-field .field-error")).toHaveText(
    t("tenant.privacy.holdDialog.expiryInvalid", {
      date: formatNativeDateValue(
        await expiry.getAttribute("min"),
        "date",
        locale,
      ),
    }),
  );
  await expectFocusOn(page, target);
  await expectReadable(page, dialog);
  await page.screenshot({
    path: `${output}/privacy-hold-errors-${locale}-${width}.png`,
    fullPage: true,
  });

  await target.fill("ORDER-1042");
  await submit.click();
  await expectFocusOn(page, reason);
  await reason.fill("Synthetic preservation reason");
  await submit.click();
  await expectFocusOn(page, expiry);
  assert.deepEqual(writes, []);
  await expiry.fill("");
  await expect(expiry).not.toHaveAttribute("aria-invalid");
  await runHeldAction(page, submit, {
    from: target,
    path: "/api/privacy/holds",
    respond: refused,
    settled: async () => {
      await expect(submit).toBeDisabled();
      await expectFocusOn(page, dialog.getByRole("alert"));
    },
  });
  assert.deepEqual(writes, [
    {
      scopeType: "REFERENCE",
      scopeValue: "ORDER-1042",
      reason: "Synthetic preservation reason",
    },
  ]);
  await trace.closeContext(context);
}

async function deletion(width) {
  const { context, dialog, expectError, page, submit, writes } =
    await openDialog("delete", width);
  const target = dialog.locator("#privacy-request-target");
  const phrase = dialog.locator(".privacy-confirm-input input");
  const help = "privacy-request-target-help";
  // The typed phrase still gates the button; its instruction describes the field.
  await expect(phrase).toHaveAccessibleDescription(/DELETE/u);
  await expect(submit).toBeDisabled();
  await dialog.getByRole("combobox").selectOption("ZAMMAD_USER");
  await phrase.fill("DELETE");
  await submit.click();
  await expectError(
    "privacy-request-target",
    t("tenant.privacy.target.customerInvalid"),
    help,
  );
  await expectFocusOn(page, target);
  await target.fill("customer@example.invalid");
  await expect(submit).toBeDisabled();
  await phrase.fill("DELETE");
  await submit.click();
  await expectError(
    "privacy-request-target",
    t("tenant.privacy.target.customerUnchecked"),
    help,
  );
  await expectReadable(page, dialog);
  assert.deepEqual(writes, []);

  await dialog.getByRole("combobox").selectOption("REFERENCE");
  await target.fill("ORDER-1042");
  await phrase.fill("DELETE");
  await runHeldAction(page, submit, {
    path: "/api/privacy/requests",
    respond: refused,
    settled: async () => {
      await expect(submit).toBeDisabled();
      await expectFocusOn(page, dialog.getByRole("alert"));
    },
  });
  assert.deepEqual(writes, [
    {
      requestType: "DELETE",
      scopeType: "REFERENCE",
      scopeValue: "ORDER-1042",
      confirmation: "DELETE",
    },
  ]);
  await trace.closeContext(context);
}

try {
  for (const width of [1440, 390]) {
    await hold(width);
    await deletion(width);
  }
  console.log(`Privacy hold and deletion forms passed (${locale}).`);
} catch (error) {
  await trace.retainFailure();
  throw error;
} finally {
  await browser.close();
}
