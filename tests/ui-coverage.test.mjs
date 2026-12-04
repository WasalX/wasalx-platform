import assert from "node:assert/strict";
import test from "node:test";
import { uiCoverage, uiCoverageReport } from "../scripts/ui-coverage.mjs";

test("UI coverage maps tracked pages and attributable visits", () => {
  const source = {
    "app/(public)/page.tsx": "",
    "app/items/[id]/page.tsx": "",
    "app/platform/page.tsx": "",
    "app/unvisited/page.tsx": "",
    "app/api/items/route.ts": "",
    "app/@modal/default/page.tsx": "",
    "playwright.application.config.ts": `
      const tenantRoles = ["owner", "agent"] as const;
      const tabletOnly = /@tablet-only/u;
      export default defineConfig({
        testMatch: platformUrl ? ["operator.spec.ts"] : ["tenant.spec.ts"],
        projects: [
          { name: "desktop", grepInvert: tabletOnly, use: { viewport: { width: 1_440 } } },
          { name: "mobile-390", grepInvert: /@desktop-only/u, use: { viewport: { width: 390 } } },
        ],
      });
    `,
    "playwright.storybook.config.ts": `
      export default defineConfig({ use: { viewport: { width: 1440 } } });
    `,
    "tests/hosted-platform-operator.mjs": `
      const env = { WASALX_E2E_PLATFORM_URL: origin + "/platform#tenants" };
    `,
    "tests/e2e/tenant.spec.ts": `
      import { register } from "./items.fixture";
      const role = process.env.WASALX_E2E_ROLE ?? "owner";
      register(role);
      test("home", async ({ page }) => {
        test.skip(role !== "owner");
        const route = "/?label=welcome";
        await page.goto(route);
      });
      // await page.goto("/unvisited");
    `,
    "tests/e2e/items.fixture.ts": `
      export function register(role) {
        if (role !== "agent") return;
        test("item", { tag: "@desktop-only" }, async ({ page }) => {
          const width = 390;
          await page.setViewportSize({ width });
          await page.goto("/items/synthetic#open");
        });
      }
    `,
    "tests/e2e/operator.spec.ts": `
      const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
      test("platform", async ({ page }) => await page.goto(platformUrl!));
    `,
    "tests/visual/storybook.spec.ts": `
      test("isolated story", async ({ page }) => await page.goto("/iframe.html?id=unvisited"));
    `,
  };
  const { screens, rows } = uiCoverage({
    files: Object.keys(source),
    read: (file) => source[file],
  });
  assert.deepEqual(screens, ["/", "/items/[id]", "/platform", "/unvisited"]);
  assert.deepEqual(
    rows.map(({ role, viewport, covered }) => [role, viewport, covered]),
    [
      ["owner", "desktop", ["/"]],
      ["owner", "phone", ["/"]],
      ["agent", "desktop", []],
      ["agent", "phone", ["/items/[id]"]],
      ["platform_operator", "desktop", ["/platform"]],
      ["platform_operator", "phone", ["/platform"]],
    ],
  );
  assert.deepEqual(rows[3].uncovered, ["/", "/platform", "/unvisited"]);
  console.log(uiCoverageReport());
});

test("UI control inventory follows pages, layouts and shared components and counts attributable actions", () => {
  const source = {
    "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }`,
    "app/layout.tsx": `export default function Layout({ children }) {
      return <><a href="/">Home</a>{children}</>;
    }`,
    "app/(tenant)/items/[id]/page.tsx": `
      import { Editor as ItemEditor } from "@/app/components";
      import { lazy } from "react";
      const Review = lazy(async () => ({ default: (await import("@/app/components/Review")).Review }));
      const Publish = lazy(() => import("@/app/components/Review").then(module => ({ default: module.Publish })));
      const History = lazy(async () => {
        const { History: loaded } = await import("@/app/components/Review");
        return { default: loaded };
      });
      export default function Item() { return <><ItemEditor /><Review /><Publish /><History /></>; }
    `,
    "app/components/index.ts": `export { Editor } from "./Editor";`,
    "app/components/Review.tsx": `
      export function Review() { return <button>Review</button>; }
      export function Publish() { return <button>Publish</button>; }
      export function History() { return <button>Show history</button>; }
      export function UnusedReview() { return <button>Unused review</button>; }
    `,
    "app/components/Editor.tsx": `
      import Link from "next/link";
      export function Editor() {
        return <section>
          <button type="button">{t("save")}</button>
          <label htmlFor="title">Title</label>
          <input id="title" name="itemTitle" />
          <label>Routing mode <select><option>Automatic</option></select></label>
          <input type="hidden" aria-label="Hidden token" />
          <Link href="/platform">Operations</Link>
          <div role="switch" aria-label="Enable routing" />
          <textarea data-testid="notes" aria-label="Notes" />
          <button title="first">Duplicate</button><button title="second">Duplicate</button>
          <button>Read only test</button>
          <button hidden>Hidden button</button>
          <summary>More</summary>
        </section>;
      }
      export function Unused() { return <button>Unused</button>; }
    `,
    "app/page.tsx": `export default function Landing() { return <button>Save</button>; }`,
    "app/platform/page.tsx": `export default function Platform() { return <button>Save</button>; }`,
    "app/components/Editor.stories.tsx": `
      import { Editor } from "./Editor";
      export default { title: "Product/Editor Example", component: Editor };
      export const DefaultState = {};
    `,
    "playwright.application.config.ts": `
      const tenantRoles = ["owner", "agent"] as const;
      export default defineConfig({
        testMatch: platformUrl ? ["operator.spec.ts"] : language === "ar" ? ["arabic.spec.ts"] : ["tenant.spec.ts"],
        projects: [
          { name: "desktop", use: { viewport: { width: 1440 } } },
          { name: "mobile-390", grepInvert: /@desktop-only/u, use: { viewport: { width: 390 } } },
        ],
      });
    `,
    "playwright.storybook.config.ts": `
      export default defineConfig({ use: { viewport: { width: 1440 } } });
    `,
    "tests/hosted-platform-operator.mjs": `
      const env = { WASALX_E2E_PLATFORM_URL: origin + "/platform#tenants" };
    `,
    "tests/e2e/items.fixture.ts": `
      export async function edit(tab) {
        await tab.getByLabel("Title", { exact: true }).fill("sample");
        const mode = tab.getByRole("combobox", { name: "Routing mode" });
        await mode.selectOption("Automatic");
      }
    `,
    "tests/e2e/tenant.spec.ts": `
      import { edit } from "./items.fixture";
      const role = process.env.WASALX_E2E_ROLE;
      test("editor", { tag: "@desktop-only" }, async ({ page }) => {
        test.skip(role !== "owner");
        await page.goto("/items/sample?view=edit");
        await edit(page);
        await page.getByRole("button", { name: "Review", exact: true }).click();
        await page.locator("input[name='itemTitle']").fill("sample");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByRole("button", { name: "Duplicate", exact: true }).first().click();
        await expect(page.getByRole("button", { name: "Read only test" })).toBeVisible();
        await page.getByRole("link", { name: "Operations" }).click();
        await page.waitForURL("/platform");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.goto("/untracked");
        await page.getByTitle("first").click();
      });
      test("no active route", async ({ page }) => {
        await page.getByRole("link", { name: "Home", exact: true }).click();
      });
    `,
    "tests/e2e/arabic.spec.ts": `
      test("Arabic phone editor", async ({ page }, testInfo) => {
        test.skip(testInfo.project.name !== "mobile-390");
        await page.goto("/items/sample");
        await page.getByRole("button", { name: "حفظ", exact: true }).click();
      });
    `,
    "tests/e2e/operator.spec.ts": `
      test("operator", async ({ page }) => {
        await page.goto(process.env.WASALX_E2E_PLATFORM_URL);
        await page.getByRole("button", { name: /^Save$/u }).click();
      });
    `,
    "tests/visual/storybook.spec.ts": `
      for (const viewport of ["desktop", "phone"] as const) {
        test("shared editor", async ({ page }) => {
          if (viewport === "phone") await page.setViewportSize({ width: 390 });
          await page.goto("/iframe.html?" + new URLSearchParams({ id: "product-editor-example--default-state" }));
          await page.getByTestId("notes").fill("sample");
          if (viewport === "desktop") await page.getByRole("switch", { name: "Enable routing" }).click();
        });
      }
    `,
  };
  const { controls, rows } = uiCoverage({
    files: Object.keys(source), read: (file) => source[file],
    messages: { en: { save: "Save" }, ar: { save: "حفظ" } },
  });

  const item = "/items/[id]";
  const entries = controls.get(item);
  assert.equal(entries.length, 14);
  assert.deepEqual(entries.map(({ tag }) => tag).sort(), [
    "a", "a", "button", "button", "button", "button", "button", "button",
    "button", "div", "input", "select", "summary", "textarea",
  ]);
  assert.equal(controls.get("/").length, 2);
  assert.equal(controls.get("/platform").length, 2);
  assert(!entries.some(({ name }) => name.includes("Unused") || name.includes("Unused review") || name.includes("Hidden button")));

  const controlNames = (role, viewport) => {
    const { coveredControls } = rows.find((row) => row.role === role && row.viewport === viewport);
    return [...controls].flatMap(([route, entries]) => entries
      .filter(({ source }) => coveredControls.has(route + " " + source))
      .map(({ name }) => `${route} ${name[0]}`)).sort();
  };
  assert.deepEqual(controlNames("owner", "desktop"), [
    item + " Operations", item + " Review", item + " Routing mode", item + " Save", item + " Title", "/platform Save",
  ]);
  assert.deepEqual(controlNames("owner", "phone"), [item + " Save"]);
  assert.deepEqual(controlNames("agent", "desktop"), []);
  assert.deepEqual(controlNames("agent", "phone"), [item + " Save"]);
  assert.deepEqual(controlNames("platform_operator", "phone"), ["/platform Save"]);
  assert.deepEqual(controlNames("visual_fixture", "desktop"), [item + " Enable routing", item + " Notes"]);
  assert.deepEqual(controlNames("visual_fixture", "phone"), [item + " Notes"]);
});
