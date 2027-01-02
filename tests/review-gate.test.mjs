import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  criticalPaths,
  collaboratorPermissionLookup,
  evaluateReviewGate,
  githubPages,
  githubApiUrl,
  handleVerdictRerun,
  hasMatchingVerdict,
  isBotLogin,
  isCriticalPath,
  main,
  metadataErrors,
  pullRequestFilePaths,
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

test("matching verdict accepts the exact full 40-char current SHA only", () => {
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
          body: `VERDICT: GO (${head.toUpperCase()})`,
        },
      ],
      head,
    ),
    true,
  );
  for (const rejected of [
    head.slice(0, 6),
    head.slice(0, 7),
    head.slice(0, 8),
    head.slice(0, 39),
    `${head}a`,
    "f".repeat(40),
  ]) {
    assert.equal(
      hasMatchingVerdict(
        [{ author_association: "OWNER", body: `VERDICT: GO (${rejected})` }],
        head,
      ),
      false,
      rejected,
    );
  }
  assert.equal(
    hasMatchingVerdict(
      [{ author_association: "OWNER", body: `VERDICT: GO (${head})` }],
      head.slice(0, 7),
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
  for (const state of [
    "DISMISSED",
    "PENDING",
    "dismissed",
    "pending",
    "Dismissed",
  ]) {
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
  assert.match(
    critical.errors[0],
    new RegExp(`VERDICT: GO \\(${head}\\)`, "u"),
  );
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
    false,
  );
  assert.equal(
    (
      await evaluateReviewGate({
        event: event(),
        changedFiles: [".github/workflows/ci.yml"],
        reviewEntries: [
          {
            author_association: "OWNER",
            body: `VERDICT: GO (${head})`,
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
          body: `VERDICT: GO (${head})`,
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
  for (const state of ["DISMISSED", "PENDING", "dismissed", "pending"]) {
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

test("review-gate workflows check out main's trusted script and re-run on verdict comments/reviews", () => {
  const ci = parse(
    readFileSync(
      new URL("../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    ),
  );
  const scheduled = parse(
    readFileSync(
      new URL("../.github/workflows/scheduled.yml", import.meta.url),
      "utf8",
    ),
  );
  const gate = ci.jobs["review-gate"];
  assert.equal(gate.if, "github.event_name == 'pull_request'");
  assert.equal(gate.steps[0].with.ref, "main");
  assert.equal(gate.steps[0].with["fetch-depth"], 1);
  assert.equal(gate.steps[0].with["persist-credentials"], false);
  assert.match(
    gate.steps[0].with["sparse-checkout"],
    /\.github\/review-gate\.mjs/u,
  );

  assert.deepEqual(scheduled.on.issue_comment, { types: ["created"] });
  assert.deepEqual(scheduled.on.pull_request_review, { types: ["submitted"] });
  const rerun = scheduled.jobs["review-gate-rerun"];
  assert.equal(rerun.permissions.actions, "write");
  assert.equal(rerun.steps[0].with.ref, "main");
  assert.equal(rerun.steps[0].with["fetch-depth"], 1);
  assert.equal(rerun.steps[0].with["persist-credentials"], false);
  assert.match(
    rerun.steps[0].with["sparse-checkout"],
    /\.github\/review-gate\.mjs/u,
  );
  assert.equal(rerun.steps[1].run, "node .github/review-gate.mjs");
});

test("handleVerdictRerun re-runs only failed review-gate jobs for trusted 40-char verdicts", async () => {
  const previousFetch = globalThis.fetch;
  const previousApiUrl = process.env.GITHUB_API_URL;
  const posts = [];
  let prState = "open";
  let runStatus = "completed";
  let jobConclusion = "failure";
  try {
    process.env.GITHUB_API_URL = "https://api.example.test";
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (init.method === "POST") {
        posts.push(target);
        return new Response("", { status: 201 });
      }
      if (target.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({ number: 42, state: prState, head: { sha: head } }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/workflows/ci.yml/runs")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 900,
                head_sha: head,
                status: runStatus,
                pull_requests: [{ number: 42 }],
              },
              {
                id: 901,
                head_sha: head,
                status: runStatus,
                pull_requests: [{ number: 42 }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/runs/901/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [
              { id: 7001, name: "ci-gate", conclusion: "success" },
              {
                id: 7002,
                name: "review-gate",
                status: "completed",
                conclusion: jobConclusion,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("", { status: 404 });
    };

    const commentEvent = (body, author_association = "MEMBER") => ({
      issue: {
        number: 42,
        pull_request: { url: "https://api.example.test/pulls/42" },
      },
      comment: { author_association, user: { login: "reviewer" }, body },
    });

    const ok = await handleVerdictRerun({
      event: commentEvent(`VERDICT: GO (${head})`),
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.deepEqual(ok, { rerun: true, runId: 901, jobId: 7002 });
    assert.deepEqual(posts, [
      "https://api.example.test/repos/WasalX/wasalx-platform/actions/jobs/7002/rerun",
    ]);

    const reviewOk = await handleVerdictRerun({
      event: {
        pull_request: { number: 42 },
        review: {
          author_association: "OWNER",
          state: "COMMENTED",
          user: { login: "owner" },
          body: `VERDICT: GO (${head})`,
        },
      },
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.deepEqual(reviewOk, { rerun: true, runId: 901, jobId: 7002 });
    assert.equal(posts.length, 2);

    const shortSha = await handleVerdictRerun({
      event: commentEvent(`VERDICT: GO (${head.slice(0, 8)})`),
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.equal(shortSha.rerun, false);
    assert.equal(posts.length, 2);

    const untrusted = await handleVerdictRerun({
      event: commentEvent(`VERDICT: GO (${head})`, "CONTRIBUTOR"),
      repo: "WasalX/wasalx-platform",
      token: "token",
      permissionLookup: async () => "read",
    });
    assert.equal(untrusted.rerun, false);
    assert.equal(posts.length, 2);

    jobConclusion = "success";
    const alreadyGreen = await handleVerdictRerun({
      event: commentEvent(`VERDICT: GO (${head})`),
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.equal(alreadyGreen.rerun, false);
    assert.match(alreadyGreen.reason, /already passed/u);

    jobConclusion = "failure";
    runStatus = "in_progress";
    const running = await handleVerdictRerun({
      event: commentEvent(`VERDICT: GO (${head})`),
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.equal(running.rerun, false);
    assert.match(running.reason, /still in progress/u);

    runStatus = "completed";
    prState = "closed";
    const closed = await handleVerdictRerun({
      event: commentEvent(`VERDICT: GO (${head})`),
      repo: "WasalX/wasalx-platform",
      token: "token",
    });
    assert.equal(closed.rerun, false);
    assert.match(closed.reason, /not open/u);
    assert.equal(posts.length, 2);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previousApiUrl;
  }
});

test("pullRequestFilePaths includes previous_filename and fails closed on malformed entries", () => {
  assert.deepEqual(
    pullRequestFilePaths([
      {
        filename: "docs/notes.md",
        previous_filename: "SECURITY.md",
        status: "renamed",
      },
      { filename: "app/Home.tsx", status: "modified" },
      {
        filename: "SECURITY.md",
        previous_filename: "docs/notes.md",
        status: "renamed",
      },
    ]),
    ["docs/notes.md", "SECURITY.md", "app/Home.tsx"],
  );
  for (const bad of [
    null,
    [null],
    [{}],
    [{ filename: "" }],
    [{ filename: "   " }],
    [{ filename: 123 }],
    [{ filename: "docs/notes.md", previous_filename: "" }],
    [{ filename: "docs/notes.md", previous_filename: 42 }],
    [{ filename: "docs/notes.md", status: "renamed" }],
  ]) {
    assert.throws(() => pullRequestFilePaths(bad), /PR file/u);
  }
});

test("review-gate requires a verdict when a critical file is renamed to a non-critical path via REST API", async () => {
  const directory = mkdtempSync(join(tmpdir(), "review-gate-rename-"));
  const previousFetch = globalThis.fetch;
  const previousExitCode = process.exitCode;
  const savedEnv = {
    GITHUB_EVENT_PATH: process.env.GITHUB_EVENT_PATH,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_API_URL: process.env.GITHUB_API_URL,
  };
  let filesPayload = [
    {
      filename: "docs/notes.md",
      previous_filename: "SECURITY.md",
      status: "renamed",
    },
  ];
  let commentsPayload = [];
  try {
    const eventPath = join(directory, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify(
        event({
          number: 42,
          changed_files: 1,
        }),
      ),
    );
    process.env.GITHUB_EVENT_PATH = eventPath;
    process.env.GITHUB_REPOSITORY = "WasalX/wasalx-platform";
    process.env.GITHUB_TOKEN = "token";
    process.env.GITHUB_API_URL = "https://api.example.test";
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify(
            event({
              number: 42,
              changed_files: filesPayload.length,
            }).pull_request,
          ),
          { status: 200 },
        );
      }
      if (target.includes("/pulls/42/files")) {
        return new Response(JSON.stringify(filesPayload), { status: 200 });
      }
      if (target.includes("/issues/42/comments")) {
        return new Response(JSON.stringify(commentsPayload), { status: 200 });
      }
      if (target.includes("/pulls/42/reviews")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("", { status: 404 });
    };

    process.exitCode = 0;
    await main();
    assert.equal(
      process.exitCode,
      1,
      "renaming SECURITY.md -> docs/notes.md must fail review-gate without a verdict",
    );

    commentsPayload = [
      {
        author_association: "OWNER",
        user: { login: "reviewer" },
        body: `VERDICT: GO (${head})`,
      },
    ];
    process.exitCode = 0;
    await main();
    assert.equal(
      process.exitCode,
      0,
      "renaming SECURITY.md -> docs/notes.md must pass review-gate with a matching verdict",
    );

    filesPayload = [{ status: "modified" }];
    process.exitCode = 0;
    await assert.rejects(
      () => main(),
      /missing a non-empty string filename/u,
      "malformed REST file entries must fail closed",
    );
  } finally {
    globalThis.fetch = previousFetch;
    process.exitCode = previousExitCode;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
