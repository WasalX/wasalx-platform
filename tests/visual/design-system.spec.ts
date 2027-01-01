import { axeOnReady, pressWhenReady, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { createHash } from "node:crypto";
import { formatNumber } from "../../lib/i18n/format.ts";
import { englishPing } from "../../lib/i18n/messages/en/provider-ping.ts";
import { arabicPing } from "../../lib/i18n/messages/ar/provider-ping.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { expectFieldError } from "../e2e/field-errors";
import { expectFocusOn, runHeldAction } from "../e2e/held-action";
import { expect, test } from "@playwright/test";

for (const [story, labels] of [["english", englishPing], ["arabic", arabicPing]] as const) {
  test(`provider ping keeps only the current server check in ${story}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/iframe.html?id=product-provider-ping--${story}&viewMode=story&globals=a11y.manual:!true`);
    const main = page.getByRole("main");
    const panel = main.getByRole("region", { name: labels.title });
    const button = panel.getByRole("button");
    const status = panel.getByRole("status");
    const response = main.getByRole("combobox");
    const address = main.getByRole("textbox");
    await expect(panel).toContainText(labels.scope);
    await expect(panel).not.toContainText("/messages");
    await pressWhenReady(button, "Enter");
    await expect(status).toContainText(labels.REACHABLE);
    await expect(status).toContainText(formatNumber(86, story === "arabic" ? "ar" : "en"));
    await expect(status).not.toContainText("503");
    await expect(main).toHaveAttribute("data-result", "REACHABLE");

    await response.selectOption("pending");
    await pressWhenReady(button, "Enter");
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await expect(main).not.toHaveAttribute("data-result");
    await address.fill("https://provider.example.test/edited");
    await expect(button).toHaveText(labels.check);
    await expect(status).toBeEmpty();
    await response.selectOption("TIMEOUT");
    await button.click();
    await expect(status).toContainText(labels.TIMEOUT);
    await main.getByRole("button", { name: labels.release }).click();
    await expect(main).toHaveAttribute("data-result", "TIMEOUT");
    await expect(status).toContainText(labels.TIMEOUT);

    for (const scenario of ["REDIRECT_BLOCKED", "INVALID_URL", "limited", "unavailable"] as const) {
      await response.selectOption(scenario);
      await button.click();
      await expect(status).toContainText(labels[scenario]);
      if (scenario !== "REDIRECT_BLOCKED") await expect(main).not.toHaveAttribute("data-result");
    }
    await address.fill("https://user:pass@provider.example.test/");
    await expect(button).toBeDisabled();
    await expect(status).toHaveText(labels.INVALID_URL);
    await expect(panel).not.toContainText("user:pass");
    expect(await main.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

const visualStories = [
  "design-system-foundation--light-tokens",
  "design-system-foundation--dark-tokens",
  "design-system-foundation--theme-parity",
  "design-system-controls--control-states-light",
  "design-system-controls--control-states-dark",
  "design-system-operational-states--state-matrix-light",
  "design-system-operational-states--state-matrix-dark",
] as const;

// Playwright owns these Axe scans; keep Storybook's automatic scanner out of the same page.
for (const storyId of visualStories) {
  test(`${storyId} is accessible and visually stable`, async ({ page }) => {
    await page.goto(`/iframe.html?id=${storyId}&viewMode=story&globals=a11y.manual:!true`, { waitUntil: "networkidle" });
    const root = page.locator("#storybook-root");
    await expect(root).toBeVisible({ timeout: 15_000 });
    await expect(root).not.toContainText("The component failed to render properly");
    const loadedFonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        families: [...document.fonts]
          .filter((font) => font.status === "loaded")
          .map((font) => font.family.replaceAll('"', "")),
        mono: document.fonts.check('12px "Geist Mono"'),
        sans: document.fonts.check('12px "Geist Sans"'),
      };
    });
    expect(loadedFonts.sans).toBe(true);
    expect(loadedFonts.mono).toBe(true);
    expect(loadedFonts.families).toContain("Geist Sans");
    expect(loadedFonts.families).toContain("Geist Mono");

    const accessibility = await (await axeOnReady(page, "#storybook-root"))
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    const violationSummary = accessibility.violations.flatMap((violation) =>
      violation.nodes.map((node) => ({
        help: violation.help,
        id: violation.id,
        target: node.target,
        detail: node.failureSummary,
      })),
    );
    expect(violationSummary, JSON.stringify(violationSummary, null, 2)).toEqual([]);

    await expect(root).toHaveScreenshot(`${storyId}.png`, {
      animations: "disabled",
      caret: "hide",
      maxDiffPixels: 2,
      scale: "css",
    });
  });
}

test("platform operations story provides a keyboard-safe responsive browser lane", async ({ page }) => {
  await page.goto("/iframe.html?id=product-platform-operations--dark&viewMode=story&globals=a11y.manual:!true", { waitUntil: "networkidle" });
  const root = page.locator("#storybook-root");
  await expect(root.getByRole("heading", { level: 1, name: "Workspaces" })).toBeVisible();
  await expect(root.getByRole("region", { name: "Workspaces table" })).toBeVisible();

  const newWorkspace = root.getByRole("button", { name: "New", exact: true });
  await newWorkspace.click();
  const dialog = root.getByRole("dialog", { name: "New workspace" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(newWorkspace).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  const places = root.getByRole("navigation", { name: "Console places" });
  for (const name of ["Workers", "Support", "Costs", "Reviews", "Operators", "Workspaces"]) {
    const place = places.getByRole("link", { name, exact: true });
    await place.click();
    await expect(place).toHaveAttribute("aria-current", "page");
    await expect(root.getByRole("heading", { level: 1, name: name === "Support" ? "Support access" : name, exact: true })).toBeVisible();
  }
  const overflow = await root.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow, "platform operations must not overflow the mobile viewport").toBeLessThanOrEqual(1);

  const accessibility = await (await axeOnReady(page, "#storybook-root"))
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(accessibility.violations, JSON.stringify(accessibility.violations, null, 2)).toEqual([]);
});
for (const locale of ["en", "ar"] as const) for (const width of [1216, 390]) {
  test(`operators manage features and Meta apps (${locale}, ${width})`, async ({ page }) => {
    const messages = getMessages(locale), tenantId = "10000000-0000-4000-8000-000000000001";
    const say = (key: string, values: Record<string, string> = {}) =>
      Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, value), String(messages[key as keyof typeof messages]));
    const features = ["meta.guided-signup", "meta.coexistence", "reports"].map((key) => ({
      key, mode: null as string | null, version: 0, updatedAt: null, defaultEnabled: key === "reports", configured: key === "reports", workspacesOn: 0, workspacesOff: 0,
    }));
    const reports = features[2]!, writes: { path: string; body: unknown }[] = [], history: unknown[] = [];
    let override: boolean | null = null, conflict = true, secretMissing = true;
    const apps: Record<string, unknown>[] = [];
    await page.route("**/api/platform-console/settings/**", async (route) => {
      const request = route.request(), url = new URL(request.url()), path = decodeURIComponent(url.pathname).split("/settings/")[1]!;
      if (request.method() === "PUT") {
        expect(request.headers()["x-wasalx-platform-csrf"]).toBe("storybook-platform-csrf");
        const body = request.postDataJSON();
        writes.push({ path, body });
        if (path === "features/reports") {
          if (conflict) { conflict = false; reports.mode = "SELECTED"; reports.version = 1; return route.fulfill({ status: 409, json: { code: "PLATFORM_SETTING_CHANGED" } }); }
          history.unshift({ id: "2", at: "2026-10-08T09:00:00Z", action: "platform.feature_changed", operator: "Synthetic operator", tenantId: null, workspace: null, previous: reports.mode, value: body.mode });
          Object.assign(reports, { mode: body.mode, version: 2 });
        } else if (path.includes("/workspaces/")) {
          override = body.enabled;
          reports.workspacesOn = override ? 1 : 0;
        } else {
          if (secretMissing) { secretMissing = false; return route.fulfill({ status: 400, json: { code: "META_APP_SECRET_MISSING" } }); }
          apps.push({ ...body, appId: path.split("/")[1], version: 1, updatedAt: "2026-10-08T09:00:00Z", source: "CONSOLE" });
        }
        return route.fulfill({ json: {} });
      }
      if (path === "features") return route.fulfill({ json: { items: features } });
      if (path === "meta-apps") return route.fulfill({ json: { mainAppId: "1000000001", items: apps } });
      if (path.endsWith("/history")) return route.fulfill({ json: { items: history, nextCursor: null } });
      return route.fulfill({ json: { items: url.searchParams.has("query") || override !== null ? [{ tenantId, name: "Northstar Group", override }] : [], nextCursor: null } });
    });
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/iframe.html?id=product-platform-operations--${locale === "ar" ? "arabic" : "dark"}&viewMode=story&globals=a11y.manual:!true#settings`);
    const root = page.locator("#settings"), name = say("billing.feature.reports");
    await root.getByRole("button", { name: say("platformSettings.actionFor", { action: say("platformSettings.change"), name }), exact: true }).click();
    const detail = root.getByRole("group", { name, exact: true });
    const mode = detail.getByRole("combobox", { name: say("platformSettings.mode.label"), exact: true });
    const save = detail.getByRole("button", { name: say("platformSettings.save"), exact: true });
    await expect(save).toBeDisabled();
    await mode.selectOption("NOBODY");
    await save.click();
    // Someone else changed it first: the newest setting is shown and nothing is overwritten.
    await expect(detail.getByRole("alert")).toHaveText(say("platformSettings.changed"));
    await expect(mode).toHaveValue("SELECTED");
    await mode.selectOption("NOBODY");
    await save.click();
    await expect(detail.getByRole("status").filter({ hasText: say("platformSettings.saved") })).toBeVisible();
    await expect(detail.locator("ol li")).toContainText(say("platformSettings.state.NOBODY"));
    await detail.getByRole("searchbox", { name: say("platformSettings.workspaces.search"), exact: true }).fill("north");
    const workspace = detail.getByRole("combobox", { name: say("platformSettings.workspaces.setting", { name: "Northstar Group" }), exact: true });
    await workspace.selectOption("on");
    await expect(workspace).toHaveValue("on");
    await expect(root.getByText(say("platformSettings.exceptions", { on: formatNumber(1, locale), off: formatNumber(0, locale) }))).toBeVisible();

    await root.getByRole("button", { name: say("platformSettings.apps.add"), exact: true }).click();
    await root.getByLabel(say("platformSettings.apps.id")).fill("2000000002");
    await root.getByLabel(say("platformSettings.apps.secret")).fill("secret://meta/second/app-secret");
    await root.getByLabel(say("platformSettings.apps.verify")).fill("secret://meta/second/verify-token");
    const saveApp = root.locator("form").last().getByRole("button", { name: say("platformSettings.save"), exact: true });
    await saveApp.click();
    await expect(root.getByRole("alert")).toHaveText(say("platformSettings.apps.secretMissing"));
    await saveApp.click();
    await expect(root.getByText(say("platformSettings.apps.fromConsole"))).toBeVisible();
    await expect(root.getByRole("heading", { name: say("platformSettings.apps.title"), exact: true })).toBeFocused();
    expect(writes).toEqual([
      { path: "features/reports", body: { mode: "NOBODY", expectedVersion: 0 } },
      { path: "features/reports", body: { mode: "NOBODY", expectedVersion: 1 } },
      { path: `features/reports/workspaces/${tenantId}`, body: { enabled: true } },
      ...[1, 2].map(() => ({ path: "meta-apps/2000000002", body: { secretReference: "secret://meta/second/app-secret", verifyTokenReference: "secret://meta/second/verify-token", enabled: true, expectedVersion: 0 } })),
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const accessibility = await (await axeOnReady(page, "#settings")).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(accessibility.violations, JSON.stringify(accessibility.violations, null, 2)).toEqual([]);
    await page.screenshot({ path: `output/playwright/platform-settings-${locale}-${width}.png`, fullPage: true });
  });
}
for (const locale of ["en", "ar"] as const) for (const width of [1216, 390]) {
  test(`deletion review preserves the same intent after response loss (${locale}, ${width})`, async ({ page }, testInfo) => {
    const messages=getMessages(locale),id="10000000-0000-4000-8000-000000000001";
    let state="SCOPE_REVIEW_REQUIRED",version=1,posts=0,firstKey="",firstBody:unknown;
    await page.route("**/api/platform-console/meta-deletion**",async route=>{
      const request=route.request();
      if(request.method()==="GET")return route.fulfill({json:{refusalAvailable:false,items:[{id,state,version,receivedAt:"2026-10-08T00:00:00Z",expiresAt:"2026-11-07T00:00:00Z"}]}});
      posts++;expect(request.headers()["x-wasalx-platform-csrf"]).toBe("storybook-platform-csrf");
      const body=request.postDataJSON();expect(body.evidenceSha256).toBe(createHash("sha256").update("Synthetic reviewed scope evidence").digest("hex"));
      expect(Object.keys(body).sort()).toEqual(["evidenceSha256","expectedVersion","reason","state"]);
      if(posts===1){firstKey=request.headers()["idempotency-key"];firstBody=body;state="NEEDS_INFORMATION";version=2;return route.abort("failed");}
      expect(request.headers()["idempotency-key"]).toBe(firstKey);expect(body).toEqual(firstBody);
      return route.fulfill({json:{id,state,version}});
    });
    await page.setViewportSize({width,height:844});
    await page.goto(`/iframe.html?id=product-platform-operations--${locale==="ar"?"arabic":"dark"}&viewMode=story&globals=a11y.manual:!true#meta-deletion`);
    const root=page.locator("#meta-deletion");await root.getByRole("button",{name:messages["platform.deletion.refresh"],exact:true}).click();
    await root.locator("article").getByRole("button").filter({hasText:messages["operatorTools.review"]}).click();
    // Playwright follows the enclosing label to its enabled select for toBeDisabled.
    await expect(root.getByRole("option",{name:messages["operatorTools.deletion.state.REFUSED"],exact:true})).toHaveJSProperty("disabled",true);
    const disposition=root.getByRole("combobox",{name:messages["platform.deletion.disposition"],exact:true});
    await expect(disposition).toHaveValue("NEEDS_INFORMATION");
    await disposition.focus();await disposition.press("End");
    await expect(disposition).toHaveValue("HELD");
    await disposition.press("Home");
    await expect(disposition).toHaveValue("NEEDS_INFORMATION");
    await root.locator('input[type="file"]').setInputFiles({name:"scope-review.txt",mimeType:"text/plain",buffer:Buffer.from("Synthetic reviewed scope evidence")});
    await root.getByRole("button",{name:messages["platform.deletion.saveReview"],exact:true}).click();
    await expect(root.getByRole("alert")).toBeVisible();await expect(root.locator('input[type="file"]')).toBeDisabled();
    await root.getByRole("button",{name:messages["platform.deletion.retry"],exact:true}).click();
    await expect(root.locator("article")).toContainText(messages["operatorTools.deletion.state.NEEDS_INFORMATION"]);await expect.poll(()=>posts).toBe(2);
    expect(await root.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
    const accessibility=await (await axeOnReady(page, "#meta-deletion")).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze();expect(accessibility.violations).toEqual([]);
    const screenshot = await root.screenshot({ path: `output/playwright/inbox/synthetic/deletion-review-${locale}-${width}.png` });
    await testInfo.attach(`deletion-review-${locale}-${width}`,{body:screenshot,contentType:"image/png"});
  });
}

for (const [locale, width] of [["en", 1440], ["ar", 1440], ["en", 820], ["ar", 820], ["en", 390], ["ar", 390]] as const) {
  test(`the operators' workspace list shows plans and numbers in ${locale} at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/iframe.html?id=product-platform-operations--${locale === "ar" ? "arabic" : "light"}&viewMode=story&globals=a11y.manual:!true`);
    const list = page.locator("section#tenants");
    const row = (name: string) => list.getByRole("row").filter({ hasText: name });
    await expect(row("Northstar Group")).toContainText(locale === "ar" ? "القياسية" : "Standard");
    await expect(row("Northstar Group")).toContainText(locale === "ar" ? "٣ أرقام" : "3 numbers");
    await expect(row("Palm Studio")).toContainText(locale === "ar" ? "رقم واحد" : "1 number");
    // A workspace without a plan shows nothing in its place.
    await expect(row("Palm Studio").locator("td").nth(1)).toBeEmpty();
    if (width === 390) {
      const card = await row("Northstar Group").evaluate((tr) => {
        const style = getComputedStyle(tr);
        const box = tr.getBoundingClientRect();
        const status = tr.querySelectorAll("td")[2]!.getBoundingClientRect();
        const gap =
          style.direction === "rtl"
            ? status.left - box.left - parseFloat(style.paddingLeft)
            : box.right - parseFloat(style.paddingRight) - status.right;
        return { display: style.display, gap };
      });
      expect(card.display).toBe("grid");
      expect(Math.abs(card.gap)).toBeLessThanOrEqual(1);
      await expect(row("Northstar Group").locator("td").nth(2)).toBeInViewport({ ratio: 1 });
    }
    const overflow = await list.evaluate((section) => [section, ...section.querySelectorAll("*")]
      .filter((element) => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible" && element.clientWidth > 1)
      .map((element) => element.className));
    expect(overflow).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    const accessibility = await (await axeOnReady(page, "section#tenants")).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(accessibility.violations).toEqual([]);
    const body = await page.screenshot({ path: testInfo.outputPath(`workspaces-${locale}-${width}.png`) });
    await testInfo.attach(`operator-workspaces-${locale}-${width}`, { body, contentType: "image/png" });
  });
}

for (const theme of ["light", "dark"] as const) for (const locale of ["en", "ar"] as const) {
  test(`DataPanel stacks rows into cards at 390px (${theme}, ${locale})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/iframe.html?id=design-system-operational-states--dense&viewMode=story&globals=a11y.manual:!true;theme:${theme};auditLocale:${locale}`, { waitUntil: "networkidle" });
    const table = page.locator("table.stacked-table.wx-data-panel-table");
    await expect(table).toBeVisible();
    const firstRow = table.locator("tbody tr").first();
    const card = await firstRow.evaluate((tr) => {
      const style = getComputedStyle(tr);
      const box = tr.getBoundingClientRect();
      const badge = tr.querySelector(".wx-status")!.getBoundingClientRect();
      const gap =
        style.direction === "rtl"
          ? badge.left - box.left - parseFloat(style.paddingLeft)
          : box.right - parseFloat(style.paddingRight) - badge.right;
      return { display: style.display, gap };
    });
    expect(card.display).toBe("grid");
    expect(Math.abs(card.gap)).toBeLessThanOrEqual(1);
    await expect(firstRow.locator(".wx-status")).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    const accessibility = await (await axeOnReady(page, "#storybook-root")).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(accessibility.violations).toEqual([]);
    await testInfo.attach(`data-panel-390-${theme}-${locale}`, { body: await page.screenshot(), contentType: "image/png" });
  });
}

for (const locale of ["en", "ar"] as const) {
  test(`operator tariff preview stacks at 390px and wide usage scrolls by keyboard at 820px (${locale})`, async ({ page }) => {
    const t = createTranslator(getMessages(locale));
    const tenantId = "10000000-0000-4000-8000-000000000001";
    const accountId = "31000000-0000-4000-8000-000000000001";
    const from = "2026-10-01T00:00:00.000Z";
    const to = "2026-11-01T00:00:00.000Z";
    const tariffDefinition = {
      tenantId,
      accountId,
      purpose: "CUSTOMER_TARIFF",
      evidenceMode: "SIMULATED",
      sourceSha256: "a".repeat(64),
      currency: "USD",
      minorUnits: 2,
      timezone: "UTC",
      effectiveFrom: from,
      effectiveTo: to,
      rounding: "LINE",
      product: "CLOUD_API",
      unit: "DELIVERED_MESSAGE",
      pricingModel: "PMP",
      policyFamily: "ORDINARY_BUSINESS_MESSAGING",
      commercialTermsVersionId: "31000000-0000-4000-8000-000000000007",
      rates: [{ category: "utility", pricingType: "regular", billable: true, schedule: "ORDINARY", market: "SA", tier: "ALL", unitPrice: "0.123456789012" }],
    };
    const usageRow = {
      id: "31000000-0000-4000-8000-000000001000",
      deliveryId: "31000000-0000-4000-8000-000000002000",
      accountId,
      purpose: "UPSTREAM_REFERENCE",
      evidenceMode: "SIMULATED",
      state: "ESTIMATED",
      reason: "PROVISIONAL_RATE",
      delivered: true,
      reportedFree: false,
      deliveredAt: "2026-10-08T09:00:00.000Z",
      observedAt: "2026-10-08T09:00:00.000Z",
      tariffVersionId: null,
      currency: "USD",
      minorUnits: 2,
      rounding: "LINE",
      unroundedAmount: "0.123456789012",
      amount: "0.12",
      evidenceRedacted: false,
      inputSha256: "c".repeat(64),
      receiptSetSha256: "d".repeat(64),
      admissionSha256: "e".repeat(64),
      admissionDigestFormat: "pg-jsonb-text-v1",
      paymentMode: "CUSTOMER",
      payerState: "UNVERIFIED",
      timeBasis: "PROVIDER_DELIVERED_TIMESTAMP",
    };
    await page.route(`**/api/platform-console/meta-costs/tenants/${tenantId}**`, (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/statements")) return route.fulfill({ json: { statements: [] } });
      const selected = url.searchParams.get("accountId");
      return route.fulfill({
        json: {
          complete: true,
          selectedCount: selected === accountId ? 1 : 0,
          selectedSha256: "1".repeat(64),
          accountId: selected === "unattributed" ? null : selected,
          from: url.searchParams.get("from"),
          to: url.searchParams.get("to"),
          rows: selected === accountId ? [usageRow] : [],
          totals: [],
          coverage: [],
          tariffs: [],
          accounts: [{ id: accountId, names: ["Cost account"] }],
        },
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/iframe.html?id=product-platform-operations--${locale === "ar" ? "arabic" : "light"}&viewMode=story&globals=a11y.manual:!true#costs/${tenantId}`, { waitUntil: "networkidle" });
    const costs = page.locator("#costs");
    await costs.getByRole("combobox", { name: t("cost.account"), exact: true }).selectOption(accountId);
    const management = costs.getByRole("region", { name: t("cost.manage.title"), exact: true });
    await expect(management).toBeVisible();
    await pressWhenReady(management.getByRole("button", { name: t("operatorTools.prices.add"), exact: true }), "Enter");
    await management.getByLabel(t("cost.manage.rateFile"), { exact: true }).setInputFiles({
      name: "rates.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(tariffDefinition)),
    });
    const preview = management.getByRole("region", { name: t("cost.manage.preview"), exact: true });
    await expect(preview).toContainText("USD 0.123456789012");
    const previewScroll = await preview.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(previewScroll).toBeLessThanOrEqual(1);
    expect(await preview.locator("tbody tr").first().evaluate((tr) => getComputedStyle(tr).display)).toBe("grid");
    const price = preview.getByText("USD 0.123456789012", { exact: true });
    await price.scrollIntoViewIfNeeded();
    await expect(price).toBeInViewport({ ratio: 1 });
    const [regionBox, priceBox] = await Promise.all([readyBoundingBox(preview), readyBoundingBox(price)]);
    expect(priceBox!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
    expect(priceBox!.x + priceBox!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

    // At tablet 820 px the usage table stays wide and unstacked, guarding keyboard sideways scroll.
    await page.setViewportSize({ width: 820, height: 1180 });
    const wideUsage = costs.getByRole("region", { name: t("cost.tableCaption"), exact: true });
    await expect(wideUsage).toBeVisible();
    await wideUsage.focus();
    const wide = await wideUsage.evaluate((el) => ({
      left: el.scrollLeft,
      max: el.scrollWidth - el.clientWidth,
      rtl: getComputedStyle(el).direction === "rtl",
    }));
    expect(wide.max, "wide usage table overflows at 820 px").toBeGreaterThan(1);
    await page.keyboard.press(wide.rtl ? "ArrowLeft" : "ArrowRight");
    await expect.poll(() => wideUsage.evaluate((el) => el.scrollLeft)).not.toBe(wide.left);
  });
}

for (const [locale, width] of [["en", 1440], ["ar", 1440], ["en", 390], ["ar", 390]] as const) {
  test(`the operators' audit log filters, pages and exports in ${locale} at ${width}px`, async ({ page }, testInfo) => {
    const messages = getMessages(locale);
    const text = (key: string) => (messages as Readonly<Record<string, string>>)[key]!;
    const tenantId = "10000000-0000-4000-8000-000000000001";
    const event = (index: number, action: string, extra = {}) => ({
      id: `40000000-0000-4000-8000-00000000000${index}`, created_at: `2026-11-28T12:00:0${9 - index}.000000Z`,
      operator_subject: "fixture-operator", operator_name: "Fixture operator", is_self: false, action,
      target_type: "tenant", target_id: tenantId, tenant_id: tenantId, tenant_name: "Northstar Group",
      details: { limit: 5000 }, request_id: `request-${index}`, ...extra,
    });
    const queries: string[] = [];
    await page.route("**/api/platform-console/audit-events*", (route) => {
      const query = new URL(route.request().url()).searchParams;
      queries.push(query.toString());
      if (query.has("cursor")) return route.fulfill({ json: { items: [event(3, "tenant.suspension_requested")], next_cursor: null } });
      if (query.has("tenantId")) return route.fulfill({ json: { items: [], next_cursor: null } });
      return route.fulfill({ json: { items: [event(1, "platform.quota_changed"), event(2, "platform.future_event", { is_self: true, tenant_id: null, tenant_name: null })], next_cursor: "next" } });
    });
    await page.route("**/api/platform-console/audit-events/export*", (route) => route.fulfill({ contentType: "text/csv", body: "time\r\n" }));
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/iframe.html?id=product-platform-operations--${locale === "ar" ? "arabic" : "dark"}&viewMode=story&globals=a11y.manual:!true#audit`);
    const root = page.locator("section#audit");
    const rows = root.locator("[data-audit-row]");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(text("operatorAudit.action.platform.quota_changed"));
    await expect(rows.nth(1)).toContainText(text("operatorAudit.action.other"));
    await expect(rows.nth(1)).toContainText(text("operatorAudit.you"));
    await root.getByRole("button", { name: text("operatorAudit.more"), exact: true }).click();
    await expect(rows).toHaveCount(3);
    await rows.first().locator("summary").click();
    await expect(rows.first().getByText("platform.quota_changed", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    const accessibility = await (await axeOnReady(page, "section#audit")).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(accessibility.violations).toEqual([]);
    await testInfo.attach(`operator-audit-${locale}-${width}`, { body: await page.screenshot(), contentType: "image/png" });

    const download = page.waitForEvent("download");
    await root.getByRole("button", { name: text("operatorAudit.export"), exact: true }).click();
    expect((await download).suggestedFilename()).toMatch(/^wasalx-platform-audit-\d{4}-\d{2}-\d{2}\.csv$/u);
    await root.getByRole("combobox", { name: text("operatorAudit.workspace"), exact: true }).selectOption(tenantId);
    await expect(root.getByText(text("operatorAudit.empty"), { exact: true })).toBeVisible();
    await root.getByRole("combobox", { name: text("operatorAudit.kind"), exact: true }).selectOption("all");
    await expect.poll(() => queries.at(-1)).toBe(`tenantId=${tenantId}&reads=include`);
  });
}
for (const locale of ["en", "ar"] as const) for (const width of [1216, 390]) {
  test(`operators give roles, stop sending and close a workspace (${locale}, ${width})`, async ({ page }, testInfo) => {
    const t = createTranslator(getMessages(locale));
    const tenantId = "10000000-0000-4000-8000-000000000001";
    const operators = [
      { subject: "storybook-operator", email: "lina.ops@wasalx.example", display_name: "Lina Al-Faraj", roles: ["platform_owner"], version: 1, last_seen_at: new Date().toISOString() },
      { subject: "new-operator", email: "new.ops@wasalx.example", display_name: "Sami Example", roles: [] as string[], version: 1, last_seen_at: new Date().toISOString() },
      { subject: "earlier-operator", email: null, display_name: null, roles: ["workspace_manager", "support", "finance", "reviewer"], version: 1, last_seen_at: "2026-11-02T09:00:00Z" },
    ];
    let sending = { enabled: true, version: 4, reason: "Initial setting", updatedAt: "2026-12-01T09:00:00Z" };
    let closure: Record<string, unknown> | null = null;
    const writes: { path: string; key?: string; body: Record<string, unknown> }[] = [];
    let loseFirstClose = true;
    await page.route("**/api/platform-console/**", async (route) => {
      const request = route.request(), path = new URL(request.url()).pathname.replace("/api/platform-console/", "");
      if (request.method() !== "GET") {
        expect(request.headers()["x-wasalx-platform-csrf"]).toBe("storybook-platform-csrf");
        writes.push({ path, key: request.headers()["idempotency-key"], body: request.postDataJSON() });
      }
      const body = writes.at(-1)?.body;
      if (path === "operators") return route.fulfill({ json: { items: operators } });
      if (path === "operators/new-operator/roles") {
        operators[1] = { ...operators[1]!, roles: body!.roles as string[], version: 2 };
        return route.fulfill({ json: { subject: "new-operator", roles: body!.roles, version: 2 } });
      }
      if (path === "waha-outbound-safety") {
        if (request.method() === "PATCH") sending = { enabled: body!.enabled as boolean, version: 5, reason: body!.reason as string, updatedAt: "2026-12-25T09:00:00Z" };
        return route.fulfill({ json: sending });
      }
      if (path === `tenants/${tenantId}/closure/cancel`) {
        const cancelled = { ...closure, state: "CANCELLED" };
        closure = null;
        return route.fulfill({ json: { closure: cancelled } });
      }
      if (path === `tenants/${tenantId}/closure`) {
        if (request.method() === "POST") {
          closure = {
            id: "50000000-0000-4000-8000-000000000001", state: "GRACE", grace_days: 14, reason: body!.reason, version: 2,
            created_at: "2026-12-25T09:00:00Z", delete_after: "2027-01-08T09:00:00Z", attention: null, can_cancel: true, can_retry: false, export_parts: 3,
          };
          if (loseFirstClose) { loseFirstClose = false; return route.abort("failed"); }
        }
        return route.fulfill({ json: { closure } });
      }
      return route.fulfill({ status: 503, json: {} });
    });
    const evidence = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} must not scroll sideways`).toBeLessThanOrEqual(1);
      const { violations } = await (await axeOnReady(page, "#storybook-root")).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(violations, name).toEqual([]);
      const screenshot = await page.screenshot({ path: `output/playwright/platform/${name}-${locale}-${width}.png` });
      await testInfo.attach(name, { body: screenshot, contentType: "image/png" });
    };
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/iframe.html?id=product-platform-operations--${locale === "ar" ? "arabic" : "dark"}&viewMode=story&globals=a11y.manual:!true#operators`);
    const root = page.locator("#storybook-root"), dialog = root.getByRole("dialog");
    const button = (scope: typeof root, key: Parameters<typeof t>[0]) => scope.getByRole("button", { name: t(key), exact: true });

    await expect(root.getByText(t("operator.roles.none"), { exact: true })).toBeVisible();
    await expect(root.getByText(t("operator.roles.earlier"), { exact: true })).toBeVisible();
    await evidence("operators");
    await root.getByRole("button", { name: t("operator.roles.changeLabel", { name: "Sami Example" }), exact: true }).click();
    await dialog.getByRole("checkbox", { name: t("operator.role.support") }).check();
    await dialog.getByRole("checkbox", { name: t("operator.role.finance") }).check();
    await evidence("operator-roles");
    await button(dialog, "operator.roles.save").click();
    await expect(dialog).toBeHidden();
    await expect(root.getByText(t("operator.roles.none"), { exact: true })).toHaveCount(0);
    expect(writes.at(-1)).toMatchObject({ path: "operators/new-operator/roles", body: { expectedVersion: 1, roles: ["support", "finance"] } });

    const places = root.getByRole("navigation", { name: t("platform.navigation.label") });
    await places.getByRole("link", { name: t("platform.navigation.capacity"), exact: true }).click();
    await button(root, "operator.sending.stop").click();
    await dialog.getByRole("textbox").fill("Numbers are being blocked");
    await evidence("sending-stop");
    await button(dialog, "operator.sending.stop").click();
    await expect(root.getByText(t("operator.sending.stopped"), { exact: true })).toBeVisible();
    await expect(button(root, "operator.sending.resume")).toBeVisible();
    expect(writes.at(-1)).toMatchObject({ path: "waha-outbound-safety", body: { expectedVersion: 4, enabled: false } });
    await evidence("sending-stopped");

    await places.getByRole("link", { name: t("platform.navigation.tenants"), exact: true }).click();
    await root.getByRole("button", { name: "Northstar Group", exact: true }).click();
    await button(root, "operator.closing.open").click();
    await dialog.getByRole("combobox").selectOption("14");
    await dialog.getByRole("textbox", { name: t("operator.closing.reason"), exact: true }).fill("The contract ended");
    await dialog.getByRole("textbox", { name: t("operator.closing.confirm") }).fill("northstar");
    await evidence("close-workspace");
    // The first answer is lost; sending again must repeat the same request, not close twice.
    await button(dialog, "operator.closing.submit").click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await button(dialog, "operator.closing.submit").click();
    await expect(dialog).toBeHidden();
    const [first, second] = writes.slice(-2);
    expect(first).toEqual(second);
    expect(second).toMatchObject({ path: `tenants/${tenantId}/closure`, body: { confirmation: "northstar", graceDays: 14, reason: "The contract ended" } });
    await expect(root.getByRole("heading", { name: t("operator.closing.title") })).toBeVisible();
    await expect(button(root, "operator.closing.open")).toHaveCount(0);
    await evidence("closing");

    await button(root, "operator.closing.cancel").click();
    await button(dialog, "operator.closing.cancel").click();
    await expect(button(root, "operator.closing.open")).toBeVisible();
    expect(writes.at(-1)).toMatchObject({ path: `tenants/${tenantId}/closure/cancel`, body: { expectedVersion: 2 } });

    closure = { id: "50000000-0000-4000-8000-000000000002", state: "REMOVING", storage_removal: true, grace_days: 14, version: 6, created_at: "2026-12-25T09:00:00Z", delete_after: "2027-01-08T09:00:00Z", attention: "REMOVE_FAILED", can_cancel: false, can_retry: false };
    await places.getByRole("link", { name: t("platform.navigation.tenants"), exact: true }).click();
    await root.getByRole("button", { name: "Northstar Group", exact: true }).click();
    await expect(root.getByText(t("operator.closing.attention.REMOVE_FAILED"), { exact: true })).toBeVisible();
    await expect(button(root, "operator.closing.cancel")).toHaveCount(0);
    await evidence("closing-storage-failed");
  });
}

for (const [locale, width] of [
  ["en", 1440],
  ["en", 390],
  ["ar", 1440],
  ["ar", 390],
] as const) {
  const storyId = `product-platform-operations--${locale === "ar" ? "arabic" : "dark"}`;
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const stepTimeout = { timeout: 10_000 };

  test(`platform Meta routing lookup validates connection reference and keeps focus while busy in ${locale} at ${width}px`, async ({ page }) => {
    const t = createTranslator(getMessages(locale));
    const connectionId = "11000000-0000-4000-8000-000000000001";
    const sessionId = "12000000-0000-4000-8000-000000000001";
    await page.route("**/api/platform-console/**", (route) => {
      const path = new URL(route.request().url()).pathname.replace("/api/platform-console/", "");
      if (path === `operations/tenants/${tenantId}/connections/${connectionId}/meta-routing-review`) {
        return route.fulfill({ json: { connectionId, sessionId, phoneNumberId: "100000000000001", accountId: "200000000000001", declaration: null, review: null } });
      }
      if (path === `tenants/${tenantId}/closure`) {
        return route.fulfill({ json: { closure: null } });
      }
      return route.fulfill({ status: 404, json: {} });
    });

    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/iframe.html?id=${storyId}&viewMode=story&globals=a11y.manual:!true#tenants/${tenantId}`);
    const root = page.locator("#storybook-root");
    const dialog = root.getByRole("dialog");

    await root.getByRole("button", { name: t("platform.metaRouting.open"), exact: true }).click(stepTimeout);
    const connInput = dialog.getByRole("textbox", { name: t("platform.metaRouting.connectionReference"), exact: true });
    const resolveBtn = dialog.getByRole("button", { name: t("platform.metaRouting.resolve"), exact: true });
    await expect(resolveBtn).toBeEnabled(stepTimeout);
    await resolveBtn.click(stepTimeout);
    await expectFieldError(locale, dialog, connInput, "meta-routing-connection-error", t("platform.metaRouting.connectionReferenceRequired"));
    await expectFocusOn(page, connInput);
    const badRef = "not-a-uuid-at-all-12345678901234567890123";
    await connInput.fill(badRef);
    await expect(connInput).toHaveValue(badRef);
    await resolveBtn.click(stepTimeout);
    await expectFieldError(locale, dialog, connInput, "meta-routing-connection-error", t("platform.metaRouting.connectionReferenceInvalid"));
    await expectFocusOn(page, connInput);
    await connInput.fill(connectionId);
    await runHeldAction(page, resolveBtn, {
      path: `/api/platform-console/operations/tenants/${tenantId}/connections/${connectionId}/meta-routing-review`,
      method: "GET",
      settled: async () => {
        await expect(dialog.getByText("100000000000001")).toBeVisible(stepTimeout);
        await expectFocusOn(page, resolveBtn);
      },
    });
    await dialog.getByRole("button", { name: t("platform.actions.close"), exact: true }).click(stepTimeout);
    await dialog.getByRole("button", { name: t("platform.dialog.discard.discard"), exact: true }).click(stepTimeout);
    await expect(dialog).toHaveCount(0, stepTimeout);
  });

  test(`platform Meta transition review validates required fields and keeps focus while busy in ${locale} at ${width}px`, async ({ page }) => {
    const t = createTranslator(getMessages(locale));
    const planId = "13000000-0000-4000-8000-000000000001";
    const arrangementId = "14000000-0000-4000-8000-000000000001";
    const digest = "a".repeat(64);
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    let reviewState = {
      tenantId,
      id: planId,
      name: "Northstar line move",
      phase: "IN_PROGRESS",
      requestedMode: "WASALX_MANAGED",
      sourceCurrency: "SAR",
      targetCurrency: "USD",
      evidenceMode: "SIMULATED",
      connectionCount: 1,
      connectionNames: ["Support line"],
      providerStatus: null,
      revision: 1,
      reviewSha256: "b".repeat(64),
      proof: { sourceScope: "CURRENT", targetAccess: "CLONE", payment: "VERIFIED", renewedObserver: "CURRENT", prerequisiteApproval: "MISSING", targetReview: "MISSING" },
      checkpoints: [],
      reasons: [],
      actions: { PREREQUISITES: true, TARGET: true, COMPLETION: false },
      arrangements: [{ id: arrangementId, label: "Standard line", expiresAt: "2027-06-01T00:00:00Z" }],
      originalGrant: null,
      pendingCommand: null as Record<string, unknown> | null,
    };
    await page.route("**/api/platform-console/**", (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname.replace("/api/platform-console/", "");
      if (request.method() === "POST") {
        writes.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      }
      if (path === `operations/tenants/${tenantId}/meta/account-transitions`) {
        return route.fulfill({ json: { tenantId, plans: [{ id: planId, name: reviewState.name, phase: reviewState.phase, requestedMode: reviewState.requestedMode, revision: reviewState.revision, sourceCurrency: reviewState.sourceCurrency, targetCurrency: reviewState.targetCurrency }] } });
      }
      if (path === `operations/tenants/${tenantId}/meta/account-transitions/${planId}/review`) {
        return route.fulfill({ json: reviewState });
      }
      if (path === `operations/tenants/${tenantId}/meta/account-transitions/${planId}/review/target`) {
        const key = request.headers()["idempotency-key"] ?? "17000000-0000-4000-8000-000000000009";
        const body = writes.at(-1)!.body;
        const settled = {
          tenantId,
          planId,
          requestKey: key,
          action: "TARGET",
          state: "APPLIED",
          commandReceiptId: "17000000-0000-4000-8000-000000000001",
          approvalReceiptId: "18000000-0000-4000-8000-000000000001",
          duplicate: false,
          request: body,
        };
        reviewState = { ...reviewState, revision: 2, actions: { ...reviewState.actions, TARGET: false }, pendingCommand: settled };
        return route.fulfill({ json: settled });
      }
      if (path === `tenants/${tenantId}/closure`) {
        return route.fulfill({ json: { closure: null } });
      }
      return route.fulfill({ status: 404, json: {} });
    });

    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/iframe.html?id=${storyId}&viewMode=story&globals=a11y.manual:!true#tenants/${tenantId}`);
    const root = page.locator("#storybook-root");
    const dialog = root.getByRole("dialog");

    await root.getByRole("button", { name: t("platform.metaTransition.open"), exact: true }).click(stepTimeout);
    await dialog.getByRole("combobox", { name: t("platform.metaTransition.plan"), exact: true }).selectOption(planId, stepTimeout);
    const kind = dialog.getByRole("combobox", { name: t("platform.metaTransition.reviewKind"), exact: true });
    await expect(kind).toBeVisible(stepTimeout);
    const reviewBtn = dialog.getByRole("button", { name: t("platform.metaTransition.review"), exact: true });
    await kind.selectOption("PREREQUISITES", stepTimeout);
    await reviewBtn.click(stepTimeout);
    const evidence = dialog.getByLabel(t("platform.metaTransition.evidence"), { exact: true });
    await expectFieldError(locale, dialog, evidence, "transition-evidence-input-error", t("platform.metaTransition.evidenceRequired"));
    await expectFieldError(locale, dialog, dialog.getByRole("combobox", { name: t("platform.metaTransition.sourcePayment"), exact: true }), "transition-source-payment-error", t("platform.metaTransition.sourcePaymentRequired"));
    await expectFieldError(locale, dialog, dialog.getByRole("combobox", { name: t("platform.metaTransition.arrangement"), exact: true }), "transition-arrangement-error", t("platform.metaTransition.arrangementRequired"));
    const receiver = dialog.getByLabel(t("platform.metaTransition.receiver"), { exact: true });
    const termsVersion = dialog.getByLabel(t("platform.metaTransition.termsVersion"), { exact: true });
    const terms = dialog.getByLabel(t("platform.metaTransition.terms"), { exact: true });
    await expectFieldError(locale, dialog, receiver, "transition-receiver-error", t("platform.metaTransition.receiverRequired"));
    await expectFieldError(locale, dialog, termsVersion, "transition-terms-version-error", t("platform.metaTransition.termsVersionRequired"));
    await expectFieldError(locale, dialog, terms, "transition-terms-text-error", t("platform.metaTransition.termsRequired"));
    await expectFieldError(locale, dialog, dialog.getByRole("checkbox", { name: t("platform.metaTransition.acceptTerms"), exact: true }), "transition-terms-error", t("platform.metaTransition.acceptTermsRequired"));
    await expectFieldError(locale, dialog, dialog.getByRole("checkbox", { name: t("platform.metaTransition.confirmEvidence"), exact: true }), "transition-evidence-error", t("platform.metaTransition.confirmEvidenceRequired"));
    await expectFocusOn(page, evidence);
    const overlongReceiver = "9".repeat(33);
    await receiver.fill(overlongReceiver);
    await expect(receiver).toHaveValue(overlongReceiver);
    await termsVersion.fill("bad version!");
    await reviewBtn.click(stepTimeout);
    await expectFieldError(locale, dialog, receiver, "transition-receiver-error", t("platform.metaTransition.receiverTooLong", { max: formatNumber(32, locale) }));
    await expectFieldError(locale, dialog, termsVersion, "transition-terms-version-error", t("platform.metaTransition.termsVersionInvalid"));

    await kind.selectOption("TARGET", stepTimeout);
    await reviewBtn.click(stepTimeout);
    const templates = dialog.getByLabel(t("platform.metaTransition.templates"), { exact: true });
    const flows = dialog.getByLabel(t("platform.metaTransition.flows"), { exact: true });
    await expectFieldError(locale, dialog, evidence, "transition-evidence-input-error", t("platform.metaTransition.evidenceRequired"));
    await expectFieldError(locale, dialog, templates, "transition-templates-error", t("platform.metaTransition.templatesRequired"));
    await expectFieldError(locale, dialog, flows, "transition-flows-error", t("platform.metaTransition.flowsRequired"));
    await expectFocusOn(page, evidence);
    await evidence.fill(digest);
    await templates.fill(digest);
    await flows.fill(digest);
    await dialog.getByRole("checkbox", { name: t("platform.metaTransition.confirmEvidence"), exact: true }).check(stepTimeout);
    await reviewBtn.click(stepTimeout);
    const recordBtn = dialog.getByRole("button", { name: t("platform.metaTransition.record"), exact: true });
    await runHeldAction(page, recordBtn, {
      path: `/api/platform-console/operations/tenants/${tenantId}/meta/account-transitions/${planId}/review/target`,
      settled: async () => {
        const applied = dialog.getByText(t("platform.metaTransition.result.APPLIED"));
        await expect(applied).toBeVisible(stepTimeout);
        await expectFocusOn(page, applied);
      },
    });
    expect(writes.at(-1)).toMatchObject({
      path: `operations/tenants/${tenantId}/meta/account-transitions/${planId}/review/target`,
      body: { expectedRevision: 1, expectedReviewSha256: "b".repeat(64), evidenceSha256: digest, templateEvidenceSha256: digest, flowEvidenceSha256: digest, confirmed: true },
    });
    const { violations } = await (await axeOnReady(page, "dialog[open]")).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(violations).toEqual([]);
    await dialog.getByRole("button", { name: t("platform.actions.closeDialog"), exact: true }).click(stepTimeout);
    await expect(dialog).toHaveCount(0, stepTimeout);
  });

  test(`platform Meta cost activation keeps focus while busy in ${locale} at ${width}px`, async ({ page }) => {
    const t = createTranslator(getMessages(locale));
    const tariffId = "15000000-0000-4000-8000-000000000001";
    const accountId = "16000000-0000-4000-8000-000000000001";
    const digest = "a".repeat(64);
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    let tariffActive = false;
    await page.route("**/api/platform-console/**", (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname.replace("/api/platform-console/", "");
      if (request.method() === "POST") {
        writes.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      }
      if (path === `meta-costs/tenants/${tenantId}`) {
        const url = new URL(request.url());
        const selectedAccount = url.searchParams.get("accountId");
        return route.fulfill({
          json: {
            complete: true,
            selectedCount: 0,
            selectedSha256: "1".repeat(64),
            accountId: selectedAccount === "unattributed" ? null : selectedAccount,
            from: url.searchParams.get("from") ?? "2026-12-01T00:00:00Z",
            to: url.searchParams.get("to") ?? "2026-12-31T23:59:59Z",
            accounts: [{ id: accountId, names: ["Main Meta account"] }],
            rows: [],
            totals: [],
            coverage: [],
            tariffs: selectedAccount === accountId ? [
              {
                id: tariffId,
                state: tariffActive ? "ACTIVE" : "DRAFT",
                definition_sha256: digest,
                supersedes_id: null,
                created_at: "2026-12-01T09:00:00Z",
                accepted_policies: [],
                definition: {
                  tenantId,
                  accountId,
                  purpose: "UPSTREAM_REFERENCE",
                  evidenceMode: "SIMULATED",
                  currency: "USD",
                  minorUnits: 2,
                  rounding: "LINE",
                  product: "CLOUD_API",
                  unit: "DELIVERED_MESSAGE",
                  pricingModel: "PMP",
                  policyFamily: "ORDINARY_BUSINESS_MESSAGING",
                  effectiveFrom: "2026-12-01T00:00:00Z",
                  effectiveTo: "2027-01-01T00:00:00Z",
                  timezone: "UTC",
                  sourceSha256: digest,
                  rates: [{ category: "utility", schedule: "ORDINARY", pricingType: "regular", market: "SA", tier: "ALL", unitPrice: "0.0125", billable: true }],
                },
              },
            ] : [],
          },
        });
      }
      if (path === `meta-costs/tenants/${tenantId}/tariffs/${tariffId}/activate`) {
        tariffActive = true;
        return route.fulfill({ json: { ok: true } });
      }
      if (path === `meta-costs/tenants/${tenantId}/statements`) {
        return route.fulfill({ json: { statements: [] } });
      }
      return route.fulfill({ status: 404, json: {} });
    });

    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/iframe.html?id=${storyId}&viewMode=story&globals=a11y.manual:!true#costs/${tenantId}`);
    const root = page.locator("#storybook-root");
    await root.locator("#costs").getByRole("combobox", { name: t("cost.account"), exact: true }).selectOption(accountId, stepTimeout);
    const toggleDraft = root.locator(`button[data-record="${tariffId}"]`);
    await toggleDraft.click(stepTimeout);
    const activate = root.getByRole("button", { name: t("cost.manage.activate"), exact: true });
    await runHeldAction(page, activate, {
      path: `/api/platform-console/meta-costs/tenants/${tenantId}/tariffs/${tariffId}/activate`,
      settled: async () => {
        await expect(activate).toHaveCount(0, stepTimeout);
        await expectFocusOn(page, toggleDraft);
      },
    });
    expect(writes.at(-1)).toMatchObject({
      path: `meta-costs/tenants/${tenantId}/tariffs/${tariffId}/activate`,
      body: { expectedDefinitionSha256: digest, policyVersionId: null },
    });
  });
}

for (const locale of ["en", "ar"] as const) for (const width of [1216, 390]) {
  test(`operators resolve incidents and target notices (${locale}, ${width})`, async ({ page }) => {
    const t = createTranslator(getMessages(locale));
    const id = "10000000-0000-4000-8000-000000000002", tenant = "10000000-0000-4000-8000-000000000003";
    const incident = { id, version: 7, state: "MONITORING", component_key: null, started_at: "2027-01-01T15:00:00+03:00",
      resolved_at: null, title_en: "Queue", title_ar: "الطابور", body_en: "Clearing", body_ar: "جارٍ التفريغ" };
    const writes: {path: string; body: unknown}[] = [];
    await page.route("**/api/platform-console/settings/**", route => route.fulfill({ json: { items: [] } }));
    await page.route("**/api/platform-console/operations/tenants*", route => route.fulfill({ json: { items: [{ name: "Test", slug: "test", tenant_id: tenant }] } }));
    await page.route(/\/api\/platform-console\/status(?:\/|$)/u, route => {
      const request = route.request();
      if (request.method() === "GET") return route.fulfill({ json: { components: [], incidents: [incident], maintenance: [], notices: [] } });
      expect(request.method()).toBe("POST");
      expect(request.headers()["x-wasalx-platform-csrf"]).toBe("storybook-platform-csrf");
      writes.push({ path: request.url().split("/platform-console/")[1]!, body: request.postDataJSON() });
      if (writes.length === 1) return route.fulfill({ status: 409, json: {} });
      return route.fulfill({ json: { version: 1 } });
    });
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/iframe.html?id=product-platform-operations--${locale === "ar" ? "arabic" : "dark"}&viewMode=story&globals=a11y.manual:!true#settings`);
    const panel = page.getByRole("region", { name: t("platformSettings.status.title") });
    const dialog = page.getByRole("dialog");
    const input = (name: string) => dialog.locator(`[name="${name}"]`);
    const button = (name:string) => page.getByRole("button", { name, exact: true });
    await panel.getByRole("button", {name:t("platformSettings.status.manage")}).click();
    const change = panel.getByRole("article").getByRole("button");
    await expect(change).toHaveAccessibleName(`${t("platformSettings.change")}: ${locale === "ar" ? incident.title_ar : incident.title_en}`);
    await change.click();
    await expect(dialog).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
    await expect(input("startedAt")).toHaveValue("2027-01-01T12:00");
    await input("state").selectOption("RESOLVED");
    await input("resolvedAt").fill("2027-01-01T12:30");
    const review = button(t("platformSettings.status.review")), publish = button(t("platformSettings.status.publish"));
    await review.click();
    await expect(page.getByRole("alertdialog")).toContainText(t("platformSettings.status.public"));
    await page.keyboard.press("Escape");
    await expect(review).toBeFocused();
    expect(writes).toHaveLength(0);
    await review.click();
    await publish.click();
    await expect(dialog.getByRole("alert")).toContainText(t("platformSettings.status.conflict"));
    expect(writes[0]).toEqual({path:`status/incident/${id}?expectedVersion=7`,body:{state:"RESOLVED", componentKey:null,
      titleEn:"Queue",titleAr:"الطابور",bodyEn:"Clearing",bodyAr:"جارٍ التفريغ",startedAt:"2027-01-01T12:00:00.000Z",resolvedAt:"2027-01-01T12:30:00.000Z"}});
    await runHeldAction(page, button(t("platformSettings.status.reload")), {
      path: "/api/platform-console/status", method: "GET",
      respond: route => route.fulfill({ json: { components: [], incidents: [{...incident, version: 8, state: "IDENTIFIED"}], maintenance: [], notices: [] } }),
      settled: () => expect(panel.getByRole("article")).toContainText(t("platformSettings.status.IDENTIFIED")),
    });
    await panel.getByRole("combobox").selectOption("notice");
    await button(t("platformSettings.status.add.notice")).click();
    await input("scope").selectOption("GLOBAL");
    await expect(input("autoClearAt")).toHaveAccessibleName(locale === "ar" ? "وقت الإخفاء التلقائي (UTC، اختياري)" : "Auto-clear time (UTC, optional)");
    await input("scope").selectOption("TENANT");
    await review.click();
    await expect(input("tenantId")).toBeFocused();
    await input("tenantId").selectOption(tenant);
    for (const [name,value] of Object.entries({ titleEn:"Notice", titleAr:"إشعار", bodyEn:"Update", bodyAr:"تحديث",
      startsAt:"2027-01-03T09:00", autoClearAt:"2027-01-03T10:00" })) await input(name).fill(value);
    await input("acknowledgementRequired").check();
    expect(await dialog.locator("section").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await review.click();
    await expect(page.getByRole("alertdialog")).toContainText(`${t("platformSettings.status.TENANT")} Test (#00000003)`);
    await expect(page.getByRole("alertdialog")).not.toContainText(tenant);
    await publish.click();
    await expect(panel.getByRole("status")).toHaveText(t("platformSettings.saved"));
    expect(writes[1]?.path).toMatch(/^status\/notice\/[0-9a-f-]{36}$/u);
    expect(writes[1]?.body).toMatchObject({scope:"TENANT",tenantId:tenant,endsAt:null,autoClearAt:"2027-01-03T10:00:00.000Z",acknowledgementRequired:true});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  });
}
