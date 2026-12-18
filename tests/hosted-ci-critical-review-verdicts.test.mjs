import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review uses the base policy and checks PR verdicts", async (t) => {
  const {
    run,
    missing,
    stale,
    malformed,
    apiError,
    moved,
    base,
    head,
    reviewed,
    reviewedTree,
    blob,
    otherBlob,
    origin,
    policyPath,
    installed,
    baseDirectory,
    policy,
    docs,
    filename,
    changed,
    reviewer,
    verdict,
    go,
    priorGo,
    noGo,
    file,
    tree,
  } = await createCriticalReviewHarness(t);

  const cases = [
    [
      "docs only with no comment API call",
      { files: [docs], failure: "comments" },
    ],
    [
      "base policy directory read recovers after one timeout",
      { retryEndpoint: baseDirectory },
    ],
    [
      "base verifier download recovers after one timeout",
      {
        retryEndpoint:
          origin + "/contents/.github/critical-review.py?ref=" + base,
      },
    ],
    [
      "base policy directory read fails closed after both attempts",
      { retryEndpoint: baseDirectory, retryMode: "always", expected: 124 },
    ],
    [
      "verifier API read recovers after one timeout",
      { retryEndpoint: origin + "/pulls/104/files?per_page=100" },
    ],
    [
      "verifier API read fails closed after both attempts",
      {
        retryEndpoint: origin + "/pulls/104/files?per_page=100",
        retryMode: "always",
        expected: apiError,
      },
    ],
    [
      "webhook ingress change missing a verdict",
      { comments: [], expected: missing },
    ],
    [
      "Zammad internal ticket context change missing a verdict",
      {
        files: [
          {
            filename: "services/control-api/src/zammad-internal.controller.ts",
            status: "modified",
          },
        ],
        comments: [],
        expected: missing,
      },
    ],
    [
      "verdict from an unlisted account",
      { comments: [[verdict(go.body, reviewer + 1)]], expected: missing },
    ],
    ["GO on the exact PR head", {}],
    ["GO on the same PR head after the base advances", { liveBase: reviewed }],
    [
      "advanced base still requires a verdict under the event policy",
      { liveBase: reviewed, comments: [], expected: missing },
    ],
    [
      "a rerun rejects a moved PR head",
      { liveHead: reviewed, expected: moved },
    ],
    [
      "a rerun rejects a different target branch",
      { liveBranch: "other", expected: moved },
    ],
    [
      "GO followed by a noncritical edit",
      { comments: [[priorGo]], files: [changed, docs] },
    ],
    [
      "newest verdict is NO_GO",
      { comments: [[go], [noGo]], expected: /NO_GO/u },
    ],
    ["new GO supersedes a NO_GO", { comments: [[noGo], [go]] }],
    [
      "newer non-verdict comment is ignored",
      { comments: [[go], [verdict("Review notes only")]] },
    ],
    [
      "newer untrusted verdict is ignored",
      { comments: [[go], [verdict(noGo.body, reviewer + 1)]] },
    ],
    [
      "an abbreviated SHA fails over an older GO",
      { comments: [[go], [verdict("VERDICT: GO abc")]], expected: malformed },
    ],
    [
      "two verdict lines in one comment",
      {
        comments: [[verdict(go.body + "\n" + noGo.body)]],
        expected: malformed,
      },
    ],
    [
      "a change after a GO",
      { comments: [[priorGo]], earlier: [file(otherBlob)], expected: stale },
    ],
    [
      "a file mode change after a GO",
      {
        comments: [[priorGo]],
        earlier: [file(blob, "100755")],
        expected: stale,
      },
    ],
    [
      "a deletion after a GO",
      {
        comments: [[priorGo]],
        current: [],
        earlier: [file(blob)],
        expected: stale,
      },
    ],
    [
      "a deletion already covered by a GO",
      { comments: [[priorGo]], current: [], earlier: [] },
    ],
    [
      "a critical path renamed out of scope",
      {
        files: [{ ...docs, status: "renamed", previous_filename: filename }],
        comments: [],
        expected: missing,
      },
    ],
    [
      "a proposed path list cannot remove its own review",
      {
        files: [{ filename: policyPath, status: "modified" }],
        comments: [],
        expected: missing,
        override: {
          [origin + "/contents/" + policyPath + "?ref=" + head]: {
            ...policy,
            classes: {},
          },
        },
      },
    ],
    ["failed files API call", { failure: "files", expected: apiError }],
    ["failed comments API call", { failure: "comments", expected: apiError }],
    [
      "unavailable reviewed commit",
      { comments: [[priorGo]], failure: "commit", expected: apiError },
    ],
    [
      "truncated commit tree",
      {
        comments: [[priorGo]],
        expected: /complete tree/u,
        override: {
          [origin + "/git/trees/" + reviewedTree + "?recursive=1"]: {
            ...tree(reviewedTree, []),
            truncated: true,
          },
        },
      },
    ],
    [
      "incomplete file snapshot",
      { failure: "snapshot", expected: /snapshot is incomplete/u },
    ],
    [
      "incomplete base installation fails closed",
      { override: { [baseDirectory]: installed.slice(0, 1) }, expected: 1 },
    ],
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});
