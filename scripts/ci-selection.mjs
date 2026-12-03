import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fullInput =
  /(?:^\.github\/|^patches\/|^tests\/(?:fixtures|helpers|support)\/|(?:^|\/)(?:package\.json|[^/]*lock(?:\.[^/]+)?|pnpm-workspace\.yaml|\.npmrc|[^/]*\.config\.[^/]+|tsconfig[^/]*\.json)$)/iu;
const documentation = /^docs\/.*\.md$/u;
const moduleExtensions = [
  "",
  ".js",
  ".mjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".json",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

export function isSelectionTest(file, source = "") {
  return (
    /\.(?:test|spec|tftest)\.[^/]+$|Test\.java$|(?:^|\/)(?:test[-_][^/]+|[^/]+[-_]test)\.(?:py|rb|sh)$|\.bats$/u.test(
      file,
    ) ||
    /^tests\/.*(?:-postgres(?:-check)?\.mjs|-real-schema-check\.mjs|(?:-native|-integration|-scenario|_spec)\.rb|-browser\.mjs)$/u.test(
      file,
    ) ||
    /^scripts\/test-postgres-integration\.mjs$/u.test(file) ||
    /\bunittest\.TestCase\b|\bfrom unittest import .*\bTestCase\b|\b(?:(?:MiniTest|Minitest)::(?:Test|Spec)|Test::Unit::TestCase)\b|\brequire\s+["'](?:minitest\/autorun|test\/unit)["']/u.test(
      source,
    )
  );
}

// These are the runners' entry points. Reach comes from their source and fixtures.
const runners = {
  integration: [
    "scripts/test-postgres-integration.mjs",
    "scripts/dev-install/test-database-restore.sh",
  ],
  "application-e2e": [
    "playwright.application.config.ts",
    "scripts/run-application-e2e.mjs",
    "tests/hosted-platform-operator.mjs",
  ],
  "keycloak-identity": [
    "playwright.identity.config.ts",
    "tests/hosted-keycloak-identity.mjs",
    "Dockerfile.foundation-keycloak",
  ],
  storybook: [
    "playwright.storybook.config.ts",
    "scripts/storybook-visual-regression.mjs",
    "tests/storybook-static-contract.test.mjs",
  ],
  zammad: [
    ".github/workflows/zammad-compatibility.yml",
    "infra/docker/Dockerfile.zammad",
  ],
  infra: ["scripts/validate-infra.sh"],
  "dev-install": [
    "scripts/dev-install/test_container_install.py",
    "scripts/dev-install/test-container-sandbox.mjs",
    "scripts/dev-install/test_dryrun.py",
  ],
};

export function readPrDiff(cwd, base) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const parents = git("rev-list", "--parents", "-1", "HEAD").trim().split(" ");
  if (
    parents.length !== 3 ||
    !base ||
    git("rev-parse", "--verify", `${base}^{commit}`).trim() !== parents[1]
  ) {
    throw new Error("PR merge base unavailable");
  }
  const fields = git(
    "diff",
    "--name-status",
    "--no-ext-diff",
    "--no-renames",
    "-z",
    parents[1],
    "HEAD",
    "--",
  ).split("\0");
  if (fields.pop() !== "" || !fields.length || fields.length % 2)
    throw new Error("PR diff unavailable");
  const changes = [];
  for (let i = 0; i < fields.length; i += 2)
    changes.push({ status: fields[i], file: fields[i + 1] });
  return {
    changes,
    tracked: new Set(git("ls-files", "-z").split("\0").filter(Boolean)),
  };
}

function dependencyGraph(tracked, cwd) {
  const read = (file) => {
    const path = join(cwd, file);
    if (!lstatSync(path).isFile())
      throw new Error(`non-file dependency (${file})`);
    return readFileSync(path, "utf8");
  };
  const owned = new Map();
  for (const file of tracked) {
    if (/^(?:packages|services)\/[^/]+\/package\.json$/u.test(file)) {
      owned.set(JSON.parse(read(file)).name, posix.dirname(file));
    }
  }
  const dependencies = new Map();
  const tests = new Set([...tracked].filter((file) => isSelectionTest(file)));
  const directories = new Map();
  for (const file of tracked) {
    for (
      let directory = posix.dirname(file);
      directory !== ".";
      directory = posix.dirname(directory)
    ) {
      if (!directories.has(directory)) directories.set(directory, []);
      directories.get(directory).push(file);
    }
  }
  for (const file of tracked) {
    if (
      !/\.(?:[cm]?[jt]sx?|py|rb|sh|css|[jt]oml|json|ya?ml|hcl)$|(?:^|\/)Dockerfile(?:\.|$)/u.test(
        file,
      )
    )
      continue;
    const edges = new Set();
    dependencies.set(file, edges);
    const contents = read(file);
    if (/\.(?:py|rb)$/u.test(file) && isSelectionTest(file, contents))
      tests.add(file);
    const tokens = new Set(contents.match(/[@.\w/\-[\]]+/gu));
    const testDir = /\btestDir:\s*["']\.\/([^"']+)["']/u.exec(contents)?.[1];
    if (testDir) {
      for (const candidate of tracked) {
        if (
          candidate.startsWith(`${testDir}/`) &&
          /\.spec\.[cm]?[jt]sx?$/u.test(candidate) &&
          (!contents.includes("testMatch:") ||
            tokens.has(posix.basename(candidate)))
        )
          edges.add(candidate);
      }
    }
    for (const token of tokens) {
      const workspace = /^(?<name>@[^/]+\/[^/]+)/u.exec(token)?.groups.name;
      if (owned.has(workspace)) edges.add(owned.get(workspace));
      if (!token.includes("/") && !token.includes(".")) continue;
      const local = posix.join(posix.dirname(file), token);
      const path = token.startsWith("@/") ? token.slice(2) : token;
      if (token.endsWith("/") && !token.startsWith("/")) {
        for (const input of directories.get(path.slice(0, -1)) ?? [])
          edges.add(input);
      }
      if (path.startsWith("/")) {
        for (const entry of ["route.ts", "page.tsx", "layout.tsx"]) {
          const route = posix.join("app", path, entry);
          if (tracked.has(route)) edges.add(route);
        }
      }
      for (const reference of [local, path]) {
        const source = reference.replace(
          /^((?:services|packages)\/[^/]+)\/dist\//u,
          "$1/src/",
        );
        for (const candidate of new Set([
          reference,
          source,
          source.replace(/\.[cm]?js$/u, ".ts"),
        ])) {
          for (const extension of moduleExtensions) {
            const target = candidate + extension;
            if (tracked.has(target)) edges.add(target);
          }
        }
      }
    }
  }
  return { dependencies, owned, tests };
}

function reach(seeds, dependencies, owned, tracked) {
  const reached = new Set(seeds);
  const directories = new Set(owned.values());
  for (const file of reached) {
    for (const dependency of dependencies.get(file) ?? [])
      reached.add(dependency);
    if (directories.has(file)) {
      for (const input of tracked)
        if (input.startsWith(`${file}/`)) reached.add(input);
    }
  }
  return reached;
}

export function planSelection(event, base, cwd = process.cwd()) {
  const full = (reason) => ({ full: true, checks: true, lanes: {}, reason });
  if (event !== "pull_request") return full(`full suite for ${event}`);
  try {
    const { changes, tracked } = readPrDiff(cwd, base);
    for (const { status, file } of changes) {
      if (
        fullInput.test(file) ||
        (status !== "M" && !(status === "A" && documentation.test(file)))
      ) {
        return full(`shared or structural input changed (${file})`);
      }
    }
    const { dependencies, owned, tests } = dependencyGraph(tracked, cwd);
    const jobInputs = Object.fromEntries(
      Object.entries(runners).map(([job, seeds]) => [
        job,
        reach(seeds, dependencies, owned, tracked),
      ]),
    );
    const checkInputs = reach(tests, dependencies, owned, tracked);
    const files = changes.map(({ file }) => file);
    const selects = (inputs) => files.some((file) => inputs.has(file));
    const unmapped = files.find(
      (file) =>
        !documentation.test(file) &&
        !checkInputs.has(file) &&
        !Object.values(jobInputs).some((inputs) => inputs.has(file)),
    );
    if (unmapped) return full(`unmapped input (${unmapped})`);
    return {
      full: false,
      checks:
        files.some((file) => !documentation.test(file)) || selects(checkInputs),
      lanes: Object.fromEntries(
        Object.entries(jobInputs).map(([job, inputs]) => [
          job,
          selects(inputs),
        ]),
      ),
      reason: "verified diff and dependency graph",
    };
  } catch (error) {
    return full(`selection unavailable (${error.code ?? error.message})`);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const plan = planSelection(process.env.GITHUB_EVENT_NAME, process.env.BASE);
  const reason = plan.reason.replace(/[\r\n]/gu, " ");
  const output = {
    full: plan.full,
    checks: plan.checks,
    reason,
    ...plan.lanes,
  };
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(output)
      .map((entry) => entry.join("="))
      .join("\n") + "\n",
  );
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Test selection: ${reason}.\n`,
  );
}
