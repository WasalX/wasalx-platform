import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { createHash } from "node:crypto";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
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
            created_at: "2026-12-25T09:00:00Z", delete_after: "2027-01-08T09:00:00Z", attention: null, can_cancel: true, can_retry: false,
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
    await dialog.getByRole("textbox").fill("Linked phones are being blocked");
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
  });
}
