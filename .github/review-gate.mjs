import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const VERDICT_PATTERN =
  /\bVERDICT:\s*GO\s*\(([0-9a-f]{7}|[0-9a-f]{8}|[0-9a-f]{40})\)/giu;
const BOT_PATTERN = /\[bot\]$/u;
const TRUSTED_AUTHOR_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);
const MAX_PAGINATION_PAGES = 50;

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
  if (!Array.isArray(entries) || !/^[0-9a-f]{40}$/iu.test(headSha ?? ""))
    return false;
  const accepted = acceptedVerdictShas(headSha);
  return entries.some((entry) => {
    if (!isActiveVerdictEntry(entry) || !isTrustedAuthor(entry)) return false;
    return hasVerdictForSha(entry.body, accepted);
  });
}

function acceptedVerdictShas(headSha) {
  return new Set([
    headSha.slice(0, 7).toLowerCase(),
    headSha.slice(0, 8).toLowerCase(),
    headSha.toLowerCase(),
  ]);
}

function isTrustedAuthor(entry) {
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(
    typeof entry?.author_association === "string"
      ? entry.author_association.toUpperCase()
      : "",
  );
}

function isActiveVerdictEntry(entry) {
  return (
    entry &&
    typeof entry === "object" &&
    entry.state !== "DISMISSED" &&
    entry.state !== "PENDING" &&
    typeof entry.body === "string"
  );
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
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`);
  return response.json();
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
        `Critical PR requires VERDICT: GO (${headSha.slice(0, 7)}) for the current HEAD SHA.`,
      ],
      diagnostics: verdict.matchingVerdictFound ? verdict.reasons : [],
      critical,
    };
  }
  return { ok: true, critical };
}

async function main() {
  let event = await eventContext();
  if (event.pull_request == null)
    throw new Error("review-gate only runs for pull_request events.");
  const repo = process.env.GITHUB_REPOSITORY;
  const number = event.pull_request.number;
  const token = process.env.GITHUB_TOKEN;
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
  try {
    changedFiles = await gitChangedFiles(base, head);
  } catch (error) {
    if (!repo || !number) throw error;
    const files = await githubPages(
      githubApiUrl(`repos/${repo}/pulls/${number}/files`),
      process.env.GITHUB_TOKEN,
    );
    changedFiles = files.map((file) => file.filename);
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
