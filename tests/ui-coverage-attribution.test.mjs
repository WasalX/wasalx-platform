import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  assert.deepEqual(result.owner, ["Refresh status", "Save"]);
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
      "the only possible link still navigates",
      'page.locator("main").getByRole("link", { name: "Operations", exact: true })',
      [],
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
        <a role={kind} href="/platform">Open</a>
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
      "location through a stable receiver alias",
      '<button onClick={() => { const browser = window; const loc = browser.location; loc.assign("/platform"); }}>Leave</button>',
    ],
    [
      "history through a destructured receiver alias",
      '<button onClick={() => { const { history: hist } = window; hist.pushState(null, "", "/platform"); }}>Leave</button>',
    ],
    [
      "router through a renamed method binding",
      '<button onClick={() => { const { push: go } = useNavigation(); go("/platform"); }}>Leave</button>',
    ],
    [
      "an unresolved method of a known navigation API",
      '<button onClick={() => { const loc = window.location; loc[operation]("/platform"); }}>Leave</button>',
    ],
    [
      "native form action",
      '<form action="/platform"><button>Leave</button></form>',
    ],
    [
      "submitter form action overrides the form",
      '<form><button formAction="/platform">Leave</button></form>',
    ],
    [
      "delegated capture handler",
      "<div onClickCapture={leave}><button>Leave</button></div>",
    ],
    [
      "delegated bubble handler through a component",
      "<div onClick={leave}><Forwarded /></div>",
    ],
    [
      "history concatenation within the pathname",
      '<button onClick={() => history.replaceState(null, "", window.location.pathname + "?view=next")}>Leave</button>',
      true,
    ],
    [
      "history concatenation changes the pathname",
      '<button onClick={() => history.replaceState(null, "", window.location.pathname + "/platform?view=next")}>Leave</button>',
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
      assert.deepEqual(result.owner, staysOnRoute ? ["Leave", "Save"] : []);
    });
  }
});

function afterControl(action, markup, setup = "") {
  return credited(
    `
      ${setup}
      test("route after action", async ({ page }) => {
        await page.goto("/");
        ${action}
        await page.getByRole("button", { name: "Save", exact: true }).click();
      });
    `,
    {
      "app/page.tsx": `
        export default function Page() {
          return <>${markup}<button>Save</button></>;
        }
      `,
      "app/platform/page.tsx":
        "export default function Platform() { return <button>Save</button>; }",
    },
  ).owner;
}

test("a text fill does not submit, but Enter can", async (t) => {
  const form =
    '<form onSubmit={() => location.assign("/platform")}><label>Filter<input /></label></form>';
  for (const [operation, expected] of [
    ['fill("next")', ["Filter", "Save"]],
    ['press("Enter")', []],
  ]) {
    await t.test(operation, () => {
      assert.deepEqual(
        afterControl(
          `await page.getByRole("textbox", { name: "Filter" }).${operation};`,
          form,
        ),
        expected,
      );
    });
  }
});

test("an alternate data-named button can match when the static control is absent", () => {
  assert.deepEqual(
    afterControl(
      'await page.getByRole("button", { name: "Leave", exact: true }).click();',
      '{show ? <button>Leave</button> : <button onClick={() => location.assign("/platform")}>{label}</button>}',
    ),
    [],
  );
});

test("a disabled or hidden selector match cannot exclude a navigating alternate", () => {
  assert.deepEqual(
    afterControl(
      'await page.getByRole("button", { name: "Leave", exact: true }).click();',
      '<section hidden={hide}><button>Leave</button></section><button onClick={() => location.assign("/platform")}>{label}</button>',
    ),
    [],
  );
});

test("a single possible match only occupies the first and last positions", async (t) => {
  for (const [index, expected] of [
    [0, ["Leave", "Save"]],
    [-1, ["Leave", "Save"]],
    [1, ["Save"]],
    [-2, ["Save"]],
  ]) {
    await t.test(String(index), () => {
      assert.deepEqual(
        afterControl(
          expected.includes("Leave")
            ? `await page.getByRole("button", { name: "Leave", exact: true }).nth(${index}).click();`
            : `await expect(page.getByRole("button", { name: "Leave", exact: true }).nth(${index})).toHaveCount(0);`,
          "<button>Leave</button>",
        ),
        expected,
      );
    });
  }
});

test("browser focus can fire navigation and same-named helpers can navigate", async (t) => {
  for (const [action, expected] of [
    [
      'await page.evaluate(() => document.querySelector("button").focus());',
      [],
    ],
    ["await page.evaluate(() => window.location.pathname);", ["Save"]],
    ["await actions.replace();", ["Save"]],
    ["await actions.on();", ["Save"]],
    ["await actions.evaluate();", ["Save"]],
  ]) {
    await t.test(action, () => {
      assert.deepEqual(
        afterControl(
          action.replace(
            "await actions.",
            `
            const actions = {
              async replace() { await page.goto("/platform"); },
              async on() { await page.goto("/platform"); },
              async evaluate() { await page.goto("/platform"); },
            };
            await actions.`,
          ),
          '<button onFocus={() => location.assign("/platform")}>Focus</button>',
        ),
        expected,
      );
    });
  }
});

test("bounded locale labels cannot match the demo Trigger", () => {
  assert.deepEqual(
    credited(
      `
        test("demo", async ({ page }) => {
          await page.goto("/");
          const demo = page.locator("#product");
          await demo.getByRole("button", { name: "Trigger", exact: true }).click();
          await demo.locator('[name="demo-rule"]').selectOption("next");
        });
      `,
      {
        "app/page.tsx": `
          import { localeMetadata, supportedLocales } from "../lib/i18n/locales";
          export default function Page() {
            return <>
              <header>{supportedLocales.map((option) =>
                <button onClick={() => location.reload()}>{localeMetadata[option].label}</button>)}
              </header>
              <section id="product">
                <button>Trigger</button>
                <label>Match rule<select name="demo-rule"><option>Next</option></select></label>
              </section>
            </>;
          }
        `,
        "lib/i18n/locales.ts": `
          export const supportedLocales = ["en", "ar"] as const;
          export const localeMetadata = { en: { label: "English" }, ar: { label: "العربية" } } as const;
        `,
      },
    ).owner,
    ["Match rule", "Trigger"],
  );
});

test("a viewport capture follows the shared readiness helper without losing the route", () => {
  assert.deepEqual(
    credited(
      `
        import { captureViewport } from "./viewport-capture";
        test("capture", async ({ page }) => {
          await page.goto("/");
          await captureViewport(page, page.getByRole("button", { name: "Save", exact: true }));
          await page.getByRole("button", { name: "Save", exact: true }).click();
        });
      `,
      {
        "tests/e2e/viewport-capture.ts": readFileSync(
          new URL("e2e/viewport-capture.ts", import.meta.url),
          "utf8",
        ),
        "tests/helpers/browser-readiness.mjs": readFileSync(
          new URL("helpers/browser-readiness.mjs", import.meta.url),
          "utf8",
        ),
      },
    ).owner,
    ["Save"],
  );
});

test("a verified workspace view excludes controls mounted in another view", () => {
  assert.deepEqual(
    credited(
      `
        test("workspace", async ({ page }) => {
          await page.goto("/app?view=rules");
          await expect(page.locator("#main-content")).toHaveAttribute("data-workspace-view-ready", "rules");
          await page.getByRole("button", { name: "Run", exact: true }).click();
        });
      `,
      {
        "app/app/page.tsx": `
          function WorkspaceView({ children }) { return children; }
          export default function Page() {
            return <main id="main-content" data-workspace-view-ready={view}>
              {view === "rules" && <WorkspaceView view={view}><button>Run</button></WorkspaceView>}
              {view === "automation" && <WorkspaceView view={view}><button>{name}</button></WorkspaceView>}
            </main>;
          }
        `,
      },
    ).owner,
    ["Run"],
  );
});

test("forwarded dialog roles cannot compete with a tab", () => {
  assert.deepEqual(
    credited(
      `test("tab", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("tab", { name: "Settings", exact: true }).click();
      });`,
      {
        "app/page.tsx": `
          function Dialog({ ...props }) { return <dialog {...props} />; }
          export default function Page() {
            return <>{toggle ? <button role="tab">Settings</button> : null}
              <Dialog role="alertdialog" /><Dialog />
            </>;
          }
        `,
      },
    ).owner,
    ["Settings"],
  );
});

test("a history update drops inbox mode even before the view is confirmed", () => {
  assert.deepEqual(
    credited(
      `test("switch inbox mode", async ({ page }) => {
        await page.goto("/app?view=inbox");
        await page.getByRole("button", { name: "Switch", exact: true }).click();
        await expect(page.locator("#main-content")).toHaveAttribute("data-workspace-view-ready", "inbox");
        await page.getByRole("button", { name: "Group", exact: true }).click();
      });`,
      {
        "app/app/page.tsx": `
          import { InboxWorkspace } from "../InboxWorkspace";
          function WorkspaceView({ children }) { return children; }
          export default function Page() {
            return <main id="main-content">
              <button onClick={() => history.pushState(null, "", "?view=inbox&workspace=groups")}>Switch</button>
              {view === "inbox" && <WorkspaceView view={view}><InboxWorkspace /></WorkspaceView>}
            </main>;
          }
        `,
        "app/InboxWorkspace.tsx": `
          export function InboxWorkspace({ mode }) {
            return <div hidden={mode !== "groups"}><button>Group</button></div>;
          }
        `,
      },
    ).owner,
    ["Group", "Switch"],
  );
});

test("unrendered or invisible JSX cannot prove the strict target", async (t) => {
  const alternate =
    '<button onClick={() => location.assign("/platform")}>{label}</button>';
  for (const [name, candidate] of [
    ["unused in the active render", "{show ? candidate : " + alternate + "}"],
    [
      "inline display",
      '<section style={{ display: "none" }}><button>Leave</button></section>' +
        alternate,
    ],
    [
      "closed details",
      "<details><summary>Details</summary><button>Leave</button></details>" +
        alternate,
    ],
  ]) {
    await t.test(name, () => {
      const result = credited(
        `
        test("strict", async ({ page }) => {
          await page.goto("/");
          await page.getByRole("button", { name: "Leave", exact: true }).click();
          await page.getByRole("button", { name: "Save", exact: true }).click();
        });
      `,
        {
          "app/page.tsx": `export default function Page() {
          const label = new URLSearchParams(location.search).get("label") ?? "Leave";
          ${
            name === "unused in the active render"
              ? "const show = false; const candidate = <button>Leave</button>;"
              : ""
          }
          return <>${candidate}<button>Save</button></>;
        }`,
        },
      );
      assert.deepEqual(result.owner, []);
    });
  }
});

test("click effects use browser receivers and native and delegated events", async (t) => {
  const click =
    'await page.getByRole("button", { name: "Leave", exact: true }).click();';
  for (const [label, markup] of [
    [
      "assigned receiver",
      '<button onClick={() => { let loc; loc = window.location; loc.assign("/platform"); }}>Leave</button>',
    ],
    [
      "conditional receiver",
      '<button onClick={() => { const loc = choose ? window.location : document.location; loc.assign("/platform"); }}>Leave</button>',
    ],
    [
      "mixed receiver",
      '<button onClick={() => { const loc = choose ? window.location : other; loc.assign("/platform"); }}>Leave</button>',
    ],
    [
      "pointer entry",
      '<button onPointerOver={() => location.assign("/platform")}>Leave</button>',
    ],
    [
      "event from a spread",
      '<button {...{ onClick: () => location.assign("/platform") }}>Leave</button>',
    ],
    [
      "native anchor with a button role",
      '<a href="/platform" role="button">Leave</a>',
    ],
    [
      "submit type from a spread",
      '<form action="/platform"><button type="button" {...{ type: "submit" }}>Leave</button></form>',
    ],
  ]) {
    await t.test(label, () => {
      assert.deepEqual(afterControl(click, markup), []);
    });
  }
  assert.deepEqual(
    afterControl(
      click,
      "<button onPointerOver={() => {}} onClick={() => { const loc = { assign() {} }; loc.assign(); }}>Leave</button>",
    ),
    ["Leave", "Save"],
  );
  assert.deepEqual(afterControl(click, '<a role="button">Leave</a>'), [
    "Leave",
    "Save",
  ]);
});

test("implicit form submission uses the default submitter", () => {
  const form =
    '<form><label>Filter<input /></label><button formAction="/platform">Leave</button></form>';
  assert.deepEqual(
    afterControl('await page.getByRole("textbox").press("Enter");', form),
    [],
  );
  assert.deepEqual(
    afterControl('await page.getByRole("textbox").fill("new");', form),
    ["Filter", "Save"],
  );
});

test("layout operations preserve evidence only when their events stay on the route", async (t) => {
  for (const [event, action] of [
    ["scroll", "await page.evaluate(() => window.scrollTo(0, 100));"],
    [
      "scroll",
      'await page.getByRole("button", { name: "Save" }).scrollIntoViewIfNeeded();',
    ],
    [
      "animationcancel",
      "await page.evaluate(() => { for (const animation of document.getAnimations()) animation.cancel(); });",
    ],
  ]) {
    await t.test(action, () => {
      const effect = `document.addEventListener("${event}", () => location.assign("/platform"))`;
      const result = credited(
        `test("layout", async ({ page }) => {
        await page.goto("/");
        ${action}
        await page.getByRole("button", { name: "Save" }).click();
      });`,
        {
          "app/page.tsx": `export default function Page() {
        useEffect(() => { ${effect}; }, []);
        return <button>Save</button>;
      }`,
        },
      );
      assert.deepEqual(result.owner, []);
    });
  }
});

test("a potentially navigating listener survives a navigation until removed", async (t) => {
  for (const [label, remove, fires] of [
    ["still registered", "", true],
    ["different receiver", 'page.context().off("dialog", listener);', true],
    ["different event", 'page.off("load", listener);', true],
    ["removed", 'page.off("dialog", listener);', false],
  ]) {
    await t.test(label, () => {
      const result = credited(
        `test("listener", async ({ page }) => {
        const listener = async (dialog) => {
          await dialog.dismiss();
          await page.goto("/platform");
        };
        page.once("dialog", listener);
        await page.goto("/");
        ${remove}
        await page.getByRole("button", { name: "Leave" }).click();
        ${fires ? 'await expect(page.getByRole("heading", { name: "Arrived" })).toBeVisible();' : ""}
        await page.getByRole("button", { name: "Save" }).click();
      });`,
        {
          "app/page.tsx": `export default function Page() {
          return <><button ${fires ? 'onClick={() => alert("Continue")}' : ""}>Leave</button>
            <button>Save</button></>;
        }`,
          "app/platform/page.tsx":
            "export default function Platform() { return <><h1>Arrived</h1><button>Save</button></>; }",
        },
      );
      assert.deepEqual(result.owner, fires ? [] : ["Leave", "Save"]);
    });
  }
});

test("declaring a method does not execute its body", async (t) => {
  for (const [call, expected] of [
    ["", ["Home only"]],
    ["await actions.replace();", ["Platform only"]],
  ]) {
    await t.test(call || "unused", () => {
      const result = credited(
        `test("method", async ({ page }) => {
        await page.goto("/");
        const actions = { async replace() {
          await page.goto("/platform");
        } };
        ${call}
        await page.getByRole("button").click();
      });`,
        {
          "app/page.tsx":
            "export default function Page() { return <button>Home only</button>; }",
          "app/platform/page.tsx":
            "export default function Page() { return <button>Platform only</button>; }",
        },
      );
      assert.deepEqual(result.owner, expected);
    });
  }
});

test("stringifying a copy of the current URL preserves the path only for query and hash changes", async (t) => {
  for (const [change, stays] of [
    ['url.searchParams.set("view", "next")', true],
    ['url.hash = "next"', true],
    ['url.pathname = "/platform"', false],
  ]) {
    await t.test(change, () => {
      const markup = `<button onClick={() => {
        const url = new URL(window.location.href);
        ${change};
        history.replaceState(null, "", url.toString());
      }}>Leave</button>`;
      assert.equal(
        afterControl(
          'await page.getByRole("button", { name: "Leave" }).click();',
          markup,
        ).includes("Save"),
        stays,
      );
    });
  }
});

test("inbox mode follows the valid group target or the explicit workspace", async (t) => {
  for (const [query, expected] of [
    ["group=", "Tickets only"],
    ["group=malformed", "Tickets only"],
    ["group=12000000-0000-4000-8000-000000000001", "Groups only"],
    ["workspace=groups&group=", "Groups only"],
  ]) {
    await t.test(query, () => {
      const result = credited(
        `test("mode", async ({ page }) => {
        await page.goto("/app?view=inbox&${query}");
        await expect(page.locator("#main-content")).toHaveAttribute("data-workspace-view-ready", "inbox");
        await page.getByRole("button", { name: "${expected}", exact: true }).click();
      });`,
        {
          "app/app/page.tsx":
            'export { InboxWorkspace as default } from "../InboxWorkspace";',
          "app/InboxWorkspace.tsx": `export function InboxWorkspace({ mode }) {
          return <main id="main-content">
            <div hidden={mode !== "tickets"}><button>Tickets only</button></div>
            <div hidden={mode !== "groups"}><button>Groups only</button></div>
          </main>;
        }`,
        },
      );
      assert.deepEqual(result.owner, [expected]);
    });
  }
});

test("an ordered repeat can prove a position within a single declaration", () => {
  assert.deepEqual(
    afterControl(
      'await page.getByRole("button", { name: "Leave" }).nth(1).click();',
      '{["one", "two"].map((id) => <button key={id}>Leave</button>)}',
    ),
    ["Leave", "Save"],
  );
  assert.deepEqual(
    afterControl(
      'await page.getByRole("button", { name: "Leave" }).nth(1).count();',
      "<button>Leave</button>",
    ),
    ["Save"],
  );
});

test("trial options never earn control credit", async (t) => {
  for (const [expression, prelude, expected] of [
    ['{ "trial": true }', "", false],
    ["{ trial }", "const trial = true;", false],
    ["options", "const options = { trial: true };", false],
    ["{ ...options }", "const options = { trial: true };", false],
    ["options", "const options = unknown();", false],
    ["{ ...options, trial: false }", "const options = { trial: true };", true],
  ]) {
    await t.test(expression + prelude, () => {
      assert.equal(
        afterControl(
          `${prelude} await page.getByRole("button", { name: "Leave" }).click(${expression});`,
          "<button>Leave</button>",
        ).includes("Leave"),
        expected,
      );
    });
  }
});
