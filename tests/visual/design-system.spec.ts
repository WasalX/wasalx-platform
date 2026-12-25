import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { createHash } from "node:crypto";
import { formatNumber } from "../../lib/i18n/format.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { expect, test } from "@playwright/test";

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
  for (const name of ["Workers", "Support", "Costs", "Reviews", "Workspaces"]) {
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
    const root = page.locator("#settings"), name = say("platformSettings.feature.reports");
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
