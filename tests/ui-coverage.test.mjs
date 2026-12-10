import assert from "node:assert/strict";
import test from "node:test";
import { repositoryUiCoverage, uiCoverage } from "../scripts/ui-coverage.mjs";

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
      test("platform", async ({ page }) => {
        const origin = new URL(platformUrl!).origin;
        await page.goto(origin + "/platform#tenants");
      });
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
});

test("real application and Storybook tests cover controls in the app inventory", (t) => {
  const { screens, controls, rows } = repositoryUiCoverage();
  const total = [...controls.values()].reduce(
    (count, entries) => count + entries.length,
    0,
  );
  const covered = new Set(
    rows.flatMap(({ coveredControls }) => [...coveredControls]),
  );
  t.diagnostic(
    `UI controls covered across all profiles: ${covered.size}/${total}`,
  );
  for (const { role, viewport, coveredControls, covered: routes } of rows)
    t.diagnostic(
      `${role}/${viewport}: ${coveredControls.size}/${total} controls, ${routes.length}/${screens.length} routes`,
    );

  // Collection floors: the map once reported 2/1,175 while every role passed dozens of journeys (#1419).
  // These are measured floors for the stricter attribution rules (#1433).
  // Raise them when more controls are proven. QA records any correction in the PR.
  const totalFloor = 10;
  const desktopFloors = {
    tenant_owner: { controls: 7, routes: 7 },
    tenant_admin: { controls: 4, routes: 2 },
    supervisor: { controls: 2, routes: 1 },
    agent: { controls: 1, routes: 2 },
    auditor: { controls: 3, routes: 1 },
  };
  assert(
    covered.size >= totalFloor,
    `Only ${covered.size} controls are credited across all profiles (floor ${totalFloor})`,
  );
  for (const [role, floor] of Object.entries(desktopFloors)) {
    const row = rows.find(
      (entry) => entry.role === role && entry.viewport === "desktop",
    );
    assert(
      row.coveredControls.size >= floor.controls &&
        row.covered.length >= floor.routes,
      `${role}/desktop credits ${row.coveredControls.size} controls on ${row.covered.length} routes (floor ${floor.controls} on ${floor.routes})`,
    );
  }

  // Hand-checked against the journeys: each control is used only by the roles its journey gates allow.
  const usedBy = (file, name, route = "/app") => {
    const control = controls
      .get(route)
      .find(
        ({ source, name: names }) =>
          source.startsWith(file + ":") && names.includes(name),
      );
    assert(control, `${file} declares ${name}`);
    return (role) =>
      rows
        .find((row) => row.role === role && row.viewport === "desktop")
        .coveredControls.has(route + " " + control.source);
  };
  const auditScope = usedBy("app/Audit.tsx", "Audit activity scope");
  assert(
    auditScope("auditor") && !auditScope("agent"),
    "Audit scope is used by auditors; the agent journey returns first",
  );
  const exportAudit = usedBy("app/Audit.tsx", "Export CSV…");
  assert(
    !exportAudit("tenant_owner") && !exportAudit("supervisor"),
    "A data-named notification button can also match the owner's Export CSV query",
  );
  const loadMore = usedBy("app/Inbox.tsx", "Load more conversations");
  assert(
    !loadMore("agent") && !loadMore("auditor"),
    "A data-named workspace option can also match the agent's Load more query",
  );
  const workspaceName = usedBy("app/TenantSettings.tsx", "Workspace name");
  assert(
    !workspaceName("tenant_owner") && !workspaceName("tenant_admin"),
    "The owner's Workspace name query can also match the forwarded NativeDateField label",
  );

  assert(
    usedBy("app/GroupInbox.tsx", "Show groups")("tenant_admin"),
    "The administrator chooses the Group Inbox scope by its fixed field ID",
  );
  assert(
    usedBy("app/MarketingInbox.tsx", "Match rule", "/")("tenant_owner"),
    "The owner selects the demo rule by its fixed field name",
  );
  assert(
    usedBy("app/MarketingInbox.tsx", "Message contains", "/")("tenant_owner"),
    "The owner fills the demo pattern by its fixed field name",
  );

  const owner = rows.find(
    ({ role, viewport }) => role === "tenant_owner" && viewport === "desktop",
  );
  const reply = controls
    .get("/")
    .find(({ attrs }) => attrs.get("id") === "demo-reply");
  assert(
    reply && owner?.coveredControls.has("/ " + reply.source),
    "Public-site E2E covers the demo reply field",
  );

  const story = rows.find(
    ({ role, viewport }) => role === "visual_fixture" && viewport === "desktop",
  );
  const prepare = controls
    .get("/app")
    .find(
      ({ source, name }) =>
        source.startsWith("app/MetaSignup.tsx:") &&
        name.includes("Prepare Meta setup"),
    );
  assert(
    prepare && story?.coveredControls.has("/app " + prepare.source),
    "Storybook covers the Meta signup prepare button",
  );
});

const coverageFixtures = {
  "playwright.storybook.config.ts":
    "export default defineConfig({ use: { viewport: { width: 1440 } } });",
  "tests/hosted-platform-operator.mjs":
    'const env = { WASALX_E2E_PLATFORM_URL: origin + "/platform#tenants" };',
};

test("UI coverage resolves named Playwright spec lists with locale and role spreads", () => {
  const source = {
    ...coverageFixtures,
    "app/page.tsx": "",
    "app/english/page.tsx": "",
    "app/arabic/page.tsx": "",
    "app/platform/page.tsx": "",
    "playwright.application.config.ts": `
      const tenantRoles = ["tenant_owner", "agent"] as const;
      const language = process.env.WASALX_E2E_LOCALE ?? "en";
      const role = process.env.WASALX_E2E_ROLE ?? "tenant_owner";
      const platformSpecs = language === "en" ? ["operator.spec.ts"] : [];
      const operatorSpecs = [...platformSpecs];
      const publicSpecs = ["public-site.spec.ts"];
      const tenantSpecs = [
        language === "ar" ? "arabic.spec.ts" : "english.spec.ts",
        ...(role === "tenant_owner" ? publicSpecs : []),
      ];
      export default defineConfig({
        testMatch: platformUrl ? operatorSpecs : tenantSpecs,
        projects: [{ name: "desktop", use: { viewport: { width: 1440 } } }],
      });
    `,
    "tests/e2e/public-site.spec.ts":
      'test("public site", async ({ page }) => await page.goto("/"));',
    "tests/e2e/english.spec.ts":
      'test("English fixture", async ({ page }) => await page.goto("/english"));',
    "tests/e2e/arabic.spec.ts":
      'test("Arabic fixture", async ({ page }) => await page.goto("/arabic"));',
    "tests/e2e/operator.spec.ts":
      'test("platform", async ({ page }) => await page.goto("/platform"));',
  };
  const { rows } = uiCoverage({
    files: Object.keys(source),
    read: (file) => source[file],
  });
  assert.deepEqual(
    rows
      .filter(({ viewport }) => viewport === "desktop")
      .map(({ role, covered }) => [role, covered]),
    [
      ["tenant_owner", ["/", "/arabic", "/english"]],
      ["agent", ["/arabic", "/english"]],
      ["platform_operator", ["/platform"]],
    ],
  );
});

function coveredNames(controls, row, withRoute = true) {
  return [...controls]
    .flatMap(([route, entries]) =>
      entries
        .filter(({ source }) => row.coveredControls.has(route + " " + source))
        .map(({ name }) => (withRoute ? `${route} ${name[0]}` : name[0])),
    )
    .sort();
}

test("UI control inventory follows pages, layouts and shared components and counts attributable actions", () => {
  const source = {
    "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }`,
    "app/layout.tsx": `export default function Layout({ children }) {
      return <><a href="#home">Home</a>{children}</>;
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
      const meta = { title: "Product/Editor Example", component: Editor };
      export default meta;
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
        await tab.waitForURL("/items/sample?view=edit");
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
        await page.waitForURL("/items/sample?view=edit");
        await page.getByRole("button", { name: "Review", exact: true }).click();
        await expect(page).toHaveURL("/items/sample?view=edit");
        await page.locator("input[name='itemTitle']").fill("sample");
        await page.waitForURL("/items/sample?view=edit");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.waitForURL("/items/sample?view=edit");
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
      import { textDirection } from "../../lib/i18n/locales.ts";
      for (const viewport of ["desktop", "phone"] as const) {
        test("shared editor", async ({ page }) => {
          if (viewport === "phone") await page.setViewportSize({ width: 390 });
          const story = "/iframe.html?" + new URLSearchParams({ id: "product-editor-example--default-state" });
          const response = await page.goto(story);
          expect(response?.ok()).toBe(true);
          expect(await page.evaluate(() => navigator.language.split("-")[0])).toBe("en");
          await expect(page.locator("html")).toHaveAttribute("dir", textDirection("en"));
          await page.getByTestId("notes").fill("sample");
          await page.waitForURL(story);
          if (viewport === "desktop") await page.getByRole("switch", { name: "Enable routing" }).click();
        });
      }
    `,
  };
  const { controls, rows } = uiCoverage({
    files: Object.keys(source),
    read: (file) => source[file],
    messages: { en: { save: "Save" }, ar: { save: "حفظ" } },
  });

  const item = "/items/[id]";
  const entries = controls.get(item);
  assert.equal(entries.length, 14);
  assert.deepEqual(entries.map(({ tag }) => tag).sort(), [
    "a",
    "a",
    "button",
    "button",
    "button",
    "button",
    "button",
    "button",
    "button",
    "div",
    "input",
    "select",
    "summary",
    "textarea",
  ]);
  assert.equal(controls.get("/").length, 2);
  assert.equal(controls.get("/platform").length, 2);
  assert(
    !entries.some(
      ({ name }) =>
        name.includes("Unused") ||
        name.includes("Unused review") ||
        name.includes("Hidden button"),
    ),
  );

  const controlNames = (role, viewport) => {
    return coveredNames(
      controls,
      rows.find((row) => row.role === role && row.viewport === viewport),
    );
  };
  assert.deepEqual(controlNames("owner", "desktop"), [
    item + " Review",
    item + " Routing mode",
    item + " Save",
    item + " Title",
    "/platform Save",
  ]);
  assert.deepEqual(controlNames("owner", "phone"), [item + " Save"]);
  assert.deepEqual(controlNames("agent", "desktop"), []);
  assert.deepEqual(controlNames("agent", "phone"), [item + " Save"]);
  assert.deepEqual(controlNames("platform_operator", "phone"), [
    "/platform Save",
  ]);
  assert.deepEqual(controlNames("visual_fixture", "desktop"), [
    item + " Enable routing",
    item + " Notes",
  ]);
  assert.deepEqual(controlNames("visual_fixture", "phone"), [item + " Notes"]);
});

function coverageForFixture(
  spec,
  page = "<button>Review</button>",
  files = {},
  messages,
) {
  const source = {
    "app/page.tsx": `export default function Page() { return <>${page}</>; }`,
    "app/platform/page.tsx":
      "export default function Platform() { return <button>Finish</button>; }",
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
    ...files,
  };
  const { controls, rows } = uiCoverage({
    files: Object.keys(source),
    read: (file) => source[file],
    messages,
  });
  const row = rows.find(
    ({ role, viewport }) => role === "owner" && viewport === "desktop",
  );
  return { controls, row };
}

function reviewFixture(spec, page, files) {
  const { controls, row } = coverageForFixture(spec, page, files);
  return { routes: row.covered, names: coveredNames(controls, row, false) };
}

test("forwarded JSX props can establish a competing selector match", async (t) => {
  for (const [label, use, expected] of [
    ["other attributes only", '<Region title="Details" />', ["Review"]],
    ["matching ID", '<Region id="review" />', []],
    ["different ID", '<Region id="details" />', ["Review"]],
    ["unresolved spread", "<Region {...unknown} />", ["Review"]],
    ["indirect use", "<Region />{render(Region)}", ["Review"]],
  ]) {
    await t.test(label, () => {
      const result = reviewFixture(
        `test("review", async ({ page }) => {
          await page.goto("/");
          await page.locator("#review").click();
        });`,
        undefined,
        {
          "app/page.tsx": `
            import { Region } from "./Region";
            export default function Page() { return <><button id="review">Review</button>${use}</>; }
          `,
          "app/Region.tsx":
            'export function Region(props) { return <div {...props} role="region" tabIndex={0} />; }',
        },
      );
      assert.deepEqual(result.names, expected);
    });
  }
});

test("translated names resolve conditional keys and interpolated names earn no credit", async (t) => {
  for (const [label, name, expected, withAlternate = true] of [
    ["disjoint exact name", "Inspect", ["Inspect"]],
    ["exact name can match interpolation", "Review draft", []],
    ["only possible conditional match", "Review draft", ["Inspect"], false],
  ]) {
    await t.test(label, () => {
      const { controls, row } = coverageForFixture(
        `test("review", async ({ page }) => {
          await page.goto("/");
          await page.getByRole("button", { name: "${name}", exact: true }).click();
        });`,
        `
          <button>{t(draft ? "inspect" : "reviewDraft")}</button>
          ${withAlternate ? '<button>{t("reviewItem", { name: unknown })}</button>' : ""}
        `,
        {},
        {
          en: {
            inspect: "Inspect",
            reviewDraft: "Review draft",
            reviewItem: "Review {name}",
          },
        },
      );
      assert.deepEqual(coveredNames(controls, row, false), expected);
    });
  }
});

test("unknown control names, labels and attributes neither earn nor block credit", async (t) => {
  const cases = [
    [
      "accessible name",
      '<button role="tab">Privacy & retention</button><button role="tab">{tab.title}</button>',
      'getByRole("tab", { name: "Privacy & retention" })',
      ["Privacy & retention"],
    ],
    [
      "partial conditional name",
      '<button>Review</button><button>{ready ? "Open" : tab.title}</button>',
      'getByRole("button", { name: "Review", exact: true })',
      ["Review"],
    ],
    [
      "label",
      '<input aria-label="Title" /><input aria-label={field.label} />',
      'getByLabel("Title")',
      ["Title"],
    ],
    [
      "CSS attribute with a spread",
      '<button name="review">Review</button><button {...props}>Open</button>',
      'locator("button[name=review]")',
      ["Review"],
    ],
  ];
  for (const [field, page, selector, expected] of cases) {
    await t.test(field, () => {
      const { names } = reviewFixture(
        `test("action", async ({ page }) => {
        await page.goto("/");
        await page.${selector}.click();
      });`,
        page,
      );
      assert.deepEqual(names, expected);
    });
  }
});

test("unresolved bindings shadow outer routes, names and locator aliases", async (t) => {
  const cases = [
    [
      "helper argument",
      'const label = "Review"; async function act(page, label) { await page.getByRole("button", { name: label }).click(); }',
      'await page.goto("/"); await act(page, process.env.UNKNOWN);',
      "/",
    ],
    [
      "helper locator alias",
      "async function act(action) { await action.click(); }",
      'await page.goto("/"); const action = page.getByRole("button", { name: "Review" }); await act(page.getByText(unknown));',
      "/",
    ],
    [
      "local declaration",
      'const path = "/platform";',
      "const path = unknown; await page.goto(path);",
    ],
    ...["path", "[path]", "{ path }"].map((name) => [
      "loop " + name,
      'const path = "/platform";',
      `for (const ${name} of unknownPaths) await page.goto(path);`,
    ]),
  ];
  for (const [label, outer, body, route] of cases) {
    await t.test(label, () => {
      const { routes, names } = reviewFixture(
        `${outer} test("binding", async ({ page }) => { ${body} });`,
      );
      assert.deepEqual(
        { routes, names },
        { routes: route ? [route] : [], names: [] },
      );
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
      const { names } = reviewFixture(
        `
        test("navigate", async ({ page }) => {
          await page.goto("/");
          ${action}
          await page.getByRole("button", { name: "Review", exact: true }).click();
          await page.waitForURL("/platform");
          await page.getByRole("button", { name: "Finish", exact: true }).click();
        });
      `,
        '<a href="/platform">Operations</a><button>Review</button>',
      );
      assert(names.includes("Finish"));
      assert(!names.includes("Review"));
    });
  }
});

test("assignments and loops update or invalidate previously known routes", async (t) => {
  const cases = [
    ["simple assignment", "path = unknown;"],
    ["compound assignment", "path += suffix;"],
    ["destructuring assignment", "({ path } = unknown);"],
    ["array assignment", "[path] = unknown;"],
    ["conditional assignment", 'if (condition) path = "/other";'],
    ["conditional compound assignment", "condition && (path += suffix);"],
    ["unknown while loop", 'while (condition) path = "/other";'],
    ["non-declaration for-of", "for (path of unknown) await page.goto(path);"],
    ["non-declaration for-in", "for (path in unknown) await page.goto(path);"],
    ["destructured for-of", "for ({ path } of unknown) await page.goto(path);"],
    [
      "assignment to an object member",
      "const config = { path }; config.path = unknown; path = config.path;",
    ],
    ["known assignment", 'path = "/";', ["/"]],
    ["known compound assignment", 'path = ""; path += "/";', ["/"]],
    [
      "known non-declaration for-of",
      'for (path of ["/"]) await page.goto(path);',
      ["/"],
    ],
  ];
  for (const [name, statements, expected = []] of cases) {
    await t.test(name, () => {
      const result = reviewFixture(`test("binding", async ({ page }) => {
        let path = "/platform";
        ${statements}
        await page.goto(path);
      });`);
      assert.deepEqual(result.routes, expected);
    });
  }
});

test("later calls respect the lexical binding of a locator or variable", async (t) => {
  const cases = [
    [
      "locator reassignment",
      "",
      `test("test", async ({ page }) => {
      await page.goto("/");
      let action = page.getByRole("button", { name: "Review" });
      action = page.getByRole("button", { name: unknown });
      await action.click();
    });`,
      ["/"],
    ],
    [
      "uncalled local helper shadows the module helper",
      'async function open(page) { await page.goto("/platform"); }',
      `test("test", async ({ page }) => { const open = unknown; await open(page); });`,
      [],
    ],
    [
      "unknown closure can assign a captured variable",
      "",
      `test("test", async ({ page }) => {
      let path = "/platform";
      const invalidate = () => { path = unknown; };
      invalidate();
      await page.goto(path);
    });`,
      [],
    ],
    [
      "test fixture shadows the outer label",
      'const label = "Review";',
      `test("test", async ({ page, label }) => {
      await page.goto("/");
      await page.getByRole("button", { name: label }).click();
    });`,
      ["/"],
    ],
    [
      "arrow callback parameter",
      'const path = "/platform";',
      `test("test", async ({ page }) => {
      unknown.forEach(async (path) => { await page.goto(path); });
    });`,
      [],
    ],
    [
      "function callback parameter",
      'const path = "/platform";',
      `test("test", async ({ page }) => {
      unknown.forEach(async function (path) { await page.goto(path); });
    });`,
      [],
    ],
    [
      "uncalled function expression",
      "",
      `test("test", async ({ page }) => {
      await page.goto("/");
      const unused = async function () { await page.getByRole("button", { name: "Review" }).click(); };
    });`,
      ["/"],
    ],
    [
      "cross-file helper scope",
      'import { open } from "./open.fixture";',
      `test("test", async ({ page }) => {
      const path = "/platform";
      await open(page);
    });`,
      [],
      {
        "tests/e2e/open.fixture.ts":
          "export async function open(page) { await page.goto(path); }",
      },
    ],
    [
      "cross-file module binding",
      'import { open } from "./open.fixture";',
      `test("test", async ({ page }) => {
      const path = "/platform";
      await open(page);
    });`,
      ["/"],
      {
        "tests/e2e/open.fixture.ts":
          'const path = "/"; export async function open(page) { await page.goto(path); }',
      },
    ],
  ];
  for (const [name, outer, body, routes, files] of cases) {
    await t.test(name, () => {
      assert.deepEqual(reviewFixture(outer + "\n" + body, undefined, files), {
        routes,
        names: [],
      });
    });
  }
});

test("a locator retains its page when passed beside a differently bound page", () => {
  const result = reviewFixture(`
    async function activate(page, button) {
      await page.goto("/platform");
      await button.click();
    }
    test("two pages", async ({ page }) => {
      await page.goto("/");
      const button = page.getByRole("button");
      const popup = await page.context().newPage();
      await activate(popup, button);
    });
  `);
  assert.deepEqual(result, { routes: ["/", "/platform"], names: ["Review"] });
});

test("unresolved navigation and asynchronous siblings do not supply route evidence", async (t) => {
  const cases = [
    [
      "awaited arrow helper navigates in order",
      "await nav(page);",
      'const nav = async (p) => { await p.goto("/platform"); };',
      ["/", "/platform"],
    ],
    [
      "external helper",
      "await nav(page);",
      'import { nav } from "../helpers/nav";',
    ],
    [
      "external helper without explicit arguments",
      "await nav();",
      'import { nav } from "../helpers/nav";',
    ],
    ["helper object", "await helpers.open(page);"],
    ["conditional helper", "if (condition) await helpers.open(page);"],
    [
      "conditional arrow helper",
      "if (condition) await nav(page);",
      'const nav = async (p) => { await p.goto("/platform"); };',
    ],
    [
      "locator argument",
      'const button = page.getByRole("button"); await helpers.activate(button);',
    ],
    [
      "unknown locator argument",
      'await helpers.activate(page.getByRole("button", { name: unknown }));',
    ],
    [
      "closed-over page",
      'const open = () => page.goto("/platform"); await open();',
    ],
    [
      "dispatch event",
      'await page.getByRole("link", { name: "Operations" }).dispatchEvent("click");',
    ],
    [
      "evaluate handle",
      'await page.evaluateHandle(() => location.assign("/platform"));',
    ],
    [
      "evaluate can navigate while inspecting browser language",
      'await page.evaluate(() => { location.assign("/platform"); return navigator.language; });',
    ],
    ["form submission", 'await page.locator("form").submit();'],
    [
      "unknown switch",
      'switch (choice) { case "a": await page.goto("/platform"); break; case "b": await page.getByRole("button").click(); break; }',
    ],
    [
      "unawaited URL observer",
      'const pending = page.waitForURL("/platform"); await page.getByRole("button", { name: "Finish" }).click(); await pending;',
    ],
    [
      "concurrent URL and action",
      'await Promise.all([page.waitForURL("/platform"), page.getByRole("button", { name: "Finish" }).click()]);',
    ],
  ];
  for (const [name, action, outer = "", routes = ["/"]] of cases) {
    await t.test(name, () => {
      const result = reviewFixture(
        `${outer}
        test("navigation", async ({ page }) => {
          await page.goto("/");
          ${action}
          await page.getByRole("button", { name: "Review" }).click();
        });
      `,
        '<a href="/platform">Operations</a><button>Review</button>',
      );
      assert.deepEqual(result, { routes, names: [] });
    });
  }
});

test("unknown locator options block matches; uncertain elements earn no credit", async (t) => {
  const cases = [
    [
      "unknown role exact option",
      "<button>Save draft</button>",
      'getByRole("button", { name: "Save", exact: unknown })',
    ],
    [
      "unknown label exact option",
      '<input aria-label="Save draft" />',
      'getByLabel("Save", { exact: unknown })',
    ],
    [
      "unknown title exact option",
      '<button title="Save draft">Review</button>',
      'getByTitle("Save", { exact: unknown })',
    ],
    [
      "unknown placeholder exact option",
      '<input placeholder="Save draft" />',
      'getByPlaceholder("Save", { exact: unknown })',
    ],
    [
      "unknown shorthand option",
      "<button>Save draft</button>",
      'getByRole("button", { name: "Save", exact })',
    ],
    [
      "unknown option object",
      "<button>Save draft</button>",
      'getByRole("button", options)',
    ],
    [
      "dynamic role without locator name",
      "<button>Review</button><div role={dynamicRole}>Other</div>",
      'getByRole("button")',
      ["Review"],
    ],
    [
      "dynamic role with locator name",
      "<button>Review</button><div role={dynamicRole}>Other</div>",
      'getByRole("button", { name: "Review" })',
      ["Review"],
    ],
    [
      "a spread can override hidden",
      "<button>Review</button><div hidden {...props} role={dynamicRole}>Other</div>",
      'getByRole("button")',
      ["Review"],
    ],
    [
      "anchor with spread props",
      '<a href="#home">Home</a><a {...props}>Other</a>',
      'getByRole("link", { name: "Home" })',
      ["Home"],
    ],
    [
      "false JSX attribute",
      "<button disabled={false}>Review</button>",
      'locator("button[disabled]")',
    ],
  ];
  for (const [name, page, locator, expected = []] of cases) {
    await t.test(name, () => {
      const result = reviewFixture(
        `
        const exact = unknown;
        test("action", async ({ page }) => {
          await page.goto("/");
          await page.${locator}.click();
        });
      `,
        page,
      );
      assert.deepEqual(result.names, expected);
    });
  }
});

test("dynamic labels in a reachable component leave other files' controls unnamed, not blocking", () => {
  const result = reviewFixture(
    `test("label", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel("Title").fill("sample");
  });`,
    undefined,
    {
      "app/page.tsx": `import { Field } from "./Field";
      export default function Page() { return <><Field /><input aria-label="Title" /><input id="other" /></>; }`,
      "app/Field.tsx":
        "export function Field() { return <label htmlFor={target}>Title</label>; }",
    },
  );
  assert.deepEqual(result.names, ["Title"]);
});

test("only known interactive declarations enter the inventory", async (t) => {
  const controls = '<button>Review</button><a href="#home">Home</a>';
  const passive = `<div role={a ? "alert" : b ? "status" : undefined}>Other</div>
    <aside role={(open ? "dialog" : null)}>Other</aside>`;
  const cases = [
    [
      "conditional passive roles",
      passive,
      'getByRole("button", { name: "Review" })',
      ["Review"],
    ],
    [
      "unknown role",
      "<div role={dynamicRole}>Other</div>",
      'getByRole("button", { name: "Review" })',
      ["Review"],
    ],
    [
      "unknown anchor props",
      "<a {...props}>Other</a>",
      'getByRole("link", { name: "Home" })',
      ["Home"],
    ],
    [
      "unknown role with JSX props",
      "<div {...props}>Other</div>",
      'getByRole("button")',
      ["Review"],
    ],
    [
      "unknown dialog props",
      "<dialog {...props} />",
      'getByRole("button")',
      ["Review"],
    ],
  ];
  for (const [name, extra, locator, covered] of cases) {
    await t.test(name, () => {
      const result = coverageForFixture(
        `test("review", async ({ page }) => {
          await page.goto("/");
          await page.${locator}.click();
        });`,
        controls + extra,
      );
      assert.deepEqual(
        result.controls.get("/").map(({ tag }) => tag),
        ["button", "a"],
      );
      assert.deepEqual(
        coveredNames(result.controls, result.row, false),
        covered,
      );
    });
  }
});

test("module initialization and uncertain calls invalidate stale bindings", async (t) => {
  for (const [name, initialization, routes = []] of [
    ["top-level assignment", "target = unknown;"],
    ["top-level conditional assignment", 'if (unknown) target = "/";'],
    ["top-level loop assignment", 'while (unknown) target = "/";'],
    ["known top-level assignment", 'target = "/";', ["/"]],
  ]) {
    await t.test(name, () => {
      const result = reviewFixture(
        `import { open } from "./open.fixture";
          test("open", async ({ page }) => { await open(page); });`,
        undefined,
        {
          "tests/e2e/open.fixture.ts": `
          let target = "/platform";
          ${initialization}
          export async function open(page) { await page.goto(target); }
        `,
        },
      );
      assert.deepEqual(result.routes, routes);
    });
  }
  for (const [name, outer, body, routes = []] of [
    [
      "rest parameter is not a scalar",
      "async function open(page, ...path) { await page.goto(path); }",
      'await open(page, "/platform");',
    ],
    [
      "rest parameter preserves the argument list",
      "async function open(page, ...paths) { await page.goto(paths[1]); }",
      'await open(page, "/platform", "/");',
      ["/"],
    ],
    [
      "named callback updates module binding",
      'let path = "/platform"; function mutate() { path = unknown; }',
      "unknownItems.forEach(mutate); await page.goto(path);",
    ],
    [
      "variable callback updates captured binding",
      "",
      'let path = "/platform"; const mutate = () => { path = unknown; }; unknownItems.forEach(mutate); await page.goto(path);',
    ],
    [
      "unknown logical or assignment",
      "",
      'let gate = unknown; gate ||= await page.goto("/platform");',
    ],
    [
      "unknown logical and assignment",
      "",
      'let gate = unknown; gate &&= await page.goto("/platform");',
    ],
    [
      "unknown nullish assignment",
      "",
      'let gate = unknown; gate ??= await page.goto("/platform");',
    ],
    [
      "short-circuited assignment",
      "",
      'let gate = true; gate ||= await page.goto("/platform");',
    ],
    [
      "known logical assignment",
      "",
      'let path = null; path ??= "/"; await page.goto(path);',
      ["/"],
    ],
    [
      "conditional var declaration",
      "",
      'var path = "/platform"; if (unknown) { var path = "/"; } await page.goto(path);',
    ],
    [
      "function var shadows module binding",
      'const path = "/platform";',
      'await page.goto(path); if (unknown) { var path = "/"; }',
    ],
    [
      "known block var assignment",
      "",
      'var path = "/platform"; if (true) { var path = "/"; } await page.goto(path);',
      ["/"],
    ],
    [
      "array mutator",
      "",
      'const paths = ["/"]; paths.pop(); for (const path of paths) await page.goto(path);',
    ],
    [
      "container alias and unrecognized method",
      "",
      'const config = { path: "/platform" }; const alias = config; alias[method](); await page.goto(config.path);',
    ],
    [
      "object method may mutate a captured binding",
      "",
      'let path = "/platform"; const helper = { open() { path = unknown; } }; helper.open(); await page.goto(path);',
    ],
    [
      "unresolved spread cannot bind later positional arguments",
      "async function open(page, previous, path) { await page.goto(path); }",
      'await open(page, ...unknown, "/platform");',
    ],
    [
      "array read-only method",
      "",
      'const paths = ["/"]; paths.includes("/"); await page.goto(paths[0]);',
      ["/"],
    ],
  ]) {
    await t.test(name, () => {
      const result = reviewFixture(
        `${outer}\n test("binding", async ({ page }) => { ${body} });`,
      );
      assert.deepEqual(result.routes, routes);
    });
  }
});

test("unmodeled navigation and exception paths prevent stale route credit", async (t) => {
  const review = 'await page.getByRole("button", { name: "Review" }).click();';
  const platform = ["/", "/platform"];
  for (const [name, statements, routes = ["/"]] of [
    [
      "nested member call navigates in order",
      'const obj = { sub: { open: async () => { await page.goto("/platform"); } } }; await obj.sub.open();',
      platform,
    ],
    [
      "element access call navigates in order",
      'const helpers = { open: async () => { await page.goto("/platform"); } }; await helpers["open"]();',
      platform,
    ],
    [
      "immediately invoked function navigates in order",
      'await (async () => { await page.goto("/platform"); })();',
      platform,
    ],
    [
      "named callback",
      'const nav = async () => { await page.goto("/platform"); }; unknownItems.forEach(nav);',
    ],
    ["unbound call", "unknownHelper();"],
    ["conditional unbound call", "if (unknown) unknownHelper();"],
    [
      "lookalike Playwright configuration call",
      "const test = helper; test.use();",
    ],
    [
      "unmodeled method named like a read-only locator method",
      "obj.sub.count();",
    ],
    [
      "try may navigate before catch",
      'try { await page.goto("/platform"); } catch {}',
    ],
    ["catch can navigate", "try { maybeThrow(); } catch { unknownHelper(); }"],
  ]) {
    await t.test(name, () => {
      const result = reviewFixture(`test("navigate", async ({ page }) => {
        await page.goto("/");
        ${statements}
        ${review}
      });`);
      assert.deepEqual(result, { routes, names: [] });
    });
  }
  await t.test(
    "known assertions and logging retain the established route",
    () => {
      const result = reviewFixture(`test("navigate", async ({ page }) => {
      await page.goto("/");
      expect(true).toBe(true);
      console.log("verified");
      ${review}
    });`);
      assert.deepEqual(result, { routes: ["/"], names: ["Review"] });
    },
  );
  for (const [name, body, routes = []] of [
    [
      "catch cannot borrow the try route",
      'try { await page.goto("/platform"); } catch { await page.getByRole("button", { name: "Finish" }).click(); }',
    ],
    [
      "finally cannot borrow the successful try route after a throw",
      `try { await page.goto("/"); maybeThrow(); } finally { ${review} }`,
      ["/"],
    ],
    [
      "try may throw before binding assignment",
      'let path = "/platform"; try { maybeThrow(); path = "/"; } catch {} await page.goto(path);',
    ],
    [
      "catch parameter shadows outer binding",
      'const path = "/platform"; try { maybeThrow(); } catch (path) { await page.goto(path); }',
    ],
    [
      "catch binding mutation is conditional",
      'let path = "/platform"; try { maybeThrow(); } catch { path = "/"; } finally { await page.goto(path); }',
    ],
    [
      "known URL recovers after try and catch",
      'try { maybeThrow(); } catch {} await page.goto("/");',
      ["/"],
    ],
  ]) {
    await t.test(name, () => {
      assert.deepEqual(
        reviewFixture(`test("exception", async ({ page }) => { ${body} });`),
        { routes, names: [] },
      );
    });
  }
});

test("unmodeled role options prevent credit; uncertain hidden text earns none", async (t) => {
  const visible = "<button>Review</button>";
  const duplicate = visible + "<button hidden>Review</button>";
  for (const [name, page, options, names = []] of [
    [
      "dynamic aria-hidden descendant",
      visible +
        "<button>Review<span aria-hidden={unknown}> draft</span></button>",
      "",
      ["Review"],
    ],
    [
      "dynamic hidden descendant",
      visible + "<button>Review<span hidden={unknown}> draft</span></button>",
      "",
      ["Review"],
    ],
    [
      "spread can hide descendant",
      visible + "<button>Review<span {...props}> draft</span></button>",
      "",
      ["Review"],
    ],
    [
      "explicitly hidden descendant",
      "<button>Review<span hidden> draft</span></button>",
      "",
      ["Review"],
    ],
    ["include hidden", duplicate, ", includeHidden: true"],
    ["unknown include hidden", duplicate, ", includeHidden: unknown"],
    [
      "exclude hidden explicitly",
      duplicate,
      ", includeHidden: false",
      ["Review"],
    ],
    ["unknown role state", visible, ", pressed: unknown"],
    ["unmodeled role state", visible, ", pressed: true"],
  ]) {
    await t.test(name, () => {
      const result = reviewFixture(
        `test("review", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Review", exact: true${options} }).click();
      });`,
        page,
      );
      assert.deepEqual(result.names, names);
    });
  }
});
