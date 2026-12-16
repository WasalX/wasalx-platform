import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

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
  } = await createCriticalReviewHarness(t);

  const moveToFixture = (before, after) => {
    const change = sourceChange([], [after], {
      filename: "tests/e2e/example.fixture.ts",
      tail: ['test("existing case", run);'],
    });
    return {
      ...change,
      files: [testPatch([before], []), ...change.files],
      failure: "comments",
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
      moveToFixture(
        "  await expect(locator).toBeVisible();",
        "await expect(locator).toBeVisible();",
      ),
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
  const { run, missing, sourceChange } = await createCriticalReviewHarness(t);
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
