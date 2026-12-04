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
