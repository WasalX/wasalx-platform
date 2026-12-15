import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review detects assertion and skip guards", async (t) => {
  const {
    run,
    missing,
    testHunk,
    testPatch,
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
    ].flatMap(([name, diff]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        { files: [diff], queue, comments: [], expected: missing },
      ]),
    ),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});
