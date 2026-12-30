import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  criticalPaths,
  evaluateReviewGate,
  githubApiUrl,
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
    ".github/release.yml",
    "services/control-api/migrations/0283_new.sql",
    "services/control-api/src/auth.guard.ts",
    "scripts/release/promote-tag.sh",
    "scripts/preflight-production.sh",
    "scripts/validate-production-foundation.rb",
    "infra/docker/Dockerfile.production-alertmanager",
    "infra/helm/wasalx/values.yaml",
    "infra/opentofu/main.tf",
    "infra/terraform/main.tf",
    "zammad-addon.json",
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
    hasMatchingVerdict(
      [
        {
          author_association: "OWNER",
          body: `VERDICT: GO (${head.slice(0, 7)})`,
        },
      ],
      head,
    ),
    true,
  );
  assert.equal(
    hasMatchingVerdict(
      [
        {
          author_association: "MEMBER",
          body: `VERDICT: GO (${head.slice(0, 8)})`,
        },
      ],
      head,
    ),
    true,
  );
  assert.equal(
    hasMatchingVerdict(
      [{ author_association: "COLLABORATOR", body: `VERDICT: GO (${head})` }],
      head,
    ),
    true,
  );
  assert.equal(
    hasMatchingVerdict(
      [
        {
          author_association: "OWNER",
          body: `VERDICT: GO (${head.slice(0, 6)})`,
        },
      ],
      head,
    ),
    false,
  );
  assert.equal(
    hasMatchingVerdict(
      [{ author_association: "OWNER", body: `VERDICT: GO (${"f".repeat(7)})` }],
      head,
    ),
    false,
  );
});

test("verdicts require trusted authors and an active review state", () => {
  for (const author_association of [
    "NONE",
    "FIRST_TIME_CONTRIBUTOR",
    "CONTRIBUTOR",
  ]) {
    assert.equal(
      hasMatchingVerdict(
        [{ author_association, body: `VERDICT: GO (${head})` }],
        head,
      ),
      false,
      author_association,
    );
  }
  for (const state of ["DISMISSED", "PENDING"]) {
    assert.equal(
      hasMatchingVerdict(
        [
          {
            author_association: "MEMBER",
            state,
            body: `VERDICT: GO (${head})`,
          },
        ],
        head,
      ),
      false,
      state,
    );
  }
  assert.equal(
    hasMatchingVerdict(
      [
        {
          author_association: "OWNER",
          state: "APPROVED",
          body: `VERDICT: GO (${head})`,
        },
      ],
      head,
    ),
    true,
  );
  assert.equal(
    hasMatchingVerdict(
      [{ author_association: "COLLABORATOR", body: `VERDICT: GO (${head})` }],
      head,
    ),
    true,
  );
  assert.equal(
    hasMatchingVerdict([`VERDICT: GO (${head})`], head),
    false,
    "unstructured entries must fail closed",
  );
});

test("GitHub API requests use the injected API base and validate it in Actions", () => {
  const previous = process.env.GITHUB_API_URL;
  const previousActions = process.env.GITHUB_ACTIONS;
  try {
    process.env.GITHUB_API_URL = "https://api.example.test/";
    delete process.env.GITHUB_ACTIONS;
    assert.equal(
      githubApiUrl("repos/WasalX/wasalx-platform/pulls/1/files"),
      "https://api.example.test/repos/WasalX/wasalx-platform/pulls/1/files",
    );
    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_API_URL = "http://api.example.test";
    assert.throws(
      () => githubApiUrl("repos/example"),
      /secure URL validation/u,
    );
  } finally {
    if (previous === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previous;
    if (previousActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previousActions;
  }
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
        reviewEntries: [
          {
            author_association: "OWNER",
            body: `VERDICT: GO (${head.slice(0, 7)})`,
          },
        ],
      })
    ).ok,
    true,
  );
});

test("the CLI entrypoint awaits evaluation before handling failures", () => {
  const directory = mkdtempSync(join(tmpdir(), "review-gate-"));
  try {
    const repository = process.cwd();
    const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      cwd: repository,
    }).stdout.trim();
    const baseSha = spawnSync("git", ["rev-parse", `${headSha}^`], {
      encoding: "utf8",
      cwd: repository,
    }).stdout.trim();
    const eventPath = join(directory, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify(
        event({
          body: "",
          labels: [],
          base: { sha: baseSha },
          head: { sha: headSha },
        }),
      ),
    );
    const result = spawnSync(process.execPath, [".github/review-gate.mjs"], {
      cwd: repository,
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_PATH: eventPath },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PR body must contain/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
