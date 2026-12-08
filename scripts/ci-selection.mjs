import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { browserShards, criticalJourneys } from "./ci-tier3-journeys.mjs";
import {
  postgresScenarioGroups,
  postgresScenarioInputs,
} from "./postgres-scenario-registry.mjs";

const fullInput =
  /(?:^\.github\/|^patches\/|^scripts\/(?:ci-selection(?:\.test)?|ci-critical-browser|ci-tier3-journeys|postgres-scenario-registry)\.mjs$|(?:^|\/)(?:package\.json|[^/]*lock(?:\.[^/]+)?|pnpm-workspace\.yaml|\.npmrc|[^/]*\.config\.[^/]+|tsconfig[^/]*\.json)$)/iu;
const documentation = /^(?:docs\/.*\.md|DESIGN\.md)$/u;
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

const portalHttpTests = [
  "tests/portal-security-headers.test.mjs",
  "tests/rendered-html.test.mjs",
];

const portalIntegrationTests = [
  "tests/multitenant-e2e.test.mjs",
  "tests/platform-invitation-e2e.test.mjs",
  ...portalHttpTests,
  "tests/installer-preimage.test.mjs",
];

// These are the runners' entry points. Reach comes from their source and fixtures.
const runners = {
  integration: [
    "scripts/test-postgres-integration.mjs",
    "scripts/dev-install/test-database-restore.sh",
    // Node preload for the portal-integration preimage step.
    "tests/helpers/operator-input-fixtures.mjs",
    ...portalIntegrationTests,
  ],
  "portal-http": portalHttpTests,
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
    ".storybook/main.ts",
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
    "scripts/dev-install/test_pull_agent.py",
    "scripts/test-docker-stack.sh",
    "scripts/dev-install/startup-preflight.test.mjs",
    "tests/installer-dev-recreatability.test.mjs",
  ],
};
const runnerFiles = new Set(Object.values(runners).flat());
// The Tier 3-only ci.yml jobs that run each runner's lane, by the name the Actions API reports.
export const tier3Jobs = {
  integration: ["PostgreSQL", "Portal integration", "integration-coverage"],
  "portal-http": ["Portal integration"],
  "application-e2e": ["Application E2E", "Platform Operator E2E"],
  "keycloak-identity": ["keycloak-identity"],
  storybook: ["storybook"],
  zammad: ["zammad-compatibility"],
  "dev-install": ["Portal integration"],
};
// Tier 3-only ci.yml jobs that no runner selects, so only a full selection requires them.
export const fullTier3Jobs = {
  builds: ["portal-browser-build", "Build", "Build portal with the installer"],
};
const builtWorkspace = /^((?:services|packages)\/[^/]+)\/dist\/(.+)$/u;
const nonFileToken = /^\/|[*${}]|(?:^|\/)\.\.?\/?$/u;

function sourceImports(contents) {
  const imports = new Set();
  for (const [, reference] of contents.matchAll(
    /^\s*(?:import\s+(?!type\s)(?:[^;]*?\sfrom\s+)?|export\s+(?!type\s)[^;]*?\sfrom\s+)["']([^"']+)["']/gmu,
  ))
    imports.add(reference);
  for (const [, reference] of contents.matchAll(
    /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/gu,
  ))
    imports.add(reference);
  return imports;
}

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
  const sources = new Map();
  const tests = new Set([...tracked].filter((file) => isSelectionTest(file)));
  for (const file of tracked) {
    if (/^(?:packages|services)\/[^/]+\/package\.json$/u.test(file)) {
      owned.set(JSON.parse(read(file)).name, posix.dirname(file));
    }
    if (!fullInput.test(file) && /\.(?:py|rb)$/u.test(file)) {
      const contents = read(file);
      sources.set(file, contents);
      if (isSelectionTest(file, contents)) tests.add(file);
    }
  }
  const dependencies = new Map();
  const runnerInputs = new Map();
  const browserDirectories = new Map();
  for (const file of runnerFiles) {
    if (!tracked.has(file) || !/^playwright\./u.test(file)) continue;
    const directory = /\btestDir:\s*["']\.\/([^"']+)["']/u.exec(
      read(file),
    )?.[1];
    if (directory) browserDirectories.set(file, directory);
  }
  const browserSources = [...new Set(browserDirectories.values())];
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
    const runner = runnerFiles.has(file);
    const terminal = fullInput.test(file);
    const dockerfile = /(?:^|\/)Dockerfile(?:\.|$)/u.test(file);
    const source =
      /\.(?:[cm]?[jt]sx?|py|rb|sh|css|[jt]oml|json|ya?ml|hcl)$/u.test(file);
    if ((terminal && !runner) || (!source && !dockerfile)) continue;

    // A runner declaration can seed a lane without passing reach to other lanes.
    const entryInputs = new Set();
    const addDirectory = (
      directory,
      include = (input) => !tests.has(input),
    ) => {
      for (const input of directories.get(directory) ?? [])
        if (include(input)) entryInputs.add(input);
    };
    const edges = terminal ? entryInputs : new Set();
    if (!terminal) dependencies.set(file, edges);
    if (runner) runnerInputs.set(file, entryInputs);
    let contents = sources.get(file) ?? read(file);
    const workflow = file.startsWith(".github/workflows/");
    if (workflow) {
      const scripts = tracked.has("package.json")
        ? JSON.parse(read("package.json")).scripts
        : {};
      contents = [
        ...contents.matchAll(
          /^([ ]+)(?:- )?run: +([^\r\n]+)(?:\r?\n((?:\1 +[^\r\n]+\r?\n)*))?/gmu,
        ),
      ]
        .map(([, , command, block]) => {
          const script = /^pnpm run (\S+)$/u.exec(command)?.[1];
          if (script) return scripts?.[script] ?? command;
          return /^[|>]/u.test(command) ? block : command;
        })
        .join("\n");
    }
    const tokens = new Set(contents.match(/[@.\w/\-[\]*${}]+/gu));
    const testDir = browserDirectories.get(file);
    if (file === ".storybook/main.ts") {
      for (const [, root] of contents.matchAll(
        /["']([^"'*]+)\/\*\*\/\*\.stories\./gu,
      ))
        addDirectory(posix.join(".storybook", root), (input) =>
          /\.stories\.[cm]?[jt]sx?$/u.test(input),
        );
    }
    if (
      portalIntegrationTests.includes(file) ||
      (testDir && /\bvinext\/dist\/cli\.js start\b/u.test(contents))
    ) {
      addDirectory("app", () => true);
      addDirectory("public", () => true);
      addDirectory("worker");
      addDirectory("build");
      addDirectory("drizzle", () => true);
      for (const config of [
        "hosting.json",
        "wrangler.jsonc",
        "wrangler.toml",
        "wrangler.json",
      ]) {
        if (tracked.has(config)) entryInputs.add(config);
      }
    }
    if (file === "scripts/dev-install/container-stack.mjs") {
      // render() packages every Compose bind-mounted file and directory into dev-assets.
      for (const composeFile of ["compose.yaml", "compose.full.yaml"]) {
        if (!tracked.has(composeFile)) continue;
        const composeSource = sources.get(composeFile) ?? read(composeFile);
        for (const match of composeSource.matchAll(
          /^\s*(?:-\s+\.\/([^:\s]+):|source:\s*(?:\$\{[^}:]+:-)?\.\/([^}\s]+)\}?\s*$)/gmu,
        )) {
          const target = (match[1] ?? match[2]).replace(/\/$/u, "");
          if (tracked.has(target)) edges.add(target);
          for (const input of directories.get(target) ?? []) edges.add(input);
        }
      }
    }
    if (testDir) {
      const namedSpecs = contents.includes("testMatch:") ? tokens : null;
      addDirectory(
        testDir,
        (file) =>
          /\.spec\.[cm]?[jt]sx?$/u.test(file) &&
          (!namedSpecs || namedSpecs.has(posix.basename(file))),
      );
    }
    if (
      browserSources.some((directory) => file.startsWith(`${directory}/`)) ||
      (tests.has(file) && file.endsWith("-browser.mjs"))
    ) {
      for (const [, , path] of contents.matchAll(
        /(["'\x60])(\/(?:[\w-]+(?:\/[\w-]+)*\/?)?)(?:[?#][^"'\x60\s*${}]*)?\1/gu,
      )) {
        const entries =
          path === "/"
            ? ["page.tsx", "layout.tsx", "not-found.tsx"]
            : ["route.ts", "page.tsx", "layout.tsx"];
        for (const entry of entries) {
          const route = posix.join("app", path, entry);
          if (tracked.has(route)) edges.add(route);
        }
      }
    }
    const imports = sourceImports(contents);
    // Node resolves literal --import arguments from the child process's cwd.
    const preloads = new Set();
    for (const [, reference] of contents.matchAll(
      /["']--import(?:["']\s*,\s*["']|=)(\.\/[\w./-]+)["']/gu,
    ))
      preloads.add(reference);
    const commands = new Set();
    if (runner) {
      // Runner fixtures can start workspace executables through nested helpers.
      const runtimeFiles = new Set([file]);
      for (const runtimeFile of runtimeFiles) {
        const source = runtimeFile === file ? contents : read(runtimeFile);
        for (const reference of sourceImports(source)) {
          const fixture = posix.join(posix.dirname(runtimeFile), reference);
          if (
            /^tests\/(?:fixtures|helpers|support)\//u.test(fixture) &&
            tracked.has(fixture)
          )
            runtimeFiles.add(fixture);
        }
        for (const [, workspace] of source.matchAll(
          /\b((?:services|packages)\/[\w-]+)\/dist\/[\w./-]+/gu,
        ))
          entryInputs.add(workspace);
        for (const [, directory] of source.matchAll(
          /\bmount\(["']([^"']+)["']/gu,
        ))
          addDirectory(directory);
      }
      for (const [, reference] of contents.matchAll(
        /(?:\b(?:ruby|python3?|bash)\s+|--test(?:\s+|["'],\s*))["']?([.\w/-]+\.[\w.]+)/gu,
      ))
        commands.add(reference);
      for (const [, directory] of contents.matchAll(
        /-chdir=([.\w/-]+) test\b/gu,
      )) {
        addDirectory(directory);
        addDirectory(`${directory}/tests`, (input) =>
          /\.tftest\.(?:hcl|json)$/u.test(input),
        );
      }
      if (dockerfile) {
        for (const [, source, target] of contents.matchAll(
          /^COPY (?:--\S+ )*(\S+) (\S+)\r?$/gmu,
        )) {
          if (commands.has(target)) commands.add(source);
          if (source.endsWith("/") && target.endsWith("/")) {
            addDirectory(source.slice(0, -1));
            for (const token of tokens) {
              if (!token.startsWith(target)) continue;
              const input = source + token.slice(target.length);
              if (tests.has(input)) entryInputs.add(input);
            }
          }
        }
      }
    }
    // The visual spec delegates each browser journey to a child Node process.
    if (
      tests.has(file) &&
      contents.includes("spawn(process.execPath, [script]")
    ) {
      for (const token of tokens)
        if (token.endsWith("-browser.mjs")) imports.add(token);
    }
    // The native compatibility harness loads these scripts before executing them in Rails.
    if (tests.has(file) && contents.includes("...railsIntegrationRunner")) {
      for (const [, reference] of contents.matchAll(
        /\breadFile\(join\(process\.cwd\(\), ["'](tests\/[^"']+\.rb)["']/gu,
      ))
        imports.add(reference);
    }
    for (const token of tokens) {
      if (nonFileToken.test(token) || !/\w/u.test(token)) continue;
      const workspace = /^(?<name>@[^/]+\/[^/]+)/u.exec(token)?.groups.name;
      if (owned.has(workspace)) edges.add(owned.get(workspace));
      if (!token.includes("/") && !token.includes(".")) continue;
      const local = posix.join(posix.dirname(file), token);
      const path =
        token.startsWith("@/") ||
        (token.startsWith("./") && (workflow || preloads.has(token)))
          ? token.slice(2)
          : token;
      if (runner && !dockerfile && token.endsWith("/")) {
        for (const directory of new Set([local, path]))
          addDirectory(directory.replace(/\/$/u, ""));
      }
      for (const reference of [local, path]) {
        const built = builtWorkspace.exec(reference);
        let source = reference;
        if (built) {
          const [, workspace, output] = built;
          source = /^(?:services|packages)\/[^/]+\/src\//u.test(output)
            ? output
            : `${workspace}/src/${output}`;
          if (imports.has(token)) edges.add(workspace);
        }
        for (const candidate of new Set([
          reference,
          source,
          source.replace(/\.[cm]?js$/u, ".ts"),
        ])) {
          for (const extension of moduleExtensions) {
            const target = candidate + extension;
            if (!tracked.has(target)) continue;
            if (!tests.has(target) || imports.has(token)) edges.add(target);
            if (tests.has(target) && commands.has(token))
              entryInputs.add(target);
          }
        }
      }
    }
  }
  return { dependencies, runnerInputs, owned, tests };
}

function reach(seeds, tracked, { dependencies, owned, tests }) {
  const reached = new Set(seeds);
  const directories = new Set(owned.values());
  for (const file of reached) {
    for (const dependency of dependencies.get(file) ?? [])
      reached.add(dependency);
    if (directories.has(file)) {
      for (const input of tracked)
        if (input.startsWith(`${file}/`) && !tests.has(input))
          reached.add(input);
    }
  }
  return reached;
}

function postgresShards(scenarios) {
  // The four full-run waves were balanced from timings. Combine them in pairs
  // and keep migration history with the direct-identity scenario that needs it.
  const waves = [0, 2].map((offset) =>
    [postgresScenarioGroups[offset], postgresScenarioGroups[offset + 1]]
      .flat()
      .filter((name) => scenarios.has(name)),
  );
  const include = waves
    .filter((wave) => wave.length > 0)
    .map((wave, index) => ({ scenarios: wave, smoke: index === 0 }));
  return {
    include: include.length ? include : [{ scenarios: [], smoke: true }],
  };
}

function tier3Plan(journeys, scenarios, lanes, full = false) {
  const browser = { include: browserShards(journeys) };
  const suites = full
    ? { ...tier3Jobs, ...fullTier3Jobs }
    : Object.fromEntries(
        Object.entries(tier3Jobs).filter(([lane]) => lanes[lane]),
      );
  return { suites, browser, postgres: postgresShards(scenarios) };
}

function fullSelection(reason) {
  return {
    full: true,
    checks: true,
    lanes: {},
    reason,
    tier3: tier3Plan(
      Object.keys(criticalJourneys),
      new Set(Object.keys(postgresScenarioInputs)),
      {},
      true,
    ),
  };
}

function affectedJourneys(file, jobInputs) {
  const identityInput =
    /^(?:app\/fonts\/|public\/|infra\/docker\/full\/keycloak\/|Dockerfile\.foundation-keycloak$|tests\/(?:e2e\/keycloak-signin\.spec|hosted-keycloak-identity))/u.test(
      file,
    ) || jobInputs.get("keycloak-identity").has(file);
  const explicitlyMapped = Object.values(criticalJourneys).some(({ inputs }) =>
    inputs?.test(file),
  );
  const sharedPortal =
    /^(?:app\/globals\.css$|app\/(?:app\/|platform\/|layout\.|design-system\/)|lib\/i18n\/|worker\/|build\/)/u.test(
      file,
    );
  const sharedBrowser =
    !explicitlyMapped &&
    (/^(?:app\/|tests\/(?:e2e|helpers|support)\/|lib\/|public\/)/u.test(file) ||
      jobInputs.get("application-e2e").has(file));
  return Object.entries(criticalJourneys)
    .filter(([, { suite, inputs }]) =>
      suite === "identity"
        ? identityInput
        : sharedPortal || sharedBrowser || inputs.test(file),
    )
    .map(([id]) => id);
}

export function planChangedFiles(changes, tracked, cwd = process.cwd()) {
  try {
    for (const { status, file } of changes) {
      // Added, deleted and renamed paths also run every path-name guard.
      if (
        fullInput.test(file) ||
        status !== "M" ||
        file === "scripts/test-postgres-integration.mjs" ||
        /^services\/[^/]+\/migrations\//u.test(file)
      ) {
        return fullSelection(`shared or structural input changed (${file})`);
      }
    }
    const graph = dependencyGraph(tracked, cwd);
    const jobInputs = new Map(
      Object.entries(runners).map(([job, seeds]) => {
        const inputs = seeds.flatMap((seed) => [
          seed,
          ...(graph.runnerInputs.get(seed) ?? []),
        ]);
        return [job, reach(inputs, tracked, graph)];
      }),
    );
    const checkInputs = reach(graph.tests, tracked, graph);
    const scenarioInputs = Object.entries(postgresScenarioInputs).map(
      ([name, roots]) => [name, reach(roots, tracked, graph)],
    );
    const postgresSource = reach(
      ["scripts/test-postgres-integration.mjs"],
      tracked,
      graph,
    );
    const files = changes.map(({ file }) => file);
    const journeys = new Set();
    const scenarios = new Set();

    for (const file of files) {
      if (documentation.test(file)) continue;
      const tags = affectedJourneys(file, jobInputs);
      const affected = scenarioInputs.filter(([, inputs]) => inputs.has(file));
      if (
        !affected.length &&
        !checkInputs.has(file) &&
        ![...jobInputs.values()].some((inputs) => inputs.has(file))
      ) {
        return fullSelection(`unmapped input (${file})`);
      }
      for (const id of tags) journeys.add(id);
      for (const [name] of affected) scenarios.add(name);
      // Shared SQL assertions use inline fixtures and service executables.
      if (
        postgresSource.has(file) &&
        (!affected.length || /^(?:packages|services)\//u.test(file))
      ) {
        scenarios.add("sharedCore");
      }
    }
    if (scenarios.has("metaDirectIdentity")) scenarios.add("migrations");
    const selects = (inputs) => files.some((file) => inputs.has(file));
    const lanes = Object.fromEntries(
      [...jobInputs].map(([job, inputs]) => [job, selects(inputs)]),
    );
    return {
      full: false,
      checks:
        files.some((file) => !documentation.test(file)) || selects(checkInputs),
      lanes,
      tier3: tier3Plan(journeys, scenarios, lanes),
      reason: "verified diff and dependency graph",
    };
  } catch (error) {
    return fullSelection(
      `selection unavailable (${error.code ?? error.message})`,
    );
  }
}

export function planSelection(event, base, cwd = process.cwd()) {
  if (event !== "pull_request") return fullSelection(`full suite for ${event}`);
  try {
    const { changes, tracked } = readPrDiff(cwd, base);
    return planChangedFiles(changes, tracked, cwd);
  } catch (error) {
    return fullSelection(
      `selection unavailable (${error.code ?? error.message})`,
    );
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
    tier3: JSON.stringify(plan.tier3),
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
