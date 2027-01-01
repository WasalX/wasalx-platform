import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  criticalPaths,
  collaboratorPermissionLookup,
  evaluateReviewGate,
  githubPages,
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

test("private organization members are accepted through repository permission lookup", async () => {
  for (const permission of ["admin", "maintain", "write"]) {
    const result = await evaluateReviewGate({
      event: event(),
      changedFiles: [".github/workflows/ci.yml"],
      reviewEntries: [
        {
          author_association: "NONE",
          user: { login: "maintainer" },
          body: `VERDICT: GO (${head.slice(0, 7)})`,
        },
      ],
      permissionLookup: async () => permission,
    });
    assert.equal(result.ok, true, permission);
  }
});

test("external verdict authors fail closed when permission is insufficient or unavailable", async () => {
  for (const permission of ["read", "none", null]) {
    const result = await evaluateReviewGate({
      event: event(),
      changedFiles: [".github/workflows/ci.yml"],
      reviewEntries: [
        {
          author_association: "CONTRIBUTOR",
          user: { login: "external" },
          body: `VERDICT: GO (${head})`,
        },
      ],
      permissionLookup: async () => permission,
    });
    assert.equal(result.ok, false, permission);
    assert.match(result.diagnostics[0], /permission/u);
  }
});

test("dismissed and pending reviews are rejected even from administrators", async () => {
  for (const state of ["DISMISSED", "PENDING"]) {
    const result = await evaluateReviewGate({
      event: event(),
      changedFiles: [".github/workflows/ci.yml"],
      reviewEntries: [
        {
          author_association: "OWNER",
          user: { login: "owner" },
          state,
          body: `VERDICT: GO (${head})`,
        },
      ],
    });
    assert.equal(result.ok, false, state);
    assert.match(result.diagnostics[0], /dismissed or pending/u);
  }
});

test("pagination follows trusted same-origin Link headers", async () => {
  const previousFetch = globalThis.fetch;
  const previousApiUrl = process.env.GITHUB_API_URL;
  try {
    process.env.GITHUB_API_URL = "https://api.example.test/api/v3";
    globalThis.fetch = async (url) => {
      const page = new URL(url).searchParams.get("page");
      const body = page === "1" ? [{ id: 1 }] : [{ id: 2 }];
      const headers = new Headers(
        page === "1"
          ? {
              link: '<https://api.example.test/api/v3/items?per_page=100&page=2>; rel="next"',
            }
          : {},
      );
      return new Response(JSON.stringify(body), { status: 200, headers });
    };
    for (const endpoint of ["files", "comments", "reviews"])
      assert.deepEqual(
        await githubPages(
          `https://api.example.test/api/v3/${endpoint}`,
          "token",
        ),
        [{ id: 1 }, { id: 2 }],
      );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previousApiUrl;
  }
});

test("pagination rejects cross-origin Link headers before fetching them", async () => {
  const previousFetch = globalThis.fetch;
  const previousApiUrl = process.env.GITHUB_API_URL;
  let fetchCount = 0;
  try {
    process.env.GITHUB_API_URL = "https://api.example.test";
    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify([{ id: 1 }]), {
        status: 200,
        headers: {
          link: '<https://evil.example/comments?page=2>; rel="next"',
        },
      });
    };
    await assert.rejects(
      githubPages("https://api.example.test/comments", "token"),
      (error) => {
        assert.match(error.message, /trusted URL validation/u);
        assert.doesNotMatch(error.message, /evil\.example/u);
        return true;
      },
    );
    assert.equal(fetchCount, 1);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previousApiUrl;
  }
});

test("pagination rejects repeated Link URLs without looping", async () => {
  const previousFetch = globalThis.fetch;
  const previousApiUrl = process.env.GITHUB_API_URL;
  let fetchCount = 0;
  try {
    process.env.GITHUB_API_URL = "https://api.example.test";
    globalThis.fetch = async (url) => {
      fetchCount += 1;
      const page = new URL(url).searchParams.get("page");
      const nextPage = page === "1" ? "2" : "1";
      return new Response(JSON.stringify([{ id: page }]), {
        status: 200,
        headers: {
          link: `<https://api.example.test/comments?per_page=100&page=${nextPage}>; rel="next"`,
        },
      });
    };
    await assert.rejects(
      githubPages("https://api.example.test/comments", "token"),
      /repeated a page URL/u,
    );
    assert.equal(fetchCount, 2);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previousApiUrl;
  }
});

test("pagination enforces the maximum page limit", async () => {
  const previousFetch = globalThis.fetch;
  const previousApiUrl = process.env.GITHUB_API_URL;
  let fetchCount = 0;
  try {
    process.env.GITHUB_API_URL = "https://api.example.test";
    globalThis.fetch = async (url) => {
      fetchCount += 1;
      const page = Number(new URL(url).searchParams.get("page"));
      return new Response(JSON.stringify([{ id: page }]), {
        status: 200,
        headers: {
          link: `<https://api.example.test/comments?per_page=100&page=${page + 1}>; rel="next"`,
        },
      });
    };
    await assert.rejects(
      githubPages("https://api.example.test/comments", "token"),
      /maximum page limit/u,
    );
    assert.equal(fetchCount, 50);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previousApiUrl;
  }
});

test("collaborator permission lookup caches each login and fails closed on API errors", async () => {
  const previousFetch = globalThis.fetch;
  const requested = [];
  const previousApiUrl = process.env.GITHUB_API_URL;
  try {
    process.env.GITHUB_API_URL = "https://api.example.test";
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      if (String(url).endsWith("/trusted/permission"))
        return new Response(JSON.stringify({ permission: "write" }), {
          status: 200,
        });
      return new Response("", { status: 403 });
    };
    const lookup = collaboratorPermissionLookup({
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.equal(await lookup("trusted"), "write");
    assert.equal(await lookup("trusted"), "write");
    assert.equal(await lookup("external"), null);
    assert.equal(await lookup("external"), null);
    assert.equal(requested.length, 2);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previousApiUrl;
  }
});

test("the CLI entrypoint awaits evaluation before handling failures", () => {
  const directory = mkdtempSync(join(tmpdir(), "review-gate-"));
  try {
    const repository = join(directory, "repo");
    mkdirSync(repository);
    const git = (...args) => {
      const output = spawnSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        {
          encoding: "utf8",
          cwd: repository,
          windowsHide: true,
        },
      );
      assert.equal(output.status, 0, output.stderr);
      return output.stdout.trim();
    };
    git("init", "--quiet", "--template=");
    writeFileSync(join(repository, "README.md"), "base\n");
    git("add", "--", "README.md");
    git("commit", "--quiet", "-m", "Base commit");
    const baseSha = git("rev-parse", "HEAD");
    writeFileSync(join(repository, "README.md"), "head\n");
    git("add", "--", "README.md");
    git("commit", "--quiet", "-m", "Head commit");
    const headSha = git("rev-parse", "HEAD");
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
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GITHUB_")),
    );
    env.GITHUB_EVENT_PATH = eventPath;
    const scriptPath = fileURLToPath(
      new URL("../.github/review-gate.mjs", import.meta.url),
    );
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: repository,
      encoding: "utf8",
      env,
      windowsHide: true,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PR body must contain/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
