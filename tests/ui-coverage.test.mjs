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

const coverageFixtures = {
  "playwright.storybook.config.ts": 'export default defineConfig({ use: { viewport: { width: 1440 } } });',
  "tests/hosted-platform-operator.mjs": 'const env = { WASALX_E2E_PLATFORM_URL: origin + "/platform#tenants" };',
};

function coveredNames(controls, row, withRoute = true) {
  return [...controls].flatMap(([route, entries]) => entries
    .filter(({ source }) => row.coveredControls.has(route + " " + source))
    .map(({ name }) => withRoute ? `${route} ${name[0]}` : name[0])).sort();
}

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
    ...coverageFixtures,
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
        await expect(page).toHaveURL("/items/sample?view=edit");
        await page.locator("input[name='itemTitle']").fill("sample");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByRole("button", { name: "Duplicate", exact: true }).first().click();
        await expect(page.getByRole("button", { name: "Read only test" })).toBeVisible();
        await page.waitForURL("/items/sample?view=edit");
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
    return coveredNames(controls, rows.find((row) => row.role === role && row.viewport === viewport));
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

function reviewFixture(spec, page = '<button>Review</button>') {
  const source = {
    "app/page.tsx": `export default function Page() { return <>${page}</>; }`,
    "app/platform/page.tsx": 'export default function Platform() { return <button>Finish</button>; }',
    "playwright.application.config.ts": `
      const tenantRoles = ["owner"];
      export default defineConfig({
        testMatch: platformUrl ? ["operator.spec.ts"] : ["tenant.spec.ts"],
        projects: [{ name: "desktop", use: { viewport: { width: 1440 } } }],
      });
    `,
    ...coverageFixtures,
    "tests/e2e/operator.spec.ts": "",
    "tests/e2e/tenant.spec.ts": spec,
  };
  const { controls, rows } = uiCoverage({ files: Object.keys(source), read: (file) => source[file] });
  const row = rows.find(({ role, viewport }) => role === "owner" && viewport === "desktop");
  return { routes: row.covered, names: coveredNames(controls, row, false) };
}

test("unknown control names, labels and attributes prevent unique Playwright matches", async (t) => {
  const cases = [
    ["accessible name", '<button role="tab">Privacy & retention</button><button role="tab">{tab.title}</button>',
      'getByRole("tab", { name: "Privacy & retention" })'],
    ["partial conditional name", '<button>Review</button><button>{ready ? "Open" : tab.title}</button>',
      'getByRole("button", { name: "Review", exact: true })'],
    ["label", '<input aria-label="Title" /><input aria-label={field.label} />',
      'getByLabel("Title")'],
    ["CSS attribute with a spread", '<button name="review">Review</button><button {...props}>Open</button>',
      'locator("button[name=review]")'],
  ];
  for (const [field, page, selector] of cases) {
    await t.test(field, () => {
      const { names } = reviewFixture(`test("action", async ({ page }) => {
        await page.goto("/");
        await page.${selector}.click();
      });`, page);
      assert.deepEqual(names, []);
    });
  }
});

test("unresolved bindings shadow outer routes, names and locator aliases", async (t) => {
  const cases = [
    ["helper argument", 'const label = "Review"; async function act(page, label) { await page.getByRole("button", { name: label }).click(); }',
      'await page.goto("/"); await act(page, process.env.UNKNOWN);', "/"],
    ["helper locator alias", 'async function act(action) { await action.click(); }',
      'await page.goto("/"); const action = page.getByRole("button", { name: "Review" }); await act(page.getByText(unknown));', "/"],
    ["local declaration", 'const path = "/platform";', 'const path = unknown; await page.goto(path);'],
    ...["path", "[path]", "{ path }"].map((name) => [
      "loop " + name, 'const path = "/platform";', `for (const ${name} of unknownPaths) await page.goto(path);`,
    ]),
  ];
  for (const [label, outer, body, route] of cases) {
    await t.test(label, () => {
      const { routes, names } = reviewFixture(`${outer} test("binding", async ({ page }) => { ${body} });`);
      assert.deepEqual({ routes, names }, { routes: route ? [route] : [], names: [] });
    });
  }
});

test("navigation-capable actions clear the current route until a URL is known again", async (t) => {
  for (const action of [
    'await page.getByRole("link", { name: "Operations" }).click();',
    'await page.getByRole("link", { name: dynamicName }).click();',
    'const alias = page; await alias.goto("/platform");',
    'if (condition) await page.getByRole("link", { name: "Operations" }).click();',
  ]) {
    await t.test(action, () => {
      const { names } = reviewFixture(`
        test("navigate", async ({ page }) => {
          await page.goto("/");
          ${action}
          await page.getByRole("button", { name: "Review", exact: true }).click();
          await page.waitForURL("/platform");
          await page.getByRole("button", { name: "Finish", exact: true }).click();
        });
      `, '<a href="/platform">Operations</a><button>Review</button>');
      assert(names.includes("Finish"));
      assert(!names.includes("Review"));
    });
  }
});
