import test from "node:test";
import {
  createCriticalReviewHarness,
  reusedReviewStep,
} from "./hosted-ci-support.mjs";

test("critical review detects skip guards", async (t) => {
  const { run, missing, testPatch, testHunk } =
    await createCriticalReviewHarness(t, reusedReviewStep(t));

  const cases = [
    ...[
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
