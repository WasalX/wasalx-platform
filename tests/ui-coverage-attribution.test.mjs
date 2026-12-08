import assert from "node:assert/strict";
import test from "node:test";
import { catalogFiles, uiCoverage } from "../scripts/ui-coverage.mjs";

// Journey shapes from the application suite that the coverage map once credited as zero (#1419).
const app = `
  export default function Page() {
    return <>
      <button>{t("save")}</button>
      <button>{t("refresh")}</button>
      <button>{row.title}</button>
      <a href="/platform">{t("operations")}</a>
      <button role="tab">{t(\`tabs.\${tab}\`)}</button>
      <button id="dynamic-tab" role="tab">{t("tabs.privacy")}</button>
      <label htmlFor={\`field-\${id}\`}>Field</label>
      <input id={\`field-\${id}\`} />
    </>;
  }
`;
const messages = {
  en: {
    save: "Save",
    refresh: "Refresh status",
    operations: "Operations",
    "tabs.general": "General",
    "tabs.privacy": "Privacy & retention",
  },
};

function credited(spec, extra = {}) {
  const source = {
    "app/page.tsx": app,
    "app/platform/page.tsx":
      "export default function Platform() { return <button>Finish</button>; }",
    "playwright.application.config.ts": `
      const tenantRoles = ["owner", "agent"];
      export default defineConfig({
        testMatch: platformUrl ? ["operator.spec.ts"] : ["tenant.spec.ts"],
        projects: [{ name: "desktop", use: { viewport: { width: 1440 } } }],
      });
    `,
    "playwright.storybook.config.ts":
      "export default defineConfig({ use: { viewport: { width: 1440 } } });",
    "tests/hosted-platform-operator.mjs":
      'const env = { WASALX_E2E_PLATFORM_URL: origin + "/platform#tenants" };',
    "tests/e2e/operator.spec.ts": "",
    "tests/e2e/tenant.spec.ts": `
      import { getMessages } from "../../lib/i18n/messages";
      import { createTranslator } from "../../lib/i18n/translate";
      const role = process.env.WASALX_E2E_ROLE;
      const locale = process.env.WASALX_E2E_LOCALE;
      ${spec}
    `,
    ...extra,
  };
  const { controls, rows } = uiCoverage({
    files: Object.keys(source),
    read: (file) => source[file],
    messages,
  });
  const names = new Map(
    [...controls].flatMap(([route, entries]) =>
      entries.map(({ source, name }) => [route + " " + source, name[0]]),
    ),
  );
  return Object.fromEntries(
    rows
      .filter(({ viewport }) => viewport === "desktop")
      .map(({ role, coveredControls }) => [
        role,
        [...coveredControls].map((key) => names.get(key)).sort(),
      ]),
  );
}

test("translators and pure helpers resolve names and locators", () => {
  const result = credited(`
    test("helpers", async ({ page }) => {
      const t = createTranslator(getMessages(locale));
      const copy = (key) => getMessages(locale)[key];
      const button = (key) => page.getByRole("button", { name: copy(key), exact: true });
      await page.goto("/");
      await page.getByRole("button", { name: t("save"), exact: true }).click();
      await button("refresh").click();
    });
  `);
  assert.deepEqual(result.owner, ["Refresh status", "Save"]);
});

test("a data-driven name does not block a definite match", () => {
  const result = credited(`
    test("definite", async ({ page }) => {
      await page.goto("/");
      await page.getByRole("button", { name: "Save", exact: true }).click();
    });
  `);
  assert.deepEqual(result.owner, ["Save"]);
});

test("template message keys give the names their catalogue entries allow", () => {
  const result = credited(`
    test("tabs", async ({ page }) => {
      await page.goto("/");
      await page.getByRole("tab", { name: "General", exact: true }).click();
    });
  `);
  assert.deepEqual(result.owner, ["General"]);
});

test("an action on a non-link control keeps the route; a link changes it", () => {
  const result = credited(`
    test("sequence", async ({ page }) => {
      await page.goto("/?view=items");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("button", { name: "Refresh status", exact: true }).click();
      await page.getByRole("link", { name: "Operations", exact: true }).click();
      await page.getByRole("button", { name: "Finish", exact: true }).click();
    });
  `);
  assert.deepEqual(result.owner, ["Operations", "Refresh status", "Save"]);
});

test("a role gate that returns from a block stops later credit for that role", () => {
  const result = credited(`
    test("gated", async ({ page }) => {
      await page.goto("/");
      if (role !== "owner") {
        await page.getByRole("button", { name: "Refresh status", exact: true }).click();
        return;
      }
      await page.getByRole("button", { name: "Save", exact: true }).click();
    });
  `);
  assert.deepEqual(result.owner, ["Save"]);
  assert.deepEqual(result.agent, ["Refresh status"]);
});

test("awaited closures and their returned locators count as journey evidence", () => {
  const result = credited(`
    test("closure", async ({ page }) => {
      const open = async () => {
        await page.goto("/");
        return page.getByRole("button", { name: "Save", exact: true });
      };
      const save = await open();
      await save.click();
    });
  `);
  assert.deepEqual(result.owner, ["Save"]);
});

test("route-neutral data calls and page listeners keep the route", () => {
  const result = credited(`
    test("neutral", async ({ page }) => {
      const writes = [];
      page.on("request", (request) => { writes.push(unknownHelper(request)); });
      await page.goto("/");
      writes.filter((entry) => entry.ok).map(String);
      Object.keys({ a: 1 });
      await page.getByRole("button", { name: "Save", exact: true }).click();
    });
  `);
  assert.deepEqual(result.owner, ["Save"]);
});

test("an unbounded template key is an unknown name that neither earns nor blocks", () => {
  const result = credited(
    `
    test("unbounded", async ({ page }) => {
      await page.goto("/");
      await page.getByRole("button", { name: "Refresh status", exact: true }).click();
      await page.getByRole("button", { name: "General", exact: true }).click();
    });
  `,
    {
      "app/page.tsx": `
        export default function Page() {
          return <>
            <button>{t("refresh")}</button>
            <button>{t(\`\${group}\${suffix}\`)}</button>
          </>;
        }
      `,
    },
  );
  assert.deepEqual(result.owner, ["Refresh status"]);
});

test("positional locators credit only when no other control can match", async (t) => {
  for (const [label, locator, expected] of [
    [
      "nth beside data-named rows",
      'getByRole("button", { name: "Save", exact: true }).nth(1)',
      [],
    ],
    [
      "first beside data-named rows",
      'getByRole("button", { name: "Save", exact: true }).first()',
      [],
    ],
    [
      "last of a scoped list",
      'locator("main").getByRole("button", { name: "Save" }).last()',
      [],
    ],
    [
      "first of the only possible tabs",
      'getByRole("tab", { name: "General", exact: true }).first()',
      ["General"],
    ],
  ]) {
    await t.test(label, () => {
      const result = credited(`
        test("positional", async ({ page }) => {
          await page.goto("/");
          await page.${locator}.click();
        });
      `);
      assert.deepEqual(result.owner, expected);
    });
  }
});

test("scoped locators credit only when no other control on the route can match", async (t) => {
  for (const [label, locator, expected] of [
    [
      "data-named rows may be the scoped hit",
      'page.locator("main").getByRole("button", { name: "Save", exact: true })',
      [],
    ],
    [
      "chained region scope",
      'page.getByRole("region").getByRole("button", { name: "Refresh status", exact: true })',
      [],
    ],
    [
      "helper-returned scope",
      'section().getByRole("button", { name: "Refresh status", exact: true })',
      [],
    ],
    [
      "the only possible link",
      'page.locator("main").getByRole("link", { name: "Operations", exact: true })',
      ["Operations"],
    ],
  ]) {
    await t.test(label, () => {
      const result = credited(`
        test("scoped", async ({ page }) => {
          const section = () => page.locator("section");
          await page.goto("/");
          await ${locator}.click();
        });
      `);
      assert.deepEqual(result.owner, expected);
    });
  }
});

test("locator options that narrow the query earn no credit", async (t) => {
  const page = `
    export default function Page() {
      return <>
        <button data-action="delete">Delete</button>
        {rows.map((row) => <button {...row.props}>{row.title}</button>)}
      </>;
    }
  `;
  for (const [label, locator, expected] of [
    ["hasText", '{ hasText: "Invoice" }', []],
    ["hasNotText", '{ hasNotText: "Delete" }', []],
    ["has", '{ has: page.getByText("Invoice") }', []],
    ["hasNot", '{ hasNot: page.getByText("Delete") }', []],
    ["no option", "", ["Delete"]],
  ]) {
    await t.test(label, () => {
      const result = credited(
        `
        test("options", async ({ page }) => {
          await page.goto("/");
          await page.locator("button[data-action=delete]"${locator && ", " + locator}).click();
        });
      `,
        { "app/page.tsx": page },
      );
      assert.deepEqual(result.owner, expected);
    });
  }
});

test("catalogue discovery reads listings with either path separator", () => {
  assert.deepEqual(
    catalogFiles([
      "en\\tenant.ts",
      "en/index.ts",
      "ar\\index.ts",
      "en\\nested\\deep.ts",
      "README.md",
    ]),
    [
      ["lib/i18n/messages/en/tenant", "en/tenant.ts"],
      ["lib/i18n/messages/en", "en/index.ts"],
      ["lib/i18n/messages/ar", "ar/index.ts"],
    ],
  );
});

test("a click the matcher cannot place clears the route", async (t) => {
  const textLink = `
    export default function Page() {
      return <>
        <a href="/platform"><span>Operations</span> hub</a>
        <button>{t("save")}</button>
      </>;
    }
  `;
  const unknownRole = `
    export default function Page() {
      return <>
        <button role={kind}>Open</button>
        <button>{t("save")}</button>
      </>;
    }
  `;
  for (const [label, click, page, expected] of [
    ["unparseable CSS", 'locator("a.nav")', undefined, []],
    ["non-exact text", 'getByText("Operations")', undefined, []],
    [
      "exact text that may sit inside a link",
      'getByText("Operations", { exact: true })',
      textLink,
      [],
    ],
    [
      "a control whose role is unknown",
      'getByRole("link", { name: "Open", exact: true })',
      unknownRole,
      [],
    ],
    [
      "a role that can sit inside a link",
      'getByRole("heading", { name: "Operations" })',
      undefined,
      [],
    ],
    [
      "exact text proven on a button keeps the route",
      'getByText("Refresh status", { exact: true })',
      undefined,
      ["Refresh status", "Save"],
    ],
  ]) {
    await t.test(label, () => {
      const result = credited(
        `
        test("route", async ({ page }) => {
          await page.goto("/");
          await page.${click}.click();
          await page.getByRole("button", { name: "Save", exact: true }).click();
        });
      `,
        page ? { "app/page.tsx": page } : {},
      );
      assert.deepEqual(result.owner, expected);
    });
  }
});

test("a definite non-link match keeps the route beside a control whose role is unknown", () => {
  const result = credited(
    `
    test("dialog", async ({ page }) => {
      await page.goto("/");
      await page.getByRole("tab", { name: "General", exact: true }).click();
      await page.getByRole("button", { name: "Save", exact: true }).click();
    });
  `,
    {
      "app/page.tsx": `
        export default function Page() {
          return <>
            <dialog {...props}><p>Details</p></dialog>
            <button role="tab">{t("tabs.general")}</button>
            <button>{t("save")}</button>
          </>;
        }
      `,
    },
  );
  assert.deepEqual(result.owner, ["General", "Save"]);
});

test("control handlers can change the route after a definite match", async (t) => {
  for (const [label, control, staysOnRoute] of [
    [
      "location.assign",
      '<button onClick={() => window.location.assign("/platform")}>Leave</button>',
    ],
    [
      "form submit and imported handler",
      "<form onSubmit={leave}><button>Leave</button></form>",
    ],
    [
      "location.replace",
      '<button onClick={() => location.replace("/platform")}>Leave</button>',
    ],
    [
      "window.location assignment",
      '<button onClick={() => { window.location = "/platform"; }}>Leave</button>',
    ],
    [
      "router push",
      '<button onClick={() => router.push("/platform")}>Leave</button>',
    ],
    [
      "router replace",
      '<button onClick={() => router.replace("/platform")}>Leave</button>',
    ],
    [
      "history pushState to another pathname",
      '<button onClick={() => history.pushState(null, "", "/platform")}>Leave</button>',
    ],
    [
      "history replaceState within the pathname",
      '<button onClick={() => history.replaceState(null, "", "?view=next")}>Leave</button>',
      true,
    ],
    [
      "a history update built from the current URL",
      '<button onClick={() => history.replaceState(null, "", queryUrl(window.location.href))}>Leave</button>',
      true,
    ],
    [
      "a history update that checks whether search parameters changed",
      "<button onClick={syncQuery}>Leave</button>",
      true,
    ],
    [
      "a history update that rewrites its URL parameter",
      '<button onClick={() => history.replaceState(null, "", anotherUrl(window.location.href))}>Leave</button>',
    ],
    ["a forwarded handler", "<Forwarded onLeave={leave} />"],
    [
      "non-submit button in a navigating form",
      '<form onSubmit={leave}><button type="button">Leave</button></form>',
      true,
    ],
  ]) {
    await t.test(label, () => {
      const result = credited(
        `
        test("navigation", async ({ page }) => {
          await page.goto("/");
          await page.getByRole("button", { name: "Leave", exact: true }).click();
          await page.getByRole("button", { name: "Save", exact: true }).click();
        });
      `,
        {
          "app/page.tsx": `
            import { leave } from "../lib/navigation";
            import { useRouter as useNavigation } from "next/navigation";
            const Forwarded = lazy(async () => ({ default: (await import("./Forwarded")).Forwarded }));
            function queryUrl(href) {
              const url = new URL(href);
              url.searchParams.set("view", "next");
              return url;
            }
            function anotherUrl(href) {
              href = "/platform";
              return href;
            }
            function syncQuery() {
              const url = queryUrl(window.location.href);
              const next = \`\${url.pathname}\${url.search}\${url.hash}\`;
              if (next === window.location.pathname) return;
              history.replaceState(null, "", next);
            }
            export default function Page() {
              const router = useNavigation();
              return <>
                <dialog {...props}><p>Details</p></dialog>
                <a href="/platform">Operations</a>
                ${control}
                <button>Save</button>
              </>;
            }
          `,
          "app/platform/page.tsx":
            "export default function Platform() { return <button>Save</button>; }",
          "app/Forwarded.tsx":
            "export function Forwarded({ onLeave }) { return <button onClick={onLeave}>Leave</button>; }",
          "lib/navigation.ts":
            'export function leave(event) { event.preventDefault(); location.href = "/platform"; }',
        },
      );
      assert.deepEqual(
        result.owner,
        staysOnRoute ? ["Leave", "Save"] : ["Leave"],
      );
    });
  }
});
