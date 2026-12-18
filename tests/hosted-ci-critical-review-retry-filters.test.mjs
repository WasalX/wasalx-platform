import test from "node:test";
import {
  createCriticalReviewHarness,
  reusedReviewStep,
} from "./hosted-ci-support.mjs";

test("critical review checks retry literals and filter changes", async (t) => {
  const { run, missing, testPatch, testHunk, retryConfig, configChange } =
    await createCriticalReviewHarness(t, reusedReviewStep(t));

  const cases = [
    ...[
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
