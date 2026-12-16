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
    "tests/e2e/journey-captures.mjs",
    "tests/e2e/tenant-view-ready.ts",
    "tests/fixtures/hosted-ci-reporter-failure.mjs",
    "tests/hosted-ci-critical-review-manifest-fixture.mjs",
    "tests/meta-legacy-migration-fixture-postgres.mjs",
    "tests/meta-managed-funding-postgres.mjs",
    "scripts/test-unit.mjs",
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

test("project suites distinguish added and removed assertions", async (t) => {
  const { run, missing, testPatch, pythonChange } =
    await createCriticalReviewHarness(t);

  for (const path of [
    "tests/ci-phase-guard.py",
    "tests/ci-postgres-runtime.py",
    "tests/hosted-keycloak-identity.mjs",
    "tests/admin-browser.mjs",
    "tests/qualification-fixtures-postgres.mjs",
    "tests/meta-cost-scenarios-postgres.mjs",
    "tests/restoration-operation-postgres-check.mjs",
    "tests/quarantine-real-schema-check.mjs",
    "tests/mailbox-admin-native.rb",
    "tests/zammad-membership-integration.rb",
    "tests/native-close-rails-scenario.rb",
    "tests/example_spec.rb",
    "tests/fixtures/native-session-state-contract.rb",
  ]) {
    const change = (adding) => {
      if (path.endsWith(".py")) {
        const patch = pythonChange([
          (adding ? "+" : "-") + "    self.assertEqual(result, 1)",
        ]);
        patch.files[0].filename = path;
        return patch;
      }
      const assertion = path.endsWith(".rb")
        ? "assert_equal 1, result"
        : "assert.equal(result, 1);";
      return {
        files: [
          testPatch(adding ? [] : [assertion], adding ? [assertion] : [], path),
        ],
      };
    };
    await t.test(path + " accepts an added assertion", () =>
      run({ ...change(true), failure: "comments" }),
    );
    await t.test(path + " requires review for a removed assertion", () =>
      run({ ...change(false), comments: [], expected: missing }),
    );
  }
});

test("browser fixtures require real Playwright cases for weakening checks", async (t) => {
  const { run, missing, sourceChange, testPatch } =
    await createCriticalReviewHarness(t);
  const assertion = "await expect(locator).toBeVisible();";
  const filename = "tests/e2e/connection-recovery.fixture.ts";
  for (const [path, name, setup] of [
    [filename, "test", []],
    [
      "tests/e2e/group-invite.fixture.ts",
      "inviteTest",
      ["const inviteTest = test.extend({});"],
    ],
  ]) {
    const context = {
      filename: path,
      lead: [...setup, name + '("connection recovers", async () => {'],
      tail: ["});"],
    };
    await t.test(path + " accepts an added assertion", () =>
      run({ ...sourceChange([], [assertion], context), failure: "comments" }),
    );
    for (const [label, before, after] of [
      ["removed assertion", [assertion], []],
      ["skip", [], [name + ".skip();"]],
    ]) {
      await t.test(path + " requires review for " + label, () =>
        run({
          ...sourceChange(before, after, context),
          comments: [],
          expected: missing,
        }),
      );
    }
  }
  await t.test("hooks, regex matches and example text are support", () =>
    run({
      ...sourceChange([], [assertion], {
        filename: "tests/e2e/application-spec.fixture.ts",
        lead: [
          "test.beforeEach(setup);",
          "pattern.test(location);",
          "/*",
          'test("example", run);',
          "*/",
        ],
      }),
      comments: [],
      expected: missing,
    }),
  );
  await t.test("adding a case to a helper still requires review", () =>
    run({
      ...sourceChange([], ['test("new case", run);'], {
        filename,
        lead: ["test.beforeEach(setup);"],
      }),
      comments: [],
      expected: missing,
    }),
  );
  await t.test("missing fixture content requires review", () =>
    run({
      files: [testPatch([], [assertion], filename)],
      comments: [],
      expected: missing,
    }),
  );
});
