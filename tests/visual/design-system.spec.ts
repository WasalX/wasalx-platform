import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { createHash } from "node:crypto";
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
