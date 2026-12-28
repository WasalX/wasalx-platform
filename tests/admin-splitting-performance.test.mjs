import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFile(path.join(root, file), "utf8");

const parse = (file, source) =>
  ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
const unwrap = (node) => {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  )
    current = current.expression;
  return current;
};
const isLazyCall = (node) =>
  ts.isCallExpression(node) &&
  /^(?:React\.)?lazy$/u.test(node.expression.getText());

/** What one module exports, which of its names are lazy objects, and what its lazy() calls load. */
function describeModule(file, source) {
  const tree = parse(file, source);
  const info = {
    lazyNames: new Set(),
    imports: new Map(),
    exports: new Map(),
    stars: [],
    staticImports: new Set(),
    loads: [],
  };
  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement)) {
      const from = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const bindings = clause.namedBindings;
      const named =
        bindings && ts.isNamedImports(bindings)
          ? bindings.elements.filter((element) => !element.isTypeOnly)
          : [];
      if (
        clause.name ||
        named.length ||
        (bindings && !named.length && ts.isNamespaceImport(bindings))
      )
        info.staticImports.add(from);
      if (clause.name)
        info.imports.set(clause.name.text, { from, name: "default" });
      for (const element of named)
        info.imports.set(element.name.text, {
          from,
          name: (element.propertyName ?? element.name).text,
        });
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const from = statement.moduleSpecifier?.text;
      if (!statement.exportClause) info.stars.push(from);
      else if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) {
          const name = (element.propertyName ?? element.name).text;
          info.exports.set(
            element.name.text,
            from ? { from, name } : { local: name },
          );
        }
    } else if (ts.isExportAssignment(statement)) {
      const value = unwrap(statement.expression);
      if (isLazyCall(value)) info.lazyNames.add("*default*");
      info.exports.set("default", {
        local: ts.isIdentifier(value) ? value.text : "*default*",
      });
    } else {
      const exported = ts.canHaveModifiers(statement)
        ? (ts.getModifiers(statement) ?? []).some(
            ({ kind }) => kind === ts.SyntaxKind.ExportKeyword,
          )
        : false;
      if (ts.isVariableStatement(statement))
        for (const { name, initializer } of statement.declarationList
          .declarations) {
          if (!ts.isIdentifier(name)) continue;
          if (exported) info.exports.set(name.text, { local: name.text });
          if (!initializer) continue;
          const value = unwrap(initializer);
          if (isLazyCall(value)) info.lazyNames.add(name.text);
          // `const B = A` keeps being whatever A is.
          else if (ts.isIdentifier(value))
            info.imports.set(name.text, { local: value.text });
        }
      else if (exported && statement.name)
        info.exports.set(statement.name.text, { local: statement.name.text });
    }
  }
  const visit = (node) => {
    if (isLazyCall(node)) {
      const found = [];
      const inside = (child) => {
        if (
          ts.isCallExpression(child) &&
          child.expression.kind === ts.SyntaxKind.ImportKeyword &&
          ts.isStringLiteralLike(child.arguments[0])
        )
          found.push(child.arguments[0].text);
        ts.forEachChild(child, inside);
      };
      inside(node);
      const text = node.getText();
      for (const from of found) {
        const names = new Set(
          [
            // (await import("./x")).Name and module.Name
            ...text.matchAll(/default:\s*(?:\([^;{}]*?\)|\w+)\s*\.\s*(\w+)/gu),
            // const { Name: loaded } = await import("./x")
            ...text.matchAll(
              /\{\s*(\w+)\s*(?::\s*\w+)?\s*,?\s*\}\s*=\s*await/gu,
            ),
          ].map((match) => match[1]),
        );
        info.loads.push({
          from,
          names: names.size ? names : new Set(["default"]),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return info;
}

const resolveModule = (files, from, specifier) => {
  if (!specifier?.startsWith(".")) return null;
  const base = path.posix.join(path.posix.dirname(from), specifier);
  return (
    [
      base,
      `${base}.tsx`,
      `${base}.ts`,
      `${base}/index.tsx`,
      `${base}/index.ts`,
    ].find((candidate) => files.has(candidate)) ?? null
  );
};

/** Every lazy() whose target is itself a lazy object, followed through imports, aliases and re-exports. */
function doubleLazy(sources) {
  const files = new Map(
    Object.entries(sources).map(([file, source]) => [
      file,
      describeModule(file, source),
    ]),
  );
  const localIsLazy = (file, name, seen) => {
    const info = files.get(file);
    if (info.lazyNames.has(name)) return true;
    const imported = info.imports.get(name);
    if (!imported) return false;
    if (imported.local)
      return imported.local !== name && localIsLazy(file, imported.local, seen);
    return exportIsLazy(
      resolveModule(files, file, imported.from),
      imported.name,
      seen,
    );
  };
  const exportIsLazy = (file, name, seen = new Set()) => {
    if (!file || seen.has(`${file}#${name}`)) return false;
    seen.add(`${file}#${name}`);
    const info = files.get(file);
    const target = info.exports.get(name);
    if (target?.local) return localIsLazy(file, target.local, seen);
    if (target)
      return exportIsLazy(
        resolveModule(files, file, target.from),
        target.name,
        seen,
      );
    return info.stars.some((from) =>
      exportIsLazy(resolveModule(files, file, from), name, seen),
    );
  };
  const problems = [];
  for (const [file, info] of files)
    for (const { from, names } of info.loads)
      for (const name of names) {
        const target = resolveModule(files, file, from);
        if (exportIsLazy(target, name))
          problems.push(
            `${file} wraps ${target}#${name}, which is already lazy`,
          );
      }
  return { files, problems };
}

const appSources = Object.fromEntries(
  (await readdir(path.join(root, "app"), { recursive: true }))
    .map((name) => `app/${name.split(path.sep).join("/")}`)
    .filter(
      (name) => /\.tsx?$/u.test(name) && !/\.(?:stories|d)\.tsx?$/u.test(name),
    )
    .map((name) => [name, readFileSync(path.join(root, name), "utf8")]),
);
const app = doubleLazy(appSources);

test("no lazy() loads an export that is already lazy (#1725)", () => {
  // React 19 rejects a lazy element type that resolves to another lazy object, so the whole screen crashes.
  assert.deepEqual(app.problems, []);
  // The guard reads the real loads: every one names a module it can follow and an export that exists.
  const loads = [...app.files].flatMap(([file, { loads }]) =>
    loads.map((load) => ({ file, ...load })),
  );
  assert.ok(loads.length > 60, `only ${loads.length} lazy loads were read`);
  for (const { file, from, names } of loads) {
    const target = resolveModule(app.files, file, from);
    assert.ok(target, `${file} lazily loads ${from}, which was not found`);
    for (const name of names)
      assert.ok(
        app.files.get(target).exports.has(name),
        `${file} lazily loads ${name}, which ${target} does not export`,
      );
  }
});

test("the double-lazy guard catches each way #1725 could come back", () => {
  const leaf = "export function Leaf() { return null; }";
  const inner =
    'lazy(async () => ({ default: (await import("./leaf")).Leaf }))';
  const outer = (name) =>
    `const Outer = lazy(async () => ({ default: (await import("./middle")).${name} }));`;
  const run = (middle, top) =>
    doubleLazy({
      "app/leaf.tsx": leaf,
      "app/middle.tsx": middle,
      "app/top.tsx": top,
      "app/barrel.tsx": 'export * from "./middle";',
    }).problems.length;
  assert.equal(
    run(`export const Leaf = ${inner};`, outer("Leaf")),
    1,
    "an exported lazy constant",
  );
  assert.equal(
    run(`const Leaf = ${inner};\nexport { Leaf };`, outer("Leaf")),
    1,
    "a separate export",
  );
  assert.equal(
    run(`const Inner = ${inner};\nexport { Inner as Leaf };`, outer("Leaf")),
    1,
    "a renamed export",
  );
  assert.equal(
    run(`const Inner = ${inner};\nexport const Leaf = Inner;`, outer("Leaf")),
    1,
    "an alias",
  );
  assert.equal(
    run(
      `export const Leaf = ${inner};`,
      outer("Leaf").replace("./middle", "./barrel"),
    ),
    1,
    "a barrel",
  );
  assert.equal(
    run(
      `const Leaf = ${inner};\nexport default Leaf;`,
      'const Outer = lazy(() => import("./middle"));',
    ),
    1,
    "a default export",
  );
  assert.equal(
    run(
      `export const Leaf = React.${inner};`,
      'const Outer = React.lazy(() => import("./middle").then((module) => ({ default: module.Leaf })));',
    ),
    1,
    "React.lazy with then",
  );
  assert.equal(
    run(
      `export const Leaf = ${inner};`,
      'const Outer = lazy(async () => { const { Leaf: loaded } = await import("./middle"); return { default: loaded }; });',
    ),
    1,
    "a destructured load",
  );
  assert.equal(
    run(
      `const Inner = ${inner};\nexport function Leaf(props) { return <Suspense fallback={null}><Inner {...props} /></Suspense>; }`,
      outer("Leaf"),
    ),
    0,
    "a real component around it is fine",
  );
  assert.equal(
    run('export { Leaf } from "./leaf";', outer("Leaf")),
    0,
    "a plain re-export is fine",
  );
});

/** Heavy parts each screen loads on demand and must never import statically again. */
const boundaries = {
  "app/BotAutomation.tsx": [
    "./bots/editor/FlowEditor",
    "./bots/editor/FlowSimulator",
    "./bots/BotChats",
    "./bots/BotDialogs",
    "./bots/BotNumbers",
    "./bots/BotSteps",
    "./bots/BotVersions",
    "./bots/ToolCatalog",
    "./TicketEventWorkflows",
    "./NativeRoutingSync",
  ],
  "app/bots/editor/FlowEditor.tsx": [
    "../../WorkflowCanvas",
    "./FlowSettings",
    "./FlowSimulator",
    "./StepForm",
  ],
  "app/bots/ToolCatalog.tsx": ["./ToolForm"],
  "app/bots/BotChats.tsx": ["../MetaRouting"],
  "app/Connections.tsx": ["./customers/ConnectedDataServices"],
  "app/ConnectionDetail.tsx": [
    "./ConnectNumber",
    "./MetaSignup",
    "./MetaRouting",
    "./MetaBillingDiagnostics",
    "./MetaCustomerPaymentPolicy",
    "./MetaCostUsage",
    "./MessageTemplates",
  ],
  "app/ClientRouting.tsx": [
    "./customers/CustomerEditor",
    "./NativeRoutingSync",
  ],
  "app/Rules.tsx": ["./RuleEditor", "./RuleVersions", "./RuleOrder"],
  "app/platform/PlatformConsole.tsx": [
    "./PlatformAudit",
    "./MetaDeletionReview",
    "./MetaTransitionOperator",
    "./OwnerInvitation",
    "./PlatformSettings",
    "./ReleaseManagement",
    "./MetaCostManagement",
    "./OperatorRoles",
    "./SendingStop",
    "./PlatformBilling",
    "./WorkspaceClosing",
  ],
  "app/platform/PlatformBilling.tsx": ["./PlatformZatca"],
};

test("the heavy admin parts stay behind lazy boundaries", () => {
  for (const [file, parts] of Object.entries(boundaries)) {
    const info = app.files.get(file);
    const loads = new Set(info.loads.map(({ from }) => from));
    for (const part of parts) {
      assert.ok(loads.has(part), `${file} loads ${part} on demand`);
      assert.ok(
        !info.staticImports.has(part),
        `${file} must not import ${part} statically`,
      );
    }
  }
  // Only the canvas may bring in the graph library, and nothing imports the canvas statically.
  const using = (specifier) =>
    [...app.files]
      .filter(([, { staticImports }]) =>
        [...staticImports].some((from) => specifier.test(from)),
      )
      .map(([file]) => file);
  for (const file of using(/^@xyflow\/react/u))
    assert.match(file, /^app\/WorkflowCanvas\.tsx$/u);
  assert.deepEqual(using(/\/WorkflowCanvas(?:\.tsx)?$/u), []);
  // Initial-view sections in ClientRouting render immediately with the routing detail
  // and must stay static so they do not waterfall or flash Suspense fallbacks on load.
  const routing = app.files.get("app/ClientRouting.tsx");
  const routingLazy = new Set(routing.loads.map(({ from }) => from));
  for (const eager of ["./customers/SourceList", "./customers/CustomerTest"]) {
    assert.ok(
      routing.staticImports.has(eager),
      `app/ClientRouting.tsx imports initial-view ${eager} statically`,
    );
    assert.ok(
      !routingLazy.has(eager),
      `app/ClientRouting.tsx must not defer initial-view ${eager} behind lazy()`,
    );
  }
});

test("screens loaded through another module are real components", async () => {
  // WasalXApp wraps both of these in lazy() itself.
  assert.match(
    await read("app/BotAutomation.tsx"),
    /^export function PluginCatalog\(/mu,
  );
  assert.match(
    await read("app/ConnectionDetail.tsx"),
    /^export function ConnectionModal\(/mu,
  );
  assert.match(
    await read("app/ClientRouting.tsx"),
    /^export \{ ConnectedDataServices \} from "\.\/customers\/ConnectedDataServices";$/mu,
  );
});

test("a number's tabs load on first view without losing what the overview shows", async () => {
  const source = await read("app/ConnectionDetail.tsx");
  // State changes in an effect or a handler, never while rendering.
  assert.match(
    source,
    /useEffect\(\(\) => \{\s*queueMicrotask\(\(\) => startTransition\(\(\) => setVisitedTabs\(/u,
  );
  assert.equal(source.match(/setVisitedTabs\(/gu).length, 1);
  assert.match(source, /official && tabVisited\("templates"\)/u);
  assert.match(
    source,
    /official && canReadCosts && !sessionExpired && tabVisited\("costs"\)/u,
  );
  // "Ready to use" on the overview reads the payment state that this check reports.
  assert.match(source, /observed=\{setPayment\}/u);
  assert.doesNotMatch(
    source,
    /accountVisited(?: && [^?]+)? \? <MetaBillingDiagnostics/u,
  );
  // The costs disclosure under the numbers list keeps its native summary.
  assert.match(
    await read("app/MetaCostDisclosure.tsx"),
    /<summary>\{t\("cost\.title"\)\}<\/summary>/u,
  );
});

test("the platform console keeps the key of an unanswered close request", async () => {
  const source = await read("app/platform/PlatformConsole.tsx");
  // In a lazy child the key would be lost on leaving the workspace, and a repeat could close it twice.
  assert.ok(
    app.files
      .get("app/platform/PlatformConsole.tsx")
      .staticImports.has("./use-workspace-closing"),
  );
  assert.match(
    source,
    /const closing = useWorkspaceClosing\(operator, workspace\?\.tenant_id, refresh\);/u,
  );
  // Hidden places are not mounted before they are opened.
  assert.match(source, /openedPlaces\.has\("releases"\) \? </u);
  assert.match(source, /openedPlaces\.has\("reviews"\) \? <Suspense /u);
  assert.doesNotMatch(source, />[^<{]*Zammad/u);
});

test("an editor takes focus once its code has loaded", async () => {
  // A parent's own effect runs before a lazy child exists, so the focus waits inside the child's boundary.
  for (const [file, child] of [
    ["app/BotAutomation.tsx", "FlowEditor"],
    ["app/ClientRouting.tsx", "RoutingDraftEditor"],
  ])
    assert.match(
      await read(file),
      new RegExp(
        `<Suspense [^\\n]*>\\s*<${child}\\b(?:(?!</Suspense>)[\\s\\S])*<WhenShown (?:key=\\{[^}]+\\} )?run=\\{focusEditorTitle\\} />\\s*</Suspense>`,
        "u",
      ),
      `${file} focuses ${child} from inside its boundary`,
    );
});

test("a chosen step takes focus once its form has loaded", async () => {
  const source = await read("app/bots/editor/FlowEditor.tsx");
  assert.match(
    source,
    /<BotNodeEditor[\s\S]*?\/>\s*<WhenShown run=\{focusStep\} \/>\s*<\/Suspense>/u,
  );
});

test("long admin lists use memoized rows and the shared window", async () => {
  for (const [file, rows, windowed] of [
    ["app/Connections.tsx", ["NumberCard"], false],
    ["app/Rules.tsx", ["RuleRow"], false],
    ["app/bots/BotChats.tsx", ["BotChatRow"], true],
    ["app/bots/BotList.tsx", ["BotListRow"], true],
    ["app/settings/Privacy.tsx", ["PrivacyRequestRow", "PrivacyHoldRow"], true],
    ["app/platform/PlatformConsole.tsx", ["TenantRow"], true],
    ["app/platform/PlatformSettings.tsx", ["FeatureWorkspaceRow"], false],
    ["app/platform/ReleaseManagement.tsx", ["WorkspaceVersionRow"], false],
  ]) {
    const source = await read(file);
    for (const row of rows)
      assert.match(
        source,
        new RegExp(`const ${row} = memo\\(function ${row}\\(`, "u"),
        `${file} memoizes ${row}`,
      );
    if (windowed) {
      assert.match(
        source,
        /useIncrementalWindow\(/u,
        `${file} renders its list in steps`,
      );
      assert.doesNotMatch(
        source,
        /new IntersectionObserver/u,
        `${file} uses the shared window`,
      );
    }
  }
  assert.match(await read("app/Connections.tsx"), /useDeferredValue\(query\)/u);
  // Lists up to the shared threshold stay whole, so browser find and row counts keep working (#1765).
  assert.match(
    await read("app/table-window.ts"),
    /function useIncrementalWindow\(\s*count: number,\s*step = DEFAULT_TABLE_WINDOW_THRESHOLD,/u,
  );
});

test("split screens import nothing from next, so Storybook can build them alone", () => {
  for (const file of Object.keys(boundaries))
    for (const from of app.files.get(file).staticImports)
      assert.doesNotMatch(from, /^next(?:\/|$)/u, file);
  assert.ok(existsSync(path.join(root, ".storybook")));
});
