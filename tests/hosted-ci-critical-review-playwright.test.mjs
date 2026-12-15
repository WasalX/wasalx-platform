import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review detects Playwright filters and retry changes", async (t) => {
  const { run, missing, testHunk, testPatch, retryConfig } =
    await createCriticalReviewHarness(t);

  const cases = [
    ...[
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
    ].flatMap(([name, diff]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        { files: [diff], queue, comments: [], expected: missing },
      ]),
    ),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});
