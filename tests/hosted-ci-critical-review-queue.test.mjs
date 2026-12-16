import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review checks queue verdicts and unchanged guards", async (t) => {
  const {
    run,
    missing,
    testHunk,
    testPatch,
    pythonChange,
    skipTest,
    base,
    head,
    reviewed,
    candidate,
    headTree,
    origin,
    reviewedTree,
    docs,
    queuedCommit,
    candidateEndpoint,
  } = await createCriticalReviewHarness(t);

  const cases = [
    ["queue entry selects its own PR and head", { queue: true }],
    [
      "docs-only queue entry ignores earlier entries",
      { queue: true, files: [docs], failure: "comments" },
    ],
    [
      "unresolvable queue ref",
      { queue: true, badRef: true, expected: /Merge-group ref/u },
    ],
    [
      "stale queue entry",
      { queue: true, staleEntry: true, expected: /merge-group candidate/u },
    ],
    [
      "re-created queue commit with the same tree and parents",
      {
        queue: true,
        staleEntry: true,
        override: { [candidateEndpoint]: queuedCommit(candidate, headTree) },
      },
    ],
    [
      "re-created queue commit with different parents",
      {
        queue: true,
        staleEntry: true,
        override: {
          [candidateEndpoint]: queuedCommit(candidate, headTree, reviewed),
        },
        expected: /merge-group candidate/u,
      },
    ],
    [
      "re-created queue commit without its tree",
      {
        queue: true,
        staleEntry: true,
        override: {
          [candidateEndpoint]: {
            ...queuedCommit(candidate, headTree),
            tree: null,
          },
        },
        expected: /Could not read the tree and parents of merge-queue commit/u,
      },
    ],
    ...[
      ["data", { data: null }],
      ["repository", { data: { repository: null } }],
      ["pullRequest", { data: { repository: { pullRequest: null } } }],
      ...[
        ["mergeQueueEntry", null],
        ["baseCommit", { baseCommit: null, headCommit: { oid: candidate } }],
        ["headCommit", { baseCommit: { oid: base }, headCommit: null }],
      ].map(([field, mergeQueueEntry]) => [
        field,
        {
          data: {
            repository: { pullRequest: { headRefOid: head, mergeQueueEntry } },
          },
        },
      ]),
    ].map(([field, response]) => [
      "queue response missing " + field,
      {
        queue: true,
        override: { "graphql:number=205": response },
        expected: new RegExp(
          "PR #205 has no " + field + " object in the merge-queue response",
          "u",
        ),
      },
    ]),
    [
      "queue accepts a stale REST base when the queue entry matches",
      { queue: true, liveBase: reviewed },
    ],
    [
      "adding context to a Python test leaves its guarded skip unchanged",
      {
        ...pythonChange([
          "     if not node:",
          "         " + skipTest,
          "+    result = run()",
        ]),
        failure: "comments",
      },
    ],
    [
      "unchanged Python early return and expression guards need no review",
      {
        ...pythonChange([
          "     if cached: return",
          "     " + skipTest + " if not node else None",
          "     node or " + skipTest,
          "+    result = run()",
        ]),
        failure: "comments",
      },
    ],
    ...[false, true].map((queue) => [
      "unchanged Python chained return guards need no review" +
        (queue ? " in queue" : " on PR"),
      {
        ...pythonChange([
          "     if node:",
          "         return",
          "     elif ready:",
          "+        prepare()",
          "         return",
          "     " + skipTest,
        ]),
        queue,
        failure: "comments",
      },
    ]),
    [
      "unchanged Playwright markers and a fail method reference need no review",
      {
        files: [
          testHunk(
            [
              " test.fixme(!ready);",
              " test.fail(knownIssue);",
              " const annotate = test.fail;",
              "+assert.ok(result);",
            ],
            "tests/e2e/example.spec.ts",
          ),
        ],
        failure: "comments",
      },
    ],
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));

  for (const nonCriticalPath of [
    "app/page.tsx",
    "app/platform/page.tsx",
    "app/api/dashboard/route.ts",
    "packages/core/src/meta-account-policy.ts",
    "packages/core/src/meta-routing.ts",
    "scripts/ci-browser-evidence.py",
    "DESIGN.md",
  ]) {
    await t.test(nonCriticalPath + " passes without a verdict", () =>
      run({
        files: [{ filename: nonCriticalPath, status: "modified" }],
        override: {
          [origin + "/git/commits/" + base]: queuedCommit(base, reviewedTree),
        },
        failure: "comments",
      }),
    );
  }
  await t.test(
    "tests/e2e/journey-captures.mjs helper edit requires a verdict",
    () =>
      run({
        files: [
          testPatch(
            [],
            ["const captureHelper = true;"],
            "tests/e2e/journey-captures.mjs",
          ),
        ],
        comments: [],
        expected: missing,
      }),
  );
});
