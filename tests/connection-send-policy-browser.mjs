// The owner's WAHA group-messaging reason form with synthetic answers (#1516, #1529).
// It runs in Storybook because the owner application shards have no planned time left for another case.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { formatNumber } from "../lib/i18n/format.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { createTranslator } from "../lib/i18n/translate.ts";
import { expectFieldError } from "./e2e/field-errors.ts";
import { expectFocusOn, runHeldAction } from "./e2e/held-action.ts";
import { axeOnReady, pressWhenReady } from "./helpers/browser-readiness.mjs";
import { syntheticBrowserTrace } from "./helpers/synthetic-browser-trace.mjs";

const base = process.env.WASALX_STORYBOOK_URL ?? "http://127.0.0.1:6227";
const output =
  process.env.WASALX_SYNTHETIC_UI_OUTPUT ??
  "output/playwright/connection-send-policy";
const [locale, ...extra] = process.argv.slice(2);
assert.ok(
  ["en", "ar"].includes(locale) && extra.length === 0,
  "Specify the en or ar locale",
);
const t = createTranslator(getMessages(locale));
const required = t("common.forms.required");
const connectionId = "12000000-0000-4000-8000-000000001516";
const basePolicy = {
  connection_id: connectionId,
  enabled: true,
  inbound_response_only: true,
  allow_human_group_workspace_initiation: false,
  response_window_seconds: 86_400,
  connection_capacity: 3,
  connection_refill_tokens: 1,
  connection_refill_seconds: 30,
  number_capacity: 5,
  number_refill_tokens: 1,
  number_refill_seconds: 30,
  minimum_spacing_seconds: 5,
  version: 4,
};

await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  ...(process.env.WASALX_VISUAL_BROWSER_PATH
    ? { executablePath: process.env.WASALX_VISUAL_BROWSER_PATH }
    : {}),
  headless: true,
});
const trace = syntheticBrowserTrace(browser, base, output);

async function verifyAtWidth(width) {
  let currentPolicy = { ...basePolicy };
  const patches = [];
  const context = await trace.newContext({ viewport: { width, height: 1000 } });
  const page = await context.newPage();
  await page.route("**/api/waha-outbound-safety", (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: { policies: [currentPolicy] } });
    }
    patches.push({
      key: route.request().headers()["idempotency-key"],
      body: route.request().postDataJSON(),
    });
    return route.fulfill({ status: 500, json: { error: "Unexpected write" } });
  });

  const language = locale === "ar" ? "arabic" : "english";
  await page.goto(
    `${base}/iframe.html?id=product-connection-send-policy--${language}&viewMode=story`,
  );
  const policyRegion = page.getByRole("region", {
    name: t("tenant.connection.sendPolicy.title"),
    exact: true,
  });
  const toggle = policyRegion.getByRole("button", {
    name: t("tenant.connection.sendPolicy.initiationToggle"),
    exact: true,
  });
  await expect(toggle).toBeEnabled();
  await toggle.click();

  const reason = policyRegion.getByRole("textbox", {
    name: t("tenant.connection.sendPolicy.reason"),
    exact: true,
  });
  const save = policyRegion.locator('button[type="submit"]');
  const minError = t("tenant.connection.sendPolicy.reasonTooShort", {
    min: formatNumber(3, locale),
  });
  const maxError = t("common.forms.tooLong", {
    max: formatNumber(500, locale),
  });
  const describedWithError =
    "waha-send-policy-reason-error waha-send-policy-reason-help";

  await expect(
    policyRegion.locator("#waha-send-policy-reason-label"),
  ).toHaveText(`${t("tenant.connection.sendPolicy.reason")} ${required}`);
  await expect(reason).toHaveAttribute("required", "");
  await expect(reason).toHaveAttribute(
    "aria-describedby",
    "waha-send-policy-reason-help",
  );
  await expect(policyRegion.locator(".field-error")).toHaveCount(0);
  await expect(save).toBeEnabled();

  await save.click();
  await expectFieldError(
    locale,
    policyRegion,
    reason,
    "waha-send-policy-reason-error",
    minError,
    describedWithError,
  );
  await expectFocusOn(page, reason);
  assert.deepEqual(patches, []);

  await reason.fill("ab");
  await pressWhenReady(reason, "Enter");
  await expectFieldError(
    locale,
    policyRegion,
    reason,
    "waha-send-policy-reason-error",
    minError,
    describedWithError,
  );
  await expectFocusOn(page, reason);

  const overlong = (locale === "ar" ? "س" : "r").repeat(501);
  await reason.fill(overlong);
  await expect(reason).toHaveValue(overlong);
  await expectFieldError(
    locale,
    policyRegion,
    reason,
    "waha-send-policy-reason-error",
    maxError,
    describedWithError,
  );

  await reason.fill(locale === "ar" ? "سبب\tتغيير" : "Change\treason");
  await expectFieldError(
    locale,
    policyRegion,
    reason,
    "waha-send-policy-reason-error",
    t("common.forms.controlCharacters"),
    describedWithError,
  );
  assert.deepEqual(patches, []);

  const audit = await axeOnReady(page, "main");
  const { violations } = await audit
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  assert.deepEqual(
    violations.map(({ id }) => id),
    [],
  );
  const layout = await policyRegion.evaluate((node) => {
    const regionRect = node.getBoundingClientRect();
    let widest = "";
    let maxOverflow = 0;
    for (const child of node.querySelectorAll("*")) {
      const rect = child.getBoundingClientRect();
      const overflow = Math.max(
        regionRect.left - rect.left,
        rect.right - regionRect.right,
        child.scrollWidth - child.clientWidth,
      );
      if (overflow > maxOverflow) {
        maxOverflow = overflow;
        widest = `${child.tagName.toLowerCase()}${child.id ? `#${child.id}` : ""}(w=${Math.round(rect.width)},sw=${child.scrollWidth},cw=${child.clientWidth})`;
      }
    }
    return {
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
      widest,
    };
  });
  assert.ok(
    layout.scrollWidth <= layout.clientWidth + 1,
    `Send policy region overflowed horizontally in ${locale} at ${width}px (scrollWidth=${layout.scrollWidth}, clientWidth=${layout.clientWidth}, widest=${layout.widest})`,
  );

  await reason.fill("  Approved group operations  ");
  await expect(
    policyRegion.locator("#waha-send-policy-reason-error"),
  ).toHaveCount(0);
  await expect(reason).not.toHaveAttribute("aria-invalid", "true");
  await expect(reason).toHaveAttribute(
    "aria-describedby",
    "waha-send-policy-reason-help",
  );

  await runHeldAction(page, save, {
    path: "/api/waha-outbound-safety",
    method: "PATCH",
    from: reason,
    respond: async (route) => {
      const payload = route.request().postDataJSON();
      patches.push({
        key: route.request().headers()["idempotency-key"],
        body: payload,
      });
      currentPolicy = {
        ...currentPolicy,
        allow_human_group_workspace_initiation: Boolean(
          payload.allowHumanGroupWorkspaceInitiation,
        ),
        version: currentPolicy.version + 1,
      };
      await route.fulfill({ json: currentPolicy });
    },
    settled: async () => {
      await expect(policyRegion.getByRole("status")).toContainText(
        t("tenant.connection.sendPolicy.saved"),
      );
      await expectFocusOn(page, toggle);
    },
  });
  assert.equal(patches.length, 1);
  assert.match(patches[0].key ?? "", /^[0-9a-f-]{36}$/u);
  assert.deepEqual(patches[0].body, {
    connectionId,
    expectedVersion: basePolicy.version,
    enabled: basePolicy.enabled,
    inboundResponseOnly: basePolicy.inbound_response_only,
    allowHumanGroupWorkspaceInitiation: true,
    responseWindowSeconds: basePolicy.response_window_seconds,
    connectionCapacity: basePolicy.connection_capacity,
    connectionRefillTokens: basePolicy.connection_refill_tokens,
    connectionRefillSeconds: basePolicy.connection_refill_seconds,
    numberCapacity: basePolicy.number_capacity,
    numberRefillTokens: basePolicy.number_refill_tokens,
    numberRefillSeconds: basePolicy.number_refill_seconds,
    minimumSpacingSeconds: basePolicy.minimum_spacing_seconds,
    reason: "Approved group operations",
  });
  await trace.closeContext(context);
}

try {
  for (const width of [1440, 390]) {
    await verifyAtWidth(width);
  }
  console.log(`Connection send policy form passed (${locale}).`);
} catch (error) {
  await trace.retainFailure();
  throw error;
} finally {
  await browser.close();
}
