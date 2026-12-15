import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review detects deletions and incomplete patches", async (t) => {
  const {
    run,
    missing,
    stale,
    testFile,
    deletion,
    renameToSupport,
    withoutPatch,
    partialPatch,
    blob,
    otherBlob,
    priorGo,
    file,
  } = await createCriticalReviewHarness(t);

  const cases = [
    ...[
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
