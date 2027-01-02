import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/iu;
const VERDICT_PATTERN = /\bVERDICT:\s*GO\s*\(([0-9a-f]{40})\)/giu;
const BOT_PATTERN = /\[bot\]$/u;
const TRUSTED_AUTHOR_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);
const MAX_PAGINATION_PAGES = 50;
const GITHUB_API_TIMEOUT_MS = 15_000;

export function isBotLogin(login) {
  return typeof login === "string" && BOT_PATTERN.test(login);
}

export function metadataErrors({ body = "", labels = [], bot = false } = {}) {
  if (bot) return [];
  const errors = [];
  if (
    !/(?:closes|refs|fixes|resolves)\s+#\d+/iu.test(body) &&
    !/no issue:\s*\S/iu.test(body)
  ) {
    errors.push(
      "PR body must contain Closes, Refs, Fixes, Resolves #<N>, or No issue: <reason>.",
    );
  }
  if (
    !labels.some((label) =>
      /^kind:/u.test(typeof label === "string" ? label : (label?.name ?? "")),
    )
  ) {
    errors.push("PR must have at least one kind:* label.");
  }
  return errors;
}

const criticalPathPatterns = [
  /^\.github\//u,
  /^Dockerfile\.production(?:[-.].*)?$/iu,
  /(?:^|\/)Dockerfile\.production[^/]*$/iu,
  /(?:^|\/)(?:migrations|rls|auth|authorization|permissions?|privacy|audit|retention|backups?|disaster-recovery|dr|security|secrets?|credentials?|tokens?)(?:[/._-]|$)/iu,
  /^(?:infra|deploy|deployment)\//u,
  /^infra\/(?:production|helm|opentofu|terraform)(?:\/|$)/iu,
  /^(?:scripts\/)?(?:release|deploy|ci)(?:\/|[-_])/iu,
  /^(?:scripts\/)?(?:release|deploy|ci)\//iu,
  /^scripts\/(?:preflight-production|validate-production-foundation)\.(?:sh|rb)$/iu,
  /^zammad-addon\.json$/iu,
  /(?:^|\/)SECURITY\.md$/iu,
  /(?:^|\/)(?:production|prod)(?:[/._-]|$)/iu,
];

export function isCriticalPath(path) {
  return criticalPathPatterns.some((pattern) => pattern.test(path));
}

export function criticalPaths(paths) {
  return paths.filter(isCriticalPath);
}

export function hasMatchingVerdict(entries, headSha) {
  if (!Array.isArray(entries) || !FULL_SHA_PATTERN.test(headSha ?? ""))
    return false;
  const accepted = acceptedVerdictShas(headSha);
  return entries.some((entry) => {
    if (!isActiveVerdictEntry(entry) || !isTrustedAuthor(entry)) return false;
    return hasVerdictForSha(entry.body, accepted);
  });
}

function acceptedVerdictShas(headSha) {
  if (!FULL_SHA_PATTERN.test(headSha ?? "")) return new Set();
  return new Set([headSha.toLowerCase()]);
}

function isTrustedAuthor(entry) {
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(
    typeof entry?.author_association === "string"
      ? entry.author_association.toUpperCase()
      : "",
  );
}

function isActiveVerdictEntry(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.body !== "string") {
    return false;
  }
  if (entry.state == null) return true;
  if (typeof entry.state !== "string") return false;
  const state = entry.state.toUpperCase();
  return state !== "DISMISSED" && state !== "PENDING";
}

function hasVerdictForSha(body, accepted) {
  if (typeof body !== "string") return false;
  VERDICT_PATTERN.lastIndex = 0;
  for (const match of body.matchAll(VERDICT_PATTERN)) {
    if (accepted.has(match[1].toLowerCase())) return true;
  }
  return false;
}

function githubApiBase() {
  const configured = process.env.GITHUB_API_URL;
  if (!configured)
    throw new Error("GITHUB_API_URL is required for GitHub API requests.");
  let base;
  try {
    base = new URL(configured);
  } catch {
    throw new Error("GITHUB_API_URL must be a valid absolute URL.");
  }
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (process.env.GITHUB_ACTIONS === "true" && base.protocol !== "https:")
  ) {
    throw new Error("GITHUB_API_URL failed secure URL validation.");
  }
  return base;
}

export function githubApiUrl(path) {
  const base = githubApiBase();
  return new URL(
    path.replace(/^\/+/, ""),
    `${base.toString().replace(/\/$/u, "")}/`,
  ).toString();
}

async function gitChangedFiles(base, head) {
  const { stdout } = await execFileAsync("git", [
    "diff",
    "--name-only",
    "--no-ext-diff",
    "--no-renames",
    base,
    head,
  ]);
  return stdout.split(/\r?\n/u).filter(Boolean);
}

async function githubJson(url, token) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`);
  return response.json();
}

async function githubPost(url, token) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`);
}

function hasTrustedApiPath(url, base) {
  const basePath = base.pathname.replace(/\/+$/u, "") || "/";
  return basePath === "/"
    ? url.pathname.startsWith("/")
    : url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
}

function validatePaginationUrl(candidate, base, { requireHttps = true } = {}) {
  if (
    (requireHttps && candidate.protocol !== "https:") ||
    candidate.protocol !== base.protocol ||
    candidate.origin !== base.origin ||
    candidate.username ||
    candidate.password ||
    !hasTrustedApiPath(candidate, base)
  ) {
    throw new Error(
      "GitHub API pagination link failed trusted URL validation.",
    );
  }
}

async function githubPages(url, token) {
  const entries = [];
  const base = githubApiBase();
  let page = 1;
  let nextUrl = new URL(url);
  validatePaginationUrl(nextUrl, base, { requireHttps: false });
  nextUrl.searchParams.set("per_page", "100");
  nextUrl.searchParams.set("page", String(page));
  const visited = new Set();
  let pagesFetched = 0;
  while (nextUrl) {
    if (pagesFetched >= MAX_PAGINATION_PAGES)
      throw new Error("GitHub API pagination exceeded the maximum page limit.");
    const fetchedUrl = nextUrl.toString();
    if (visited.has(fetchedUrl))
      throw new Error("GitHub API pagination repeated a page URL.");
    visited.add(fetchedUrl);
    pagesFetched += 1;
    const response = await fetch(nextUrl, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (!response.ok)
      throw new Error(`GitHub API ${response.status} for ${nextUrl}`);
    const rows = await response.json();
    if (!Array.isArray(rows))
      throw new Error("GitHub API returned a non-list review response.");
    entries.push(...rows);
    const link = response.headers?.get?.("link") ?? "";
    const nextLinks = link
      .split(",")
      .map((part) => part.trim())
      .filter((part) => /;\s*rel="next"/iu.test(part));
    if (nextLinks.length > 0) {
      const candidates = nextLinks.map((part) => {
        const match = part.match(/^<([^>]+)>/u);
        if (!match) {
          throw new Error(
            "GitHub API pagination link failed trusted URL validation.",
          );
        }
        let candidate;
        try {
          candidate = new URL(match[1]);
        } catch {
          throw new Error(
            "GitHub API pagination link failed trusted URL validation.",
          );
        }
        validatePaginationUrl(candidate, base);
        return candidate;
      });
      nextUrl = candidates[0];
      if (visited.has(nextUrl.toString()))
        throw new Error("GitHub API pagination repeated a page URL.");
      continue;
    }
    if (rows.length < 100) break;
    page += 1;
    nextUrl = new URL(url);
    nextUrl.searchParams.set("per_page", "100");
    nextUrl.searchParams.set("page", String(page));
  }
  return entries;
}

function entryLogin(entry) {
  return entry?.user?.login ?? entry?.author?.login;
}

async function acceptedVerdict({ entries, headSha, permissionLookup }) {
  if (!Array.isArray(entries) || !FULL_SHA_PATTERN.test(headSha ?? "")) {
    return { accepted: false, matchingVerdictFound: false, reasons: [] };
  }
  const accepted = acceptedVerdictShas(headSha);
  const reasons = [];
  let matchingVerdictFound = false;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !hasVerdictForSha(entry.body, accepted)
    )
      continue;
    matchingVerdictFound = true;
    if (!isActiveVerdictEntry(entry)) {
      reasons.push("matching verdict was dismissed or pending");
      continue;
    }
    if (isTrustedAuthor(entry)) return { accepted: true };
    const login = entryLogin(entry);
    if (!login || !permissionLookup) {
      reasons.push("matching verdict author permission could not be verified");
      continue;
    }
    let permission;
    try {
      permission = await permissionLookup(login);
    } catch {
      permission = null;
    }
    if (["admin", "maintain", "write"].includes(permission))
      return { accepted: true };
    reasons.push("matching verdict author lacks maintainer permission");
  }
  return { accepted: false, matchingVerdictFound, reasons };
}

function collaboratorPermissionLookup({ repo, token }) {
  const cache = new Map();
  return async (login) => {
    if (cache.has(login)) return cache.get(login);
    let permission = null;
    try {
      const result = await githubJson(
        githubApiUrl(
          `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
        ),
        token,
      );
      if (
        ["admin", "maintain", "write", "read", "none"].includes(
          result?.permission,
        )
      )
        permission = result.permission;
    } catch {
      permission = null;
    }
    cache.set(login, permission);
    return permission;
  };
}

async function eventContext() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) throw new Error("GITHUB_EVENT_PATH is required for review-gate.");
  return JSON.parse(await readFile(path, "utf8"));
}

export async function evaluateReviewGate({
  event,
  changedFiles,
  reviewEntries = [],
  permissionLookup,
} = {}) {
  if (
    event?.action &&
    !["opened", "synchronize", "reopened", "ready_for_review"].includes(
      event.action,
    )
  ) {
    return {
      ok: true,
      skipped: true,
      reason: "unsupported pull_request action",
    };
  }
  const pullRequest = event?.pull_request;
  if (!pullRequest)
    throw new Error("review-gate requires a pull_request event.");
  const bot =
    isBotLogin(pullRequest.user?.login) || isBotLogin(event.sender?.login);
  const labels = pullRequest.labels ?? [];
  const errors = metadataErrors({ body: pullRequest.body ?? "", labels, bot });
  const paths = changedFiles ?? [];
  const critical = criticalPaths(paths);
  if (errors.length > 0) return { ok: false, errors, critical };
  if (bot || critical.length === 0) return { ok: true, critical, bot };
  const headSha = pullRequest.head?.sha ?? "";
  if (reviewEntries == null) return { ok: true, critical, pendingReview: true };
  const verdict = await acceptedVerdict({
    entries: reviewEntries,
    headSha,
    permissionLookup,
  });
  if (!verdict.accepted) {
    return {
      ok: false,
      errors: [
        `Critical PR requires VERDICT: GO (${headSha}) for the current HEAD SHA.`,
      ],
      diagnostics: verdict.matchingVerdictFound ? verdict.reasons : [],
      critical,
    };
  }
  return { ok: true, critical };
}

function verdictRerunContext(event) {
  if (event?.issue?.pull_request != null && event?.comment != null) {
    return { number: event.issue.number, entry: event.comment };
  }
  if (event?.pull_request != null && event?.review != null) {
    return { number: event.pull_request.number, entry: event.review };
  }
  return null;
}

export async function handleVerdictRerun({
  event,
  repo,
  token,
  permissionLookup,
} = {}) {
  const context = verdictRerunContext(event);
  if (!context || !Number.isInteger(context.number) || context.number <= 0) {
    throw new Error(
      "review-gate rerun requires a PR issue_comment or pull_request_review event.",
    );
  }
  if (!repo || !token || !process.env.GITHUB_API_URL) {
    throw new Error(
      "GITHUB_REPOSITORY, GITHUB_TOKEN, and GITHUB_API_URL are required to rerun review-gate.",
    );
  }
  const pullRequest = await githubJson(
    githubApiUrl(`repos/${repo}/pulls/${context.number}`),
    token,
  );
  if (pullRequest?.state !== "open") {
    return { rerun: false, reason: "pull request is not open" };
  }
  const headSha = pullRequest.head?.sha ?? "";
  if (!FULL_SHA_PATTERN.test(headSha)) {
    return { rerun: false, reason: "pull request HEAD SHA is invalid" };
  }
  const verdict = await acceptedVerdict({
    entries: [context.entry],
    headSha,
    permissionLookup:
      permissionLookup ?? collaboratorPermissionLookup({ repo, token }),
  });
  if (!verdict.accepted) {
    return {
      rerun: false,
      reason: "verdict does not match current HEAD SHA or trusted author",
      diagnostics: verdict.matchingVerdictFound ? verdict.reasons : [],
    };
  }
  const runsResponse = await githubJson(
    githubApiUrl(
      `repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${encodeURIComponent(headSha)}&per_page=100`,
    ),
    token,
  );
  const runs = Array.isArray(runsResponse?.workflow_runs)
    ? runsResponse.workflow_runs.filter(
        (run) =>
          typeof run?.id === "number" &&
          run.head_sha?.toLowerCase() === headSha.toLowerCase(),
      )
    : [];
  const matchingPullRuns = runs.filter(
    (run) =>
      Array.isArray(run.pull_requests) &&
      run.pull_requests.some((pr) => pr?.number === context.number),
  );
  const candidateRuns = matchingPullRuns.length > 0 ? matchingPullRuns : runs;
  candidateRuns.sort((left, right) => right.id - left.id);
  const latestRun = candidateRuns[0];
  if (!latestRun) {
    return { rerun: false, reason: "no matching ci.yml run for HEAD SHA" };
  }
  if (latestRun.status !== "completed") {
    return {
      rerun: false,
      reason: "matching ci.yml run is still in progress",
      runId: latestRun.id,
    };
  }
  const jobsResponse = await githubJson(
    githubApiUrl(
      `repos/${repo}/actions/runs/${latestRun.id}/jobs?filter=latest&per_page=100`,
    ),
    token,
  );
  const jobs = Array.isArray(jobsResponse?.jobs) ? jobsResponse.jobs : [];
  const reviewGateJob = jobs.find((job) => job?.name === "review-gate");
  if (!reviewGateJob || typeof reviewGateJob.id !== "number") {
    return {
      rerun: false,
      reason: "review-gate job not found on latest ci.yml run",
      runId: latestRun.id,
    };
  }
  if (reviewGateJob.conclusion === "success") {
    return {
      rerun: false,
      reason: "review-gate job already passed",
      runId: latestRun.id,
      jobId: reviewGateJob.id,
    };
  }
  if (reviewGateJob.conclusion !== "failure") {
    return {
      rerun: false,
      reason: `review-gate job conclusion is ${reviewGateJob.conclusion ?? reviewGateJob.status ?? "unknown"}`,
      runId: latestRun.id,
      jobId: reviewGateJob.id,
    };
  }
  await githubPost(
    githubApiUrl(`repos/${repo}/actions/jobs/${reviewGateJob.id}/rerun`),
    token,
  );
  return { rerun: true, runId: latestRun.id, jobId: reviewGateJob.id };
}

export function pullRequestFilePaths(files) {
  if (!Array.isArray(files)) {
    throw new Error("GitHub API returned a non-list PR files response.");
  }
  const paths = new Set();
  for (const file of files) {
    if (
      !file ||
      typeof file !== "object" ||
      typeof file.filename !== "string" ||
      file.filename.trim() === ""
    ) {
      throw new Error(
        "PR file entry from GitHub API is missing a non-empty string filename.",
      );
    }
    paths.add(file.filename);
    if (file.previous_filename != null) {
      if (
        typeof file.previous_filename !== "string" ||
        file.previous_filename.trim() === ""
      ) {
        throw new Error(
          "PR file entry from GitHub API has an invalid previous_filename.",
        );
      }
      paths.add(file.previous_filename);
    } else if (
      typeof file.status === "string" &&
      file.status.toLowerCase() === "renamed"
    ) {
      throw new Error(
        "Renamed PR file entry from GitHub API is missing previous_filename.",
      );
    }
  }
  return [...paths];
}

async function main() {
  let event = await eventContext();
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (verdictRerunContext(event)) {
    const rerun = await handleVerdictRerun({ event, repo, token });
    if (rerun.rerun) {
      console.log(
        `Requested rerun of review-gate job ${rerun.jobId} on run ${rerun.runId}.`,
      );
    } else {
      console.log(`Skipped review-gate rerun: ${rerun.reason}.`);
    }
    return;
  }
  if (event.pull_request == null)
    throw new Error(
      "review-gate only runs for pull_request, issue_comment, or pull_request_review events.",
    );
  const number = event.pull_request.number;
  if (repo && number && token && process.env.GITHUB_API_URL) {
    const freshPullRequest = await githubJson(
      githubApiUrl(`repos/${repo}/pulls/${number}`),
      token,
    );
    event = { ...event, pull_request: freshPullRequest };
  }
  const base = event.pull_request.base?.sha;
  const head = event.pull_request.head?.sha;
  let changedFiles;
  if (repo && number && token && process.env.GITHUB_API_URL) {
    const files = await githubPages(
      githubApiUrl(`repos/${repo}/pulls/${number}/files`),
      token,
    );
    if (
      typeof event.pull_request.changed_files === "number" &&
      files.length < event.pull_request.changed_files
    ) {
      throw new Error(
        `Incomplete PR file list from GitHub API (${files.length} of ${event.pull_request.changed_files}).`,
      );
    }
    changedFiles = pullRequestFilePaths(files);
  } else {
    changedFiles = await gitChangedFiles(base, head);
  }
  const result = await evaluateReviewGate({
    event,
    changedFiles,
    reviewEntries: null,
  });
  if (!result.ok) {
    for (const error of result.errors) console.error(`::error::${error}`);
    if (result.critical?.length)
      console.error(`Critical paths:\n${result.critical.join("\n")}`);
    process.exitCode = 1;
    return;
  }
  if (result.bot) {
    console.log("Review gate passed for an automation bot.");
    return;
  }
  if (result.critical?.length) {
    const [comments, reviews] = await Promise.all([
      githubPages(
        githubApiUrl(`repos/${repo}/issues/${number}/comments`),
        token,
      ),
      githubPages(githubApiUrl(`repos/${repo}/pulls/${number}/reviews`), token),
    ]);
    const verdict = await evaluateReviewGate({
      event,
      changedFiles,
      reviewEntries: [...comments, ...reviews],
      permissionLookup: collaboratorPermissionLookup({ repo, token }),
    });
    if (!verdict.ok) {
      for (const error of verdict.errors) console.error(`::error::${error}`);
      for (const diagnostic of verdict.diagnostics ?? [])
        console.error(`::warning::${diagnostic}.`);
      console.error(
        "A reviewer must post the matching verdict after ci-gate is green.",
      );
      process.exitCode = 1;
      return;
    }
  }
  console.log(
    result.critical?.length
      ? "Critical review verdict accepted."
      : "Non-critical PR passed without review ceremony.",
  );
}

export { collaboratorPermissionLookup, githubPages, main };

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
)
  await main();
