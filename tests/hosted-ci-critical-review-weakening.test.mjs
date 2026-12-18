import assert from "node:assert/strict";
import test from "node:test";
import {
  createCriticalReviewHarness,
  reusedReviewStep,
} from "./hosted-ci-support.mjs";

test("critical review checks assertions and preserved coverage", async (t) => {
  const {
    run,
    missing,
    testHunk,
    testPatch,
    configChange,
    sourceChange,
    blob,
    otherBlob,
    priorGo,
    file,
  } = await createCriticalReviewHarness(t, reusedReviewStep(t));

  const moveToFixture = (before, after) => {
    const change = sourceChange([], [after], {
      filename: "tests/e2e/example.fixture.ts",
      tail: ['test("existing case", run);'],
    });
    return {
      ...change,
      files: [testPatch([before], []), ...change.files],
      comments: [],
      expected: missing,
    };
  };

  const cases = [
    [
      "adding an assertion does not require review",
      {
        files: [testPatch([], ["assert.equal(result, 1);"])],
        failure: "comments",
      },
    ],
    [
      "an add-only test file after a file removing an assertion is not bound to review",
      {
        files: [
          testPatch(
            ["assert.equal(result, 1);"],
            [],
            "tests/a-removes.test.mjs",
          ),
          testPatch([], ["assert.ok(extra);"], "tests/b-adds.test.mjs"),
        ],
        comments: [[priorGo]],
        current: [
          { ...file(blob), path: "tests/a-removes.test.mjs" },
          { ...file(otherBlob), path: "tests/b-adds.test.mjs" },
        ],
        earlier: [
          { ...file(blob), path: "tests/a-removes.test.mjs" },
          { ...file(blob), path: "tests/b-adds.test.mjs" },
        ],
      },
    ],
    [
      "an add-only test file after a file removing a test declaration is not bound to review",
      {
        files: [
          testPatch(
            ["test('old case', helper);"],
            [],
            "tests/a-removes-decl.test.mjs",
          ),
          testPatch(
            [],
            ["test('new case', () => { expect(ok).toBeTruthy(); });"],
            "tests/b-adds-decl.test.mjs",
          ),
        ],
        comments: [[priorGo]],
        current: [
          { ...file(blob), path: "tests/a-removes-decl.test.mjs" },
          { ...file(otherBlob), path: "tests/b-adds-decl.test.mjs" },
        ],
        earlier: [
          { ...file(blob), path: "tests/a-removes-decl.test.mjs" },
          { ...file(blob), path: "tests/b-adds-decl.test.mjs" },
        ],
      },
    ],
    [
      "removing an assertion requires review even when moved to a fixture",
      moveToFixture(
        "  await expect(locator).toBeVisible();",
        "await expect(locator).toBeVisible();",
      ),
    ],
    [
      "a new project-specific skip needs review",
      {
        files: [
          testPatch(
            [],
            [
              'test("new test", async () => {',
              '  test.skip(testInfo.project.name !== "desktop");',
              "});",
            ],
            "tests/e2e/example.spec.ts",
          ),
        ],
        comments: [],
        expected: missing,
      },
    ],
    [
      "a new partition requires review beside an unchanged skip",
      {
        files: [
          testHunk(
            [
              '+test("new test", async () => {',
              '+  test.skip(testInfo.project.name !== "desktop");',
              "+});",
              ' test("existing test", async () => {',
              '   test.skip(testInfo.project.name !== "desktop");',
              " });",
            ],
            "tests/e2e/example.spec.ts",
          ),
        ],
        comments: [],
        expected: missing,
      },
    ],
    [
      "moving a test declaration requires review",
      moveToFixture("test('moved case', run);", 'test("moved case", run);'),
    ],
    [
      "retry reductions do not require a verdict",
      {
        ...configChange(["  retries: 2,"], ["  retries: 1,"], {
          lead: ["export default defineConfig({"],
          tail: ["});"],
        }),
        failure: "comments",
      },
    ],
    [
      "an inline retry reduction beside unchanged settings does not require a verdict",
      {
        ...configChange(
          ["  retries: 2, workers: 1,"],
          ["  retries: 0, workers: 1,"],
          {
            lead: ['const grep = "smoke"; // "', "/* retries: 9 */"],
            tail: ["});"],
          },
        ),
        failure: "comments",
      },
    ],
    [
      "removing code after an existing skip requires review",
      {
        files: [
          testPatch(
            ["test.skip(!ready, 'Fixture required');test.setTimeout(90_000);"],
            ["test.skip(!ready, 'Fixture required');"],
          ),
        ],
        comments: [],
        expected: missing,
      },
    ],
    ...[
      ["removed assertion", testPatch(["assert.equal(result, 1);"], [])],
      [
        "assertion weakened to toBeTruthy in place",
        testPatch(
          ["expect(res.status).toBe(403);"],
          ["expect(res.status).toBeTruthy();"],
        ),
      ],
      [
        "assertion replaced with tautology in place",
        testPatch(
          ["expect(items).toHaveLength(0);"],
          ["expect(true).toBe(true);"],
        ),
      ],
      [
        "removed soft assertion",
        testPatch(["await expect.soft(locator).toBeVisible();"], []),
      ],
      [
        "removed repeated assertion",
        testPatch(
          ["assert.ok(result);", "assert.ok(result);"],
          ["assert.ok(result);"],
        ),
      ],
      [
        "removed test declared without inline assertions",
        testPatch(["test('old case', helper);"], []),
      ],
      [
        "removed case alongside a genuinely new test",
        testPatch(["test('old case', helper);"], ["test('new case', helper);"]),
      ],
    ].flatMap(([name, diff]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        { files: [diff], queue, comments: [], expected: missing },
      ]),
    ),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});

test("fixture aliases cannot hide weakening or replace deleted cases", async (t) => {
  const { run, missing, sourceChange } = await createCriticalReviewHarness(
    t,
    reusedReviewStep(t),
  );
  const fixture = (name, ...lead) => ({
    filename: "tests/e2e/example.fixture.ts",
    lead: [`const ${name} = test.extend({});`, 'test("base", run);', ...lead],
  });
  const review = (before, after, context) =>
    run({
      ...sourceChange(before, after, context),
      comments: [],
      expected: missing,
    });
  for (const name of [
    "skip",
    "fixme",
    "fail",
    "only",
    "describe",
    "step",
    "use",
    "setTimeout",
    "slow",
    "beforeEach",
    "afterEach",
    "beforeAll",
    "afterAll",
    "info",
    "extend",
    "expect",
    "todo",
    "assert",
    "refute",
    "unsafe.name",
  ]) {
    await t.test("rejects binding " + name, () =>
      review(
        [],
        [`test.${name}(run);`],
        fixture(name, `${name}("existing", run);`),
      ),
    );
  }
  await t.test("rejects describe collision on nested skip", () =>
    review([], ['test.describe.skip("suite", run);'], fixture("describe")),
  );
  const context = fixture("customTest", 'customTest("existing", run);');
  for (const prefix of [
    "helper.",
    "helper?.",
    "helper . ",
    "helper ?. ",
    "helper./* member */ ",
    "other$",
  ]) {
    await t.test("preserves " + prefix + "customTest", () =>
      review(
        ['customTest("removed", run);'],
        [prefix + 'customTest("removed", run);'],
        context,
      ),
    );
  }
  await t.test("preserves member calls split across lines", () =>
    review(
      ['customTest("removed", run);'],
      ["helper.", '  customTest("removed", run);'],
      context,
    ),
  );
  await t.test("preserves assertion arguments", () =>
    review(
      ["expect(helper.customTest()).toBe(true);"],
      ["expect(helper.test()).toBe(true);"],
      context,
    ),
  );
  await t.test("preserves object keys", () =>
    review(
      ["expect({customTest: true}).toBeTruthy();"],
      ["expect({test: true}).toBeTruthy();"],
      context,
    ),
  );
  await t.test("preserves method names in assertions", () =>
    review(
      ["expect({ customTest() {} }).toBeTruthy();"],
      ["expect({ test() {} }).toBeTruthy();"],
      context,
    ),
  );
  await t.test("preserves alias text in assertion strings", () =>
    review(
      ['expect("customTest()").toBe(value);'],
      ['expect("test()").toBe(value);'],
      context,
    ),
  );
  const workspace = fixture("workspaceTest", 'workspaceTest("existing", run);');
  await t.test("allows another case with an assertion", () =>
    run({
      ...sourceChange(
        [],
        ['workspaceTest("new", () => expect(value).toBe(true));'],
        workspace,
      ),
      failure: "comments",
    }),
  );
  for (const call of [
    "workspaceTest.skip()",
    "workspaceTest.describe.skip('suite', run)",
    "return workspaceTest.only('focus', run)",
    "workspaceTest['skip']()",
  ]) {
    await t.test(call, () => review([], [call + ";"], workspace));
  }
  await t.test("recognizes an alias used only for a modifier", () =>
    review([], ["workspaceTest.skip();"], fixture("workspaceTest")),
  );
});

test("browser review checks changed code independently of alias parsing", async (t) => {
  const { run, sourceChange, origin, base, reviewedTree, queuedCommit } =
    await createCriticalReviewHarness(t, reusedReviewStep(t));
  const files = [];
  const override = {
    [origin + "/git/commits/" + base]: queuedCommit(base, reviewedTree),
  };
  const required = [];
  const alias = "const authTest = test.extend({});";
  const existing = 'authTest("existing", run);';
  function change(
    name,
    lines,
    {
      spec = false,
      review = true,
      before = [],
      lead = [alias, existing],
      tail = [],
      status = "modified",
      previous_filename,
      path,
    } = {},
  ) {
    const filename =
      path ?? `tests/e2e/${name}.${spec ? "spec" : "fixture"}.ts`;
    const result = sourceChange(before, lines.split("\n"), {
      filename,
      lead,
      tail,
    });
    files.push({ ...result.files[0], status, previous_filename });
    Object.assign(override, result.override);
    if (review) required.push(filename);
    if (previous_filename) required.push(previous_filename);
  }

  for (const method of ["skip", "fixme", "fail", "only"]) {
    change("alias-" + method, `authTest.${method}();`);
    change("variable-" + method, `const other = test; other.${method}();`);
    change("division-" + method, `const n = i++ / 2;\nauthTest.${method}();`);
  }
  for (const [name, code] of Object.entries({
    division: "const n = (await count())\n/ 2;\nauthTest.skip();",
    template: "const label = ` ${authTest.skip()}`;",
    number: "const n = 1.\nauthTest.skip();",
    letAlias: "let alt = test.extend({}); alt.skip();",
    chained: "const sub = authTest.extend({}); sub.skip();",
    multiple: "const a = 1, alt = test.extend({}); alt.skip();",
    destructure: "const { skip } = test; skip();",
    destructureAlias: "const { skip } = authTest; skip();",
    rename: "const { skip: s } = test.extend({}); s();",
    assignment: "const other = authTest;",
    argument: "wrap(authTest);",
    bracket: "test['skip']();",
    aliasBracket: "authTest['skip']();",
    computed: "test['sk' + 'ip']();",
    interpolation: "test[`${'skip'}`]();",
    key: "const key = getKey(); test[key]();",
    aliasKey: "authTest[key]();",
    optional: "authTest?.skip();",
    serial: "test.describe.serial.skip('s', run);",
    parallel: "test.describe.parallel.fixme('s', run);",
    focus: "authTest.describe.serial.only('s', run);",
    step: "test.step.skip('s', run);",
    comment: "test/* comment */.skip();",
    commentText: 'const left = "/*"; authTest.skip(); const right = "*/";',
    afterComment: "authTest./* comment */skip();",
    hiddenArgument: "off(/* delegate */ authTest);",
    dollar: "const $auth = test.extend({}); $auth.skip();",
    exported: "export const off = (x) => x.skip();",
    exportOnly: "export { authTest };",
  }))
    change(name, code);
  for (const [name, code] of Object.entries({
    local: "const alt = test.extend({}); alt.skip();",
    imported: "import { test as myTest } from '@playwright/test';",
    splitImport: "import {\n  test as myTest,\n} from '@playwright/test';",
    fixtureImport: "import { off } from './sneaky.fixture';",
    passTest: "off(test);",
    plainAlias: "let other = test;",
  }))
    change(name, code, { spec: true, lead: ['test("existing", run);'] });
  change("renamed", "// moved", {
    status: "renamed",
    previous_filename: "tests/e2e/original.fixture.ts",
  });
  change("helper", "export const off = (x) => x.skip();\ntest('smoke', run);", {
    status: "added",
    lead: [],
  });
  change("setup", "  role: 'guest',", {
    lead: ["const authTest = test.extend({"],
    before: ["  role: 'admin',"],
    tail: ["});", existing],
  });
  change("outsideAssertion", "expect(page).toBeTruthy();");
  change("assertion", "expect(page).toBeTruthy();", {
    lead: [alias, 'authTest("inside", async ({ page }) => {'],
    tail: ["});"],
    review: false,
  });
  change("aliasInComment", "runner('case', () => {});", {
    lead: [
      "// const runner = test.extend({});",
      'test("ok", run);',
      'runner("existing", run);',
    ],
  });
  change("another", 'authTest("second", () => {});', { review: false });
  change("commentOnly", "// authTest.skip() is forbidden", { review: false });
  change("plain", 'test("second", () => {});', {
    review: false,
    spec: true,
    lead: [],
  });

  function script(path, code, review = true) {
    change(path, code, { path, lead: [], review });
  }
  script("lib/pw-ext.ts", "import { test } from '@playwright/test';");
  script("lib/pw-barrel.ts", "export * from './pw-ext';");
  script("lib/helper.ts", "const runner = test.extend({});");
  script("lib/export.spec.js", "export * from './helpers';");
  script(
    "app/import.spec.ts",
    "import { customTest } from '../../lib/helpers';",
  );
  script("app/lazy.spec.ts", "const h = await import('./helper');");
  script("app/get.test.tsx", "Reflect.get(target, key)();");
  script("app/assign.spec.tsx", "Object.assign({}, obj);");
  script("app/options.test.js", "test.describe.configure({ mode: 'serial' });");
  script("app/eval.spec.cjs", "eval(code);");
  script("app/function.test.mjs", "new Function('return 1');");
  script("app/destructure.test.ts", "const { skip } = test; skip();");
  script("app/chain.test.tsx", "test.describe.serial.skip('group', run);");
  script("app/escape.spec.jsx", "test.\\u0073kip();");
  script("app/ignore.spec.ts", "// @ts-ignore\nother.\\u0073kip();");
  script("app/hex.test.ts", "runner['\\x73kip']();");
  script("app/windows.spec.ts", "test.skip();\r");
  script("app/mac.spec.ts", "// note\rtest.skip();");
  script("app/pass.test.ts", "off(0 || test);");
  script("app/void.test.ts", "void test;");
  script("app/bare.test.ts", "doWork();test;");
  change("passAlias", "off(0 || authTest);");
  change("outside", "registerHelper();");
  change("windows", "authTest.skip();\r");
  change("escaped", "authTest.sk\\u0069p();");
  change("dynamic", "const h = await import('./helper');");
  change("referenced", "const opts = {role: 'guest'};", {
    lead: [],
    before: ["const opts = {role: 'admin'};"],
    tail: ["const authTest = test.extend(opts);", existing],
  });
  change("multi", "", {
    lead: ["const a = 1, authTest = test.extend({});", existing],
    before: ['authTest("drop", run);'],
  });
  change("move", "// moved", {
    path: "docs/moved.ts",
    previous_filename: "app/moved.spec.tsx",
    status: "renamed",
  });
  files.push({ filename: "app/deleted.spec.ts", status: "removed" });
  required.push("app/deleted.spec.ts");
  for (const field of [
    "grep",
    "testIgnore",
    "projects",
    "workers",
    "timeout",
  ]) {
    script("packages/" + field + "/playwright.config.ts", field + ": value,");
  }
  change("reduction", "retries: 1,", {
    path: "playwright.config.ts",
    before: ["retries: 2,"],
    lead: [],
    review: false,
  });
  for (const [name, code] of Object.entries({
    assertion: "expect(page).toBeTruthy();",
    block: 'test("loads", () => {});',
    suite: 'test.describe("group", () => { test("opens", () => {}); });',
    step: 'await test.step("nav", async () => {});',
    array: "expect(items[0]).toBe(1);",
    cast: "const title = (await page.title()) as string;",
    hook: "test.beforeEach(async ({ page }) => {});",
    camel: "const skipButton = page.locator(onlyChild);",
  }))
    script("app/" + name + ".spec.ts", code, false);
  script(
    "app/render.test.tsx",
    'test("renders", () => expect(<span />).toBeTruthy());',
    false,
  );

  for (const [name, code] of Object.entries({
    indirect: "(0, eval)(source);",
    reflect: "Reflect\n.get(obj, key)();",
    construct: "new\nFunction(source);",
    assign: "Object\n.assign({}, context);",
    module: "const h = await import\n('./helper');",
    computed: "test?.['skip']();",
    info: "expect(test.info()['sk' + 'ip']()).toBeUndefined();",
    options: "test.use({ viewport: { width: fn() } });",
    testKey: "test.use({ nested: { test: true } });",
    fakeBinding: "const x = (other);",
    callArgument: "expect(unknown).toBe(foo());",
    tagged: "expect(tag`safe`).toBeTruthy();",
    interpolated: "expect(`${run()}`).toBeTruthy();",
    global: "expect(globalThis).toBeTruthy();",
    browser: "expect(window).toBeTruthy();",
    worker: "expect(self).toBeTruthy();",
    proxy: "const wrapper = new Proxy(target, {});",
    values: "Object.values(obj);",
    item: "expect(items[lookup()]).toBeTruthy();",
    hidden: "expect(1).toBe(1); doSomething();",
    nested: "test.describe('group', () => { test('a', () => { run(); }); });",
    hookBody: "test.beforeEach(async () => { await page.evaluate(source); });",
    hookParameter: "test.afterEach(async ({}, testInfo) => {});",
    hookReference: "test.beforeEach(setup);",
    callbackReference: "test('a', helper);",
    argument: "expect(unknown()).toBeTruthy();",
    directive: "// @ts-expect-error\nexpect(ok).toBeTruthy();",
    lint: "/* eslint-disable */",
    partial: "expect(msg).toContain('valid'); /*",
    unbalanced: "test('oops', () => {",
    wrongModule: "import { expect } from 'other';",
    unknown: "customRunner('title', run);",
  }))
    script("new/" + name + ".spec.ts", code);
  change("existingHelper", "register();", {
    path: "src/hidden.ts",
    lead: ["import { test } from '@playwright/test';", "", "", "", ""],
  });
  change("removedHelper", "register();", {
    path: "src/removed.ts",
    lead: [],
    before: ["const test = require('node:test');"],
  });
  change("oldImport", "  'node:path';", {
    path: "src/old-import.ts",
    lead: ["import { test } from"],
    before: ["  'node:test';"],
  });
  script("src/split.ts", "const runner = base\n  .extend({});");
  script("src/ordinary.ts", "// import { test } from 'vitest';\nconst n = 1;");
  change(
    "newSpec",
    "import { test, expect } from '@playwright/test';\ntest('new', async ({page}) => { await page.goto('/'); expect(page.url()).toContain('/'); });",
    {
      spec: true,
      status: "added",
      lead: [],
      review: false,
    },
  );
  change("unsafeSpec", "import { test } from 'vitest';\nrun();", {
    spec: true,
    status: "added",
    lead: [],
  });
  change("removedCode", "", {
    spec: true,
    lead: [],
    before: ["await page.goto('/');"],
  });
  for (const [name, code] of Object.entries({
    message: "expect('configure').toContain('configure');",
    element: 'const label = <span title="label" />;',
    literal: "test.use({viewport: {width: 1280, height: 720}});",
    batch:
      "test.describe('g', () => { test('ok', () => { const a = ['x']; expect(a[0] as string).toBe('x'); }); });",
    comment: "// configure the server",
    multiline: "test.afterEach(async ({page}) => {\n  await page.close();\n});",
    commonjs: "const {test, expect} = require('@playwright/test');",
  }))
    script("safe/" + name + ".spec.js", code, false);

  change("shadow", "  const ready = false;", {
    spec: true,
    lead: ["const ready = check();", "test('flow', () => {"],
    tail: ["  test.skip(!ready);", "});"],
  });
  change("later", "let available = true;", {
    spec: true,
    lead: [],
    tail: ["expect(available).toBeTruthy();"],
  });
  for (const name of [
    "process",
    "Boolean",
    "Number",
    "Array",
    "Promise",
    "Error",
    "URL",
    "global",
    "console",
    "undefined",
    "require",
    "module",
    "exports",
    "setInterval",
    "fetch",
    "page",
    "context",
    "request",
  ])
    script("bindings/" + name + ".spec.ts", "const " + name + " = false;");
  for (const [name, code] of Object.entries({
    duplicate:
      "const ready = true; test('flow', () => { let ready = false; });",
    parameter: "test('a', ({ready}) => { const ready = false; });",
    evaluate:
      "const btn = page.locator('button'); await btn.evaluate(handler);",
    arbitrary: "const btn = 'button'; await btn.click();",
    badIndex: "const btn = page.locator('tr').nth(i); await btn.click();",
    badAction:
      "const btn = page.locator('tr').first(); await btn.evaluate(handler);",
    dispatch:
      "const btn = page.locator('tr').last(); await btn.dispatchEvent('click');",
    mutable: "let btn = page.locator('button'); await btn.click();",
    actionArgs:
      "const btn = page.locator('button'); await btn.fill(getValue());",
    escapedScope:
      "test('a', () => { const btn = page.locator('button'); }); await btn.click();",
    continued: "const x = 'label'\n(unknown)();",
    splitMember: "expect(ready).toBeTruthy()\n.constructor('run')();",
    splitImport: "import\n(path);",
    splitAwait: "await\nReflect.get(target, name)();",
  }))
    script("unsafe/" + name + ".spec.ts", code);
  for (const [name, code] of Object.entries({
    locator: "const btn = page.getByRole('button'); await btn.click();",
    firstRow: "const row = page.locator('tr').first(); await row.click();",
    lastRow: "const row = page.locator('tr').last(); await row.click();",
    nthRow: "const row = page.locator('tr').nth(0); await row.click();",
    hover: "const row = page.locator('tr'); await row.hover({timeout: 300});",
    asi: "const label = 'Home'\nexpect(label).toBe('Home')",
    nestedAsi:
      "test('ok', async ({page}) => {\nconst btn = page.locator('button')\nawait btn.click()\n})",
  }))
    script("accepted/" + name + ".spec.ts", code, false);
  for (const [name, code] of Object.entries({
    resolveModule: "import.meta.resolve('@play' + 'wright/test');",
    createLoader: "import { createRequire } from 'node:module';",
    indirectLoader: "const r = require; r(name);",
    backtickRequire: "require(`@playwright/test`);",
    backtickImport: "import(`@playwright/test`);",
    runnerText: "const runner = 'node:test';",
    concatenated: "import('@playwright/' + 'test');",
    dynamic: "import(mod);",
    variable: "require\n(variable);",
    call: "require(getModule());",
    interpolated: "import(`${moduleName}`);",
    escaped: "require('\\u006eode:path');",
    hex: "require('\\x61');",
    extra: "require('other', opts);",
    spaced: "import /* module */\n (name);",
    split: "const mod = import('no' + 'de:path');",
  }))
    script("lib/" + name + ".ts", code);
  change("removedRunnerText", "const n = 1;", {
    path: "lib/removed-runner.js",
    lead: [],
    before: ["// vitest"],
  });
  script(
    "src/static.ts",
    "const path = require('node:path'); import(`./plain`); const msg = 'We require a login'; const flags = /--require/;",
    false,
  );

  // Batch the independent patches in one workflow run and check every path.
  const output = await run({ files, override });
  const reviewed = output.match(
    /Test changes requiring independent review: (.+)/u,
  );
  assert.deepEqual(reviewed?.[1].split(", "), required.sort());
});
