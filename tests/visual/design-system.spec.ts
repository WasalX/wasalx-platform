import { captureElement, expectElementScreenshot, captureViewport, axeOnReady } from "../helpers/browser-readiness.mjs";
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

    await expectElementScreenshot(root, `${storyId}.png`, {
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
  await expect(root.getByRole("heading", { level: 1, name: "Operational control, without tenant data exposure." })).toBeVisible();
  await expect(root.getByRole("region", { name: "Workspace operations table" })).toBeVisible();

  const newWorkspace = root.getByRole("button", { name: "New workspace" });
  await newWorkspace.click();
  const dialog = root.getByRole("dialog", { name: "Provision a workspace" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(newWorkspace).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await root.getByRole("button", { name: "Open navigation" }).click();
  await expect(root.getByRole("button", { name: "Close navigation" })).toHaveAttribute("aria-expanded", "true");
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
    await page.goto(`/iframe.html?id=product-platform-operations--${locale==="ar"?"arabic":"dark"}&viewMode=story&globals=a11y.manual:!true`);
    const root=page.locator("#meta-deletion");await root.getByRole("button",{name:messages["platform.deletion.refresh"],exact:true}).click();
    await root.getByRole("button",{name:messages["platform.deletion.review"],exact:true}).click();
    // Playwright follows the enclosing label to its enabled select for toBeDisabled.
    await expect(root.getByRole("option",{name:messages["platform.deletion.state.REFUSED"],exact:true})).toHaveJSProperty("disabled",true);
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
    await expect(root).toContainText(messages["platform.deletion.state.NEEDS_INFORMATION"]);await expect.poll(()=>posts).toBe(2);
    expect(await root.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
    const accessibility=await (await axeOnReady(page, "#meta-deletion")).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze();expect(accessibility.violations).toEqual([]);
    const screenshot = await captureElement(root, { path: `output/playwright/inbox/synthetic/deletion-review-${locale}-${width}.png` });
    await testInfo.attach(`deletion-review-${locale}-${width}`,{body:screenshot,contentType:"image/png"});
  });
}


test("viewport captures reject cropped options and require whole controls when requested", async ({ page }) => {
  await page.setContent(`
    <section style="width: 100px; height: 100px; overflow: auto">
      <button style="margin-top: 75px; height: 50px">Review</button>
    </section>
  `);
  const subject = page.locator("section");
  const control = page.getByRole("button", { name: "Review" });
  const clip = { animations: "disabled", clip: { x: 0, y: 0, width: 2, height: 2 } } as const;
  const fullPage = { animations: "disabled", fullPage: true } as const;
  await expect(captureViewport(page, subject, [], clip)).rejects.toThrow("uncropped viewport");
  await expect(captureViewport(page, subject, [], fullPage)).rejects.toThrow("uncropped viewport");
  const png = await captureViewport(page, subject, [control]);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  await expect(captureViewport(page, subject, [], {}, [control])).rejects.toThrow("whole capture detail 1");
  await control.scrollIntoViewIfNeeded();
  await expect(captureViewport(page, subject, [], {}, [control])).resolves.toBeTruthy();
});

test("viewport captures validate the page and preserve the checked subject", async ({ page, context }) => {
  await page.setContent("<button>Review</button>");
  const subject = page.getByRole("button", { name: "Review" });
  const otherPage = await context.newPage();
  await otherPage.setContent("<button>Different page</button>");
  const foreign = otherPage.getByRole("button");

  for (const capture of [
    () => captureViewport(page, foreign),
    () => captureViewport(page, subject, [foreign]),
    () => captureViewport(page, subject, [], {}, [foreign]),
  ]) {
    await expect(capture()).rejects.toThrow("same page");
  }
  const style = { animations: "disabled", style: "button { visibility: hidden }" } as const;
  const mask = { scale: "css", mask: [subject] } as const;
  const maskColor = { scale: "css", maskColor: "transparent" } as const;
  for (const options of [style, { ...mask }, maskColor]) {
    await expect(captureViewport(page, subject, [], options)).rejects.toThrow("screenshot option");
  }
  const png = await captureViewport(page, subject, [subject], { animations: "disabled", scale: "css" }, [subject]);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
});

test("viewport captures use the checked locator list and require visible details", async ({ page, context }) => {
  await page.setContent('<h1>Review</h1><button style="visibility: hidden">Hidden control</button>');
  const subject = page.getByRole("heading");
  const hidden = page.locator("button");
  const foreignPage = await context.newPage();
  await foreignPage.setContent("<button>Different page</button>");
  const foreign = foreignPage.getByRole("button");

  await expect(captureViewport(page, subject, [hidden])).rejects.toThrow("capture detail 1");
  await expect(captureViewport(page, subject, [], {}, [hidden])).rejects.toThrow("whole capture detail 1");
  const details = [hidden];
  const pending = captureViewport(page, subject, details);
  details[0] = foreign;
  await expect(pending).rejects.toThrow("capture detail 1");

  const whole = [subject];
  const png = captureViewport(page, subject, [], {}, whole);
  whole.push(foreign);
  expect((await png).subarray(1, 4).toString()).toBe("PNG");
});

test("capture details require the select itself inside its visible label", async ({ page }) => {
  await page.setContent(`
    <label style="display: block; position: relative; width: 120px">
      Ownership source
      <select style="position: absolute; left: 110vw"><option>CRM</option></select>
    </label>
  `);
  const label = page.locator("label");
  const select = page.getByRole("combobox");
  await expect(label).toBeInViewport({ ratio: 1 });
  await expect(select).toBeVisible();
  await expect(captureViewport(page, label, [], {}, [label])).resolves.toBeTruthy();
  await expect(captureViewport(page, label, [], {}, [label, select])).rejects.toThrow("whole capture detail 2");
  await select.evaluate(element => { element.style.position = "static"; });
  const png = await captureViewport(page, label, [], {}, [label, select]);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
});

test("capture checks operator controls against their scrollport", async ({ page }) => {
  for (const controls of [
    "<button>Quote</button><button>Create ticket</button><button>Link ticket</button>",
    "<button>Verify</button><button>Recheck</button><button>Activate</button><button>Signature</button>",
    '<input aria-label="Consent" type="checkbox"><button>Apply</button><button>Cancel</button>',
  ]) {
    await page.setContent(`
      <section style="block-size: 100px; overflow: auto">
        <div style="block-size: 105px"></div>
        <div id="actions">${controls}</div>
      </section>
    `);
    const region = page.locator("section");
    const actions = page.locator("#actions");
    const details = await actions.locator("button, input").all();
    await expect(captureViewport(page, region)).resolves.toBeTruthy();
    await expect(captureViewport(page, region, [], {}, details)).rejects.toThrow("whole capture detail 1");
    const png = await captureViewport(page, actions, [], {}, details);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
  }
});
