import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review checks protected paths", async (t) => {
  const { run, missing } = await createCriticalReviewHarness(t);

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

test("critical review binds test support changes to the reviewed content", async (t) => {
  const { run, missing, stale, testPatch, priorGo, file, blob, otherBlob } =
    await createCriticalReviewHarness(t);
  const axe = "tests/helpers/axe.ts";
  const edit = (path) => testPatch(["audit(page);"], ["audit();"], path);

  for (const path of [
    axe,
    "tests/app-first-load-js-budget.json",
    "tests/hosted-ci-support.mjs",
    "tests/e2e/example.fixture.ts",
    "tests/fixtures/native-session-state-contract.rb",
    "tests/nested/helpers/example.test.ts",
    "scripts/test-new-runner.mjs",
  ]) {
    await t.test(path + " alone requires a verdict", () =>
      run({ files: [edit(path)], comments: [], expected: missing }),
    );
  }
  await t.test("a changed axe helper invalidates an earlier GO", () =>
    run({
      files: [edit(axe)],
      comments: [[priorGo]],
      current: [{ ...file(blob), path: axe }],
      earlier: [{ ...file(otherBlob), path: axe }],
      expected: stale,
    }),
  );
  await t.test("moving a helper outside tests requires review", () =>
    run({
      files: [
        { filename: "lib/audit.ts", previous_filename: axe, status: "renamed" },
      ],
      comments: [],
      expected: missing,
    }),
  );
  await t.test("deleting a helper in the queue requires review", () =>
    run({
      files: [{ filename: axe, status: "removed" }],
      queue: true,
      comments: [],
      expected: missing,
    }),
  );
});
