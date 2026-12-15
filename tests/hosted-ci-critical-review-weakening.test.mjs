import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review detects test weakening, skip guards, and deletions", async (t) => {
  const {
    run,
    missing,
    stale,
    apiError,
    testFile,
    testHunk,
    testPatch,
    deletion,
    renameToSupport,
    withoutPatch,
    partialPatch,
    retryConfig,
    configChange,
    blob,
    otherBlob,
    priorGo,
    file,
  } = await createCriticalReviewHarness(t);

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
            ["test('new case', helper);"],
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
      "an unchanged assertion can move to a covered browser fixture",
      {
        files: [
          testPatch(["  await expect(locator).toBeVisible();"], []),
          testPatch(
            [],
            ["await expect(locator).toBeVisible();"],
            "tests/e2e/example.fixture.ts",
          ),
        ],
        failure: "comments",
      },
    ],
    [
      "a new test partitioned by browser project stays runnable",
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
        failure: "comments",
      },
    ],
    [
      "a new partition does not consume the existing block's unchanged skip",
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
        failure: "comments",
      },
    ],
    [
      "a test declaration can move with its coverage",
      {
        files: [
          testPatch(["test('moved case', run);"], []),
          testPatch(
            [],
            ['test("moved case", run);'],
            "tests/e2e/example.fixture.ts",
          ),
        ],
        failure: "comments",
      },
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
      "removing a timeout after an existing skip preserves the skip marker",
      {
        files: [
          testPatch(
            ["test.skip(!ready, 'Fixture required');test.setTimeout(90_000);"],
            ["test.skip(!ready, 'Fixture required');"],
          ),
        ],
        failure: "comments",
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
      ["skip", testPatch(["test('case', run);"], ["test.skip('case', run);"])],
      ["suite skip", testPatch([], ["describe.skip('suite', run);"])],
      [
        "skip option with a reason",
        testPatch(
          ["test('case', run);"],
          ["test('case', {skip: 'flaky'}, run);"],
        ),
      ],
      [
        "skip option with an expression",
        testPatch([], ["test('case', {skip: !!process.env.CI}, run);"]),
      ],
      [
        "changed skip option condition",
        testPatch(
          ["test('case', {skip: !enabled}, run);"],
          ["test('case', {skip: enabled}, run);"],
        ),
      ],
      [
        "changed multiline skip option",
        testHunk([
          " const options = { skip:",
          "-  !enabled,",
          "+  enabled,",
          " };",
        ]),
      ],
      [
        "changed multiline skip call",
        testHunk([
          " test.skip(",
          "-  !enabled,",
          "+  enabled,",
          "   'reason');",
        ]),
      ],
      [
        "changed inline skip guard",
        testPatch(
          ["if (!enabled) test.skip();"],
          ["if (enabled) test.skip();"],
        ),
      ],
      ...[
        "test['fixme']('case', run);",
        "test[`fixme`]('case', run);",
        'test["fail"]("case", run);',
        "test.fail.only('case', run);",
        "testInfo.fixme();",
        "testInfo.fail();",
        "testInfo.skip();",
        "testInfo['skip']();",
        "test.info().skip();",
        "test.info().fail();",
        "const pending = test.fixme;",
        "const expectedFailure = test.fail;",
        "(ready ? test : test.fixme)('case', run);",
      ].map((statement) => [
        statement + " added",
        testPatch([], [statement], "tests/e2e/example.spec.ts"),
      ]),
      ...[
        "test.fixme",
        "test.fail",
        "test.describe.fixme",
        "test.describe.fail",
        "describe.fixme",
        "describe.fail",
      ].map((method) => [
        method + " added",
        testPatch([], [method + "('case', run);"], "tests/e2e/example.spec.ts"),
      ]),
      [
        "skip added to an existing browser test",
        testPatch(
          [],
          ['  test.skip(testInfo.project.name !== "desktop");'],
          "tests/e2e/example.spec.ts",
        ),
      ],
      [
        "new browser partition does not exempt a skip in another block",
        testHunk(
          [
            '+test("new test", async () => {',
            '+  test.skip(testInfo.project.name !== "desktop");',
            "+});",
            ' test("existing test", async () => {',
            '+  test.skip(testInfo.project.name !== "desktop");',
            " });",
          ],
          "tests/e2e/example.spec.ts",
        ),
      ],
      ["only", testPatch([], ["test.describe.only('case', run);"])],
      ["todo", testPatch([], ["test.todo('case');"])],
      [
        "todo option with a reason",
        testPatch(
          ["test('case', run);"],
          ["test('case', {todo: 'pending'}, run);"],
        ),
      ],
      [
        "lowered timeout",
        testPatch(["test.setTimeout(8_000);"], ["test.setTimeout(4_000);"]),
      ],
      [
        "increased retries",
        testPatch(["  retries: 0,"], ["  retries: 2,"], retryConfig),
      ],
      ["new retries", testPatch([], ["  retries: 0,"], retryConfig)],
      [
        "new dynamic retries",
        testPatch([], ["  retries: process.env.CI ? 2 : 0,"], retryConfig),
      ],
      [
        "increased retries offset by a decrease elsewhere",
        testPatch(
          ["  retries: 0,", "  retries: 2,"],
          ["  retries: 2,", "  retries: 0,"],
          retryConfig,
        ),
      ],
      [
        "changed Playwright test filter",
        testPatch(
          ["  testIgnore: [],"],
          ['  testIgnore: ["**/billing.spec.ts"],'],
          retryConfig,
        ),
      ],
      [
        "changed Playwright shard plan",
        testPatch(
          ["  shard: { total: 3, current: 1 },"],
          ["  shard: { total: 2, current: 1 },"],
          retryConfig,
        ),
      ],
      [
        "Playwright filter added beside an unchanged retry setting",
        testPatch(
          ["  retries: 0,"],
          ['  retries: 0, testIgnore: ["**/billing.spec.ts"],'],
          retryConfig,
        ),
      ],
      [
        "Playwright filter added beside a retry reduction",
        testPatch(
          ["  retries: 2,"],
          ['  retries: 1, testIgnore: ["**/billing.spec.ts"],'],
          retryConfig,
        ),
      ],
      [
        "Playwright filter whitespace changed beside a retry reduction",
        testPatch(
          ['  retries: 2, grep: /billing smoke/, testIgnore: ["a b"],'],
          ['  retries: 1, grep: /billing  smoke/, testIgnore: ["a b"],'],
          retryConfig,
        ),
      ],
      [
        "Playwright regex holding a retries-like count changed",
        testPatch(
          ["  grep: /retries: 3,/, retries: 2,"],
          ["  grep: /retries: 1,/, retries: 2,"],
          retryConfig,
        ),
      ],
      [
        "Playwright string holding a retries-like count changed",
        testPatch(
          ['  testIgnore: ["retries: 3,"],'],
          ['  testIgnore: ["retries: 1,"],'],
          retryConfig,
        ),
      ],
      [
        "Playwright string whitespace changed beside a retry reduction",
        testPatch(
          ['  retries: 2, testIgnore: ["**/billing spec.ts"],'],
          ['  retries: 1, testIgnore: ["**/billing\tspec.ts"],'],
          retryConfig,
        ),
      ],
      [
        "Playwright retry line replaced by a filter line",
        testPatch(
          ["  retries: 1,", "  workers: 2,"],
          ["  retries: 0,", '  testIgnore: ["**/billing.spec.ts"],'],
          retryConfig,
        ),
      ],
      [
        "removed Playwright focus guard",
        testPatch(["  forbidOnly: true,"], [], retryConfig),
      ],
      [
        "changed member of a multiline Playwright test match",
        testHunk(
          [
            "   testMatch: [",
            '-    "**/billing.spec.ts",',
            '+    "**/billing.smoke.ts",',
            "   ],",
          ],
          retryConfig,
        ),
      ],
      [
        "changed list referenced by a Playwright test match",
        testHunk(
          [" const journeys = [", '-  "tenant/**/*.spec.ts",', " ];"],
          retryConfig,
        ),
      ],
      [
        "removed Playwright project member",
        testHunk(
          [
            "   projects: [",
            '     { name: "tenant_owner", use: owner },',
            '-    { name: "auditor", use: auditor },',
            "   ],",
          ],
          retryConfig,
        ),
      ],
      [
        "removed Playwright configuration",
        { filename: retryConfig, status: "removed" },
      ],
      [
        "renamed Playwright configuration",
        {
          filename: "playwright.application.config.old",
          previous_filename: retryConfig,
          status: "renamed",
        },
      ],
      ["test deleted without a replacement", deletion],
      ["test renamed to a support file", renameToSupport],
      ["test with an omitted GitHub patch", withoutPatch],
      ["test with a partial GitHub patch", partialPatch],
      ...[
        "tests/admin-browser.mjs",
        "tests/mailbox-admin-native.rb",
        "tests/zammad-membership-integration.rb",
        "tests/native-close-rails-scenario.rb",
        "tests/ci-postgres-runtime.py",
        "tests/quarantine-real-schema-check.mjs",
        "tests/hosted-keycloak-identity.mjs",
        "tests/fixtures/native-session-state-contract.rb",
        "scripts/test-docker-stack.sh",
      ].map((filename) => [
        "deletion of " + filename,
        { filename, status: "removed" },
      ]),
    ].flatMap(([name, diff]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        { files: [diff], queue, comments: [], expected: missing },
      ]),
    ),
    ...[
      [
        "a retry-like count changed inside a multiline template literal",
        ["  retries: 3,"],
        ["  retries: 1,"],
        ["const grep = new RegExp(`"],
        ["`);"],
      ],
      [
        "a retry-like count changed inside a template after a substitution",
        ["  retries: 3,"],
        ["  retries: 1,"],
        ["const grep = new RegExp(`${`}`}"],
        ["`);"],
      ],
      [
        "a retry-like count changed inside a template after a backtick regex",
        ["  retries: 3,"],
        ["  retries: 1,"],
        ["const tick = /`/;", "const grep = new RegExp(`"],
        ["`);"],
      ],
      [
        "a retry count changed after a closed template literal",
        ["  retries: 2, workers: 1,"],
        ["  retries: 0, workers: 1,"],
        ["const grep = `smoke`; // `", "/* retries: 9 */"],
        ["});"],
      ],
      [
        "a retry-like count changed inside a continued string after a return regex",
        ["  retries: 3, \\"],
        ["  retries: 2, \\"],
        ["function grep() {", '  return /"/ + "\\'],
        ['";', "}"],
      ],
      ...[
        ["an if-header regex", 'if (ok) /"/; /*'],
        ["an if-header regex test", 'if (ok) /"/.test("x"); /*'],
        [
          "an if-header regex beside a closed comment",
          'if (ok) /"/.test("x"); /* retries: 3, */ /*',
        ],
        ["a division after a closing brace", "const y = {} / 2; /* /"],
        ["a string after a brace division", 'const y = {} / 2 + "/ /*"'],
        ["a division after a postfix increment", "const y = a++ / 2; /* /"],
        ["a string after an increment division", 'const y = a++ / 2 + "/ /*"'],
        ["an export default regex", 'export default /"/; /*'],
        ["a debugger statement regex", ["debugger", '/"/; /*']],
        ["a regex after a division", 'const x = 1 / /"/; /*'],
        ["a spread regex", 'const x = { .../"/ }; /*'],
        [
          "a regex after a line break that ends a statement",
          ['import { execFileSync } from "node:child_process"', '/"/; /*'],
        ],
        ["a TypeScript non-null division", "const y = x! / 2 /* /"],
        ["a division by a name called of", ["const of = 4;", "of / 2 /* /"]],
        [
          "a regex after a for await header",
          'for await (const x of xs) /"/; /*',
        ],
        ["a line comment ended by U+2028", "// c\u2028/*"],
        ["a line comment ended by U+2029", "// c\u2029/*"],
        ["a line comment ended by a lone carriage return", "// c\r/*"],
        ...["return", "in", "new", "default"].map((name) => [
          `a division by a private field named ${name}`,
          `const y = this.#${name} / 1 /* /`,
        ]),
      ].map(([kind, lead]) => [
        `a retry-like count changed on the line after ${kind}`,
        ["  retries: 3,"],
        ["  retries: 1,"],
        [lead].flat(),
        ["*/"],
      ]),
      [
        "a retry-like count changed inside a CRLF-continued string",
        ["  retries: 3, \\\r"],
        ["  retries: 2, \\\r"],
        ['const grep = "a\\\r'],
        ['";'],
      ],
      [
        "a retry-like count changed inside a multiline block comment",
        ["  retries: 3,"],
        ["  retries: 1,"],
        ["/*"],
        ["*/"],
      ],
      [
        "a blank line added inside a multiline template literal",
        [],
        [""],
        ["const grep = new RegExp(`billing"],
        ["`);"],
      ],
    ].flatMap(([name, before, after, lead, tail]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        {
          ...configChange(before, after, { lead, tail }),
          queue,
          comments: [],
          expected: missing,
        },
      ]),
    ),
    ...(() => {
      const change = configChange(["  retries: 2,"], ["  retries: 1,"]);
      const [[endpoint, headBlob]] = Object.entries(change.override);
      return [
        [
          "a retry exemption with an undecodable head blob binds review",
          {
            ...change,
            override: { [endpoint]: { ...headBlob, encoding: "utf-8" } },
            comments: [],
            expected: missing,
          },
        ],
        [
          "a retry exemption without a readable head blob fails closed",
          { ...change, override: {}, comments: [], expected: apiError },
        ],
      ];
    })(),
    ...[deletion, renameToSupport, withoutPatch].map((change) => [
      "GO clears " + change.status + " with no replacement or patch",
      { files: [change] },
    ]),
    ["GO clears a partial patch", { files: [partialPatch] }],
    ...[
      ["omitted", withoutPatch],
      ["partial", partialPatch],
    ].map(([kind, change]) => [
      "a test with a " + kind + " patch binds the candidate path after a GO",
      {
        files: [change],
        comments: [[priorGo]],
        current: [{ ...file(blob), path: testFile }],
        earlier: [{ ...file(otherBlob), path: testFile }],
        expected: stale,
      },
    ]),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});
