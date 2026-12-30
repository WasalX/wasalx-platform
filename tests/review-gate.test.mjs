import assert from "node:assert/strict";
import test from "node:test";
import {
  criticalPaths,
  evaluateReviewGate,
  hasMatchingVerdict,
  isBotLogin,
  isCriticalPath,
  metadataErrors,
} from "../.github/review-gate.mjs";

const head = "0123456789abcdef0123456789abcdef01234567";
const event = (overrides = {}) => ({
  action: "synchronize",
  sender: { login: "author" },
  pull_request: {
    body: "Refs #1841\n\nWhat: checks",
    labels: [{ name: "kind:ci" }],
    user: { login: "author" },
    head: { sha: head },
    ...overrides,
  },
});

test("review-gate validates the two PR metadata fields", () => {
  assert.deepEqual(
    metadataErrors({ body: "No issue: docs", labels: [{ name: "kind:docs" }] }),
    [],
  );
  assert.equal(metadataErrors({ body: "", labels: [] }).length, 2);
  assert.deepEqual(metadataErrors({ body: "", labels: [], bot: true }), []);
  assert.equal(isBotLogin("dependabot[bot]"), true);
  assert.equal(isBotLogin("author"), false);
});

test("critical path matching covers CI, release, and safety boundaries", () => {
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/actions/codeql-analysis/action.yml",
    "services/control-api/migrations/0283_new.sql",
    "services/control-api/src/auth.guard.ts",
    "scripts/release/promote-tag.sh",
    "infra/helm/wasalx/values.yaml",
  ])
    assert.equal(isCriticalPath(path), true, path);
  assert.equal(isCriticalPath("app/Home.tsx"), false);
  assert.deepEqual(
    criticalPaths(["app/Home.tsx", ".github/workflows/ci.yml"]),
    [".github/workflows/ci.yml"],
  );
});

test("matching verdict accepts seven, eight, or full current SHA only", () => {
  assert.equal(
    hasMatchingVerdict([{ body: `VERDICT: GO (${head.slice(0, 7)})` }], head),
    true,
  );
  assert.equal(
    hasMatchingVerdict([{ body: `VERDICT: GO (${head.slice(0, 8)})` }], head),
    true,
  );
  assert.equal(
    hasMatchingVerdict([{ body: `VERDICT: GO (${head})` }], head),
    true,
  );
  assert.equal(
    hasMatchingVerdict([{ body: `VERDICT: GO (${head.slice(0, 6)})` }], head),
    false,
  );
  assert.equal(
    hasMatchingVerdict([{ body: `VERDICT: GO (${"f".repeat(7)})` }], head),
    false,
  );
});

test("non-critical PRs pass without a verdict and critical PRs require one", async () => {
  assert.equal(
    (
      await evaluateReviewGate({
        event: event(),
        changedFiles: ["app/Home.tsx"],
      })
    ).ok,
    true,
  );
  const critical = await evaluateReviewGate({
    event: event(),
    changedFiles: [".github/workflows/ci.yml"],
  });
  assert.equal(critical.ok, false);
  assert.match(critical.errors[0], /VERDICT: GO/u);
  assert.equal(
    (
      await evaluateReviewGate({
        event: event(),
        changedFiles: [".github/workflows/ci.yml"],
        reviewEntries: [{ body: `VERDICT: GO (${head.slice(0, 7)})` }],
      })
    ).ok,
    true,
  );
});
