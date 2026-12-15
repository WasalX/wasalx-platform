import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review checks Python changes and protected paths", async (t) => {
  const { run, missing, pythonChange, skipTest } =
    await createCriticalReviewHarness(t);

  const cases = [
    ...[
      [
        "Python patch does not match the head blob",
        pythonChange(["+    result = run()"], [], {
          source: "def test_fixture(self):\n    pass\n    result = other()\n",
        }),
      ],
      [
        "Python blob has an unexpected encoding",
        pythonChange(["+    result = run()"], [], { encoding: "utf-8" }),
      ],
      ["Python head blob does not parse", pythonChange(["+    result = ("])],
      [
        "removed Python assertion",
        pythonChange(["-    self.assertEqual(result, 1)"]),
      ],
      ["Python skipTest added", pythonChange(["+    " + skipTest])],
      [
        "Python skipTest reason changed",
        pythonChange([
          "-    " + skipTest,
          "+    self.skipTest('Other reason')",
        ]),
      ],
      [
        "Python skipTest inline guard removed",
        pythonChange(["-    if not node: " + skipTest, "+    " + skipTest]),
      ],
      [
        "Python skipTest block guard removed",
        pythonChange([
          "-    if not node:",
          "-        " + skipTest,
          "+    " + skipTest,
        ]),
      ],
      [
        "Python skipTest block guard changed",
        pythonChange([
          "-    if not node:",
          "+    if not ready:",
          "         " + skipTest,
        ]),
      ],
      ...[
        "raise unittest.SkipTest",
        "raise unittest.SkipTest('Fixture unavailable')",
      ].map((statement) => [
        statement + " added",
        pythonChange(["+    " + statement]),
      ]),
      [
        "Python raise of an imported SkipTest added",
        pythonChange([
          "+    from unittest import SkipTest",
          "+    raise SkipTest",
        ]),
      ],
      [
        "Python raise of unittest.case.SkipTest added",
        pythonChange(["+    raise unittest.case.SkipTest"]),
      ],
      [
        "Python early return before a skip removed",
        pythonChange(["-    if node: return", "     " + skipTest]),
      ],
      [
        "Python chained return guard changed before a skip",
        pythonChange([
          "     if node:",
          "         return",
          "-    elif ready:",
          "+    elif cached:",
          "         return",
          "     " + skipTest,
        ]),
      ],
      [
        "Python ternary skip guard removed",
        pythonChange([
          "-    " + skipTest + " if not node else None",
          "+    " + skipTest,
        ]),
      ],
      [
        "Python short-circuit skip guard removed",
        pythonChange(["-    node or " + skipTest, "+    " + skipTest]),
      ],
      [
        "Python skip guard outside the patch",
        pythonChange(
          [
            "-    if not node:",
            "+    if ready:",
            "         prepare()",
            "         check()",
            "         log()",
          ],
          ["        " + skipTest],
        ),
      ],
      ...["else:", "elif cached:"].map((branch) => [
        "Python skip in " + branch,
        pythonChange([
          "-    if node:",
          "+    if ready:",
          "         prepare()",
          "     " + branch,
          "         " + skipTest,
        ]),
      ]),
    ].flatMap(([name, input]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        { ...input, queue, comments: [], expected: missing },
      ]),
    ),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));

  for (const criticalPath of [
    "compose.yaml",
    "infra/helm/wasalx/Chart.yaml",
    "infra/terraform/main.tf",
    "packages/core/src/security.ts",
    "services/connector-worker/src/main.ts",
    "services/connector-worker/src/routing-sync-processor.ts",
    "services/connector-worker/src/waha-worker-registry.ts",
    "services/control-api/src/app.module.ts",
    "services/control-api/src/invitation-token.service.ts",
    "services/control-api/src/main.ts",
    "services/control-api/src/meta-deletion.service.ts",
    "services/control-api/src/meta-signup.service.ts",
    "services/control-api/src/meta-webhook-apps.ts",
    "services/control-api/src/native-membership.controller.ts",
    "services/control-api/src/health.controller.ts",
    "services/control-api/src/tenant-health.controller.ts",
    "services/control-api/src/waha-workers.controller.ts",
    "app/api/meta-deletion/status/route.ts",
    "app/api/invitations/accept/start/route.ts",
    "app/api/team/invitations/route.ts",
    "app/privacy/meta-deletion/page.tsx",
    "scripts/affected-unit-tests.mjs",
    "scripts/build-corresponding-source.sh",
    "scripts/hosted-ci.mjs",
    "scripts/public-privacy.py",
    "scripts/ci-selection.mjs",
    "scripts/release/installer-nightly.sh",
    "scripts/run-application-e2e.mjs",
  ]) {
    await t.test(criticalPath + " requires a verdict", () =>
      run({
        files: [{ filename: criticalPath, status: "modified" }],
        comments: [],
        expected: missing,
      }),
    );
  }
});
