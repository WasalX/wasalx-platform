import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review detects Playwright filters and retry changes", async (t) => {
  const { run, missing, testHunk, testPatch, retryConfig, configChange } =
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
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});
