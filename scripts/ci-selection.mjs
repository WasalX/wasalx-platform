import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  isAbsolute,
  join,
  matchesGlob,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { pathToFileURL } from "node:url";

const fullInput =
  /(?:^\.github\/|^patches\/|^scripts\/(?:ci-selection(?:\.test)?|check-changed)\.mjs$|(?:^|\/)(?:package\.json|[^/]*lock(?:\.[^/]+)?|pnpm-workspace\.yaml|\.npmrc|[^/]*\.config\.[^/]+|tsconfig[^/]*\.json)$)/iu;
const documentation = /^docs\/.*\.md$/u;
const pureTypeScriptFile = /\.(?:[cm]?ts|tsx)$/u;
const rubyOrZammadFile = /\.rb$|(?:^|\/)test-unit\.mjs$|zammad|ruby/iu;
// These inputs have dedicated Tier 1 lanes. Keep them out of the generic
// graph fallback so a migration or DEV harness edit does not silently promote
// an otherwise narrow PR to the full suite.
const devInstallPath = /^scripts\/dev-install\//u;
const postgresMigrationPath = /^services\/[^/]+\/migrations\//u;
const controlApiDatabasePath = /^services\/control-api\/src\//u;
// The shared core package is imported by the database-backed control API. A
// core runtime edit can change persistence or tenant-boundary behavior even
// when its filename has no database hint, so PostgreSQL coverage stays
// fail-closed for the whole package.
const coreDatabasePath = /^packages\/core\/src\//u;
const devInstallConfigPath =
  /^(?:scripts\/test-docker-stack\.sh|tests\/installer-dev-recreatability\.test\.mjs|scripts\/dev-install\/|infra\/docker\/|compose(?:\.[^/]+)?|\.env(?:\.[^/]+)?|Dockerfile(?:\.[^/]+)?$|services\/[^/]+\/migrations\/)/u;
// Migrations seed the tenants used by sharedCore, whose rows are swept by
// tenantIsolation. Each serial scenario requires all earlier fixtures.
const postgresFixtures = ["migrations", "sharedCore", "tenantIsolation"];
const postgresCoreScenarios = [
  ...postgresFixtures,
  "nativeRouting",
  "nativeMembership",
];
// Select the registered parent for test helpers and provider sources
// even when no migration or control API database file changed.
const directPostgresScenarios = [
  ["services/connector-worker/src/tiktok-inbound.ts", "tenantIsolation"],
  ["services/connector-worker/src/tiktok-reply.ts", "tenantIsolation"],
  ["tests/direct-keep-open-postgres.mjs", "sharedCore"],
  ["tests/meta-number-release-postgres.mjs", "metaNumberRelease"],
  ["tests/meta-primary-delivery-postgres.mjs", "metaNumberRelease"],
  ["tests/meta-social-setup-postgres.mjs", "messagingProvisioning"],
  ["tests/platform-settings-postgres.mjs", "platformSettings"],
  ["tests/platform-status-postgres.mjs", "platformStatus"],
  ["tests/tenant-isolation-postgres.mjs", "tenantIsolation"],
  ["tests/tiktok-reply-postgres.mjs", "tenantIsolation"],
  ["tests/workspace-closure-postgres.mjs", "workspaceClosure"],
  ["tests/access-requests-postgres.mjs", "accessRequests"],
  ["tests/workspace-provider-rollback-postgres.mjs", "sharedCore"],
  ["services/workspace-provider/src/migrate.ts", "sharedCore"],
  ["services/workspace-provider/src/repository.ts", "sharedCore"],
  ["services/workspace-provider/src/service.ts", "sharedCore"],
];
const postgresScenarioHints = [
  [/routing/iu, ["nativeRouting", "clientRouting"]],
  [/membership/iu, ["nativeMembership"]],
  [/billing|cost/iu, ["billing", "metaCostStatements"]],
  [/notification/iu, ["notifications"]],
  [/developer/iu, ["developerAccess"]],
  [/product.?release/iu, ["productReleases"]],
  [/privacy|retention|deletion/iu, ["privacyTargetLookup", "metaDeletion"]],
];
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
    ".github/actions/ci-pnpm/action.yml",
    ".github/actions/zammad-compat-image/action.yml",
    "tests/helpers/operator-input-fixtures.mjs",
    "scripts/ci-browser-evidence.py",
    "scripts/release/installer-mirror-images.py",
    "release/installer-images.json",
    "infra/docker/Dockerfile.zammad",
    "compose.full.yaml",
    "scripts/release/image_registry_retry.py",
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
// Compose, Helm and Docker inputs name whole workspaces, but these lanes compile
// and run only the workspaces whose built output their runners start.
const builtOnlyLanes = new Set(["infra", "dev-install"]);
const productModule =
  /^(?:app|lib|worker|((?:services|packages)\/[^/]+)\/src)\/.+\.[cm]?[jt]sx?$/u;
// Added and deleted paths may use the graph only when they are documentation,
// product modules or tests. ci-selection.test.mjs pins every tests/helpers file.
const graphedPath =
  /^docs\/.*\.md$|^(?:(?:app|lib|worker)|(?:services|packages)\/[^/]+\/src)\/.+\.(?:[cm]?[jt]sx?|css)$|^tests\/(?!helpers\/).+\.[cm]?[jt]sx?$/u;
const builtWorkspace = /^((?:services|packages)\/[^/]+)\/dist\/(.+)$/u;
const nonFileToken = /^\/|[*${}]|(?:^|\/)\.\.?\/?$/u;

const isTokenChar = new Uint8Array(128);
for (const ch of "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_@./-[]*${}") {
  isTokenChar[ch.charCodeAt(0)] = 1;
}

function extractTokens(
  contents,
  validBasenames,
  validAfterDot,
  validLast2,
  maxBasenameLen,
  keepLeadingSlash,
  keepTrailingSlash,
) {
  const tokens = new Set();
  const len = contents.length;
  let pos = 0;
  while ((pos = contents.indexOf("/", pos)) !== -1) {
    let start = pos;
    let invalid = false;
    while (start > 0) {
      const c = contents.charCodeAt(start - 1);
      if (c >= 128 || !isTokenChar[c]) break;
      if (c === 42 || c === 36 || c === 123 || c === 125) invalid = true;
      start--;
    }
    let lastSlash = pos;
    let end = pos + 1;
    while (end < len) {
      const c = contents.charCodeAt(end);
      if (c >= 128 || !isTokenChar[c]) break;
      if (c === 47) lastSlash = end;
      else if (c === 42 || c === 36 || c === 123 || c === 125) invalid = true;
      end++;
    }
    if (
      !invalid &&
      end - start > 1 &&
      (keepLeadingSlash || contents.charCodeAt(start) !== 47)
    ) {
      const firstChar = contents.charCodeAt(start);
      const trailingSlash = lastSlash === end - 1;
      if (
        keepLeadingSlash ||
        firstChar === 64 ||
        (keepTrailingSlash && trailingSlash) ||
        (!trailingSlash &&
          end - lastSlash - 1 <= maxBasenameLen &&
          (end - lastSlash - 1 === 1 ||
            validLast2[
              (contents.charCodeAt(end - 2) << 8) | contents.charCodeAt(end - 1)
            ]) &&
          validBasenames.has(contents.slice(lastSlash + 1, end)))
      ) {
        tokens.add(contents.slice(start, end));
      }
    }
    pos = end;
  }
  pos = 0;
  while ((pos = contents.indexOf(".", pos)) !== -1) {
    const c1 = pos + 1 < len ? contents.charCodeAt(pos + 1) : 0;
    const t1 = c1 < 128 && isTokenChar[c1] ? c1 : 0;
    const c2 = t1 && pos + 2 < len ? contents.charCodeAt(pos + 2) : 0;
    const t2 = c2 < 128 && isTokenChar[c2] ? c2 : 0;
    if (!validAfterDot[(t1 << 8) | t2]) {
      pos += 1;
      continue;
    }
    let hasSlash = false;
    let start = pos;
    while (start > 0) {
      const c = contents.charCodeAt(start - 1);
      if (c >= 128 || !isTokenChar[c]) break;
      if (c === 47) {
        hasSlash = true;
        break;
      }
      start--;
    }
    let end = pos + 1;
    while (end < len) {
      const c = contents.charCodeAt(end);
      if (c >= 128 || !isTokenChar[c]) break;
      if (c === 47) hasSlash = true;
      end++;
    }
    const tokLen = end - start;
    if (
      !hasSlash &&
      tokLen > 1 &&
      tokLen <= maxBasenameLen &&
      validLast2[
        (contents.charCodeAt(end - 2) << 8) | contents.charCodeAt(end - 1)
      ]
    ) {
      const tok = contents.slice(start, end);
      if (validBasenames.has(tok)) tokens.add(tok);
    }
    pos = end;
  }
  return tokens;
}

const staticImportPattern =
  /^[ \t]*(?:import\s+(?!type\s)(?:[^;]*?\sfrom\s+)?|export\s+(?:\*|\{)[^;]*?\sfrom\s+)["']([^"']+)["']/gmu;
const dynamicImportPattern = /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/gu;
// The script can be followed by its own arguments, such as a phase and locale.
const journeyLaunch =
  /\bspawn\(\s*process\.execPath\s*,\s*\[\s*script\s*[,\]]/u;

function sourceImports(contents) {
  const imports = new Set();
  if (contents.includes("import") || contents.includes("from")) {
    staticImportPattern.lastIndex = 0;
    let match;
    while ((match = staticImportPattern.exec(contents)) !== null) {
      imports.add(match[1]);
    }
  }
  if (contents.includes("require(") || contents.includes("import(")) {
    dynamicImportPattern.lastIndex = 0;
    let match;
    while ((match = dynamicImportPattern.exec(contents)) !== null) {
      imports.add(match[1]);
    }
  }
  return imports;
}

export function readPrDiff(cwd, base) {
  if (!base) throw new Error("PR merge base unavailable");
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

// Deleted paths stay in the graph without contents, so a remaining reference or
// directory input still selects the lanes that used them.
function dependencyGraph(present, cwd, deleted = new Set()) {
  const tracked = new Set([...present, ...deleted]);
  const read = (file) => {
    if (deleted.has(file)) return "";
    const path = join(cwd, file);
    const mode = lstatSync(path);
    if (mode.isSymbolicLink()) {
      const target = realpathSync(path);
      const within = relative(resolve(cwd), target);
      if (
        !statSync(path).isFile() ||
        !within ||
        within === ".." ||
        within.startsWith(".." + sep) ||
        isAbsolute(within)
      )
        throw new Error(`non-file dependency (${file})`);
    } else if (!mode.isFile()) {
      throw new Error(`non-file dependency (${file})`);
    }
    return readFileSync(path, "utf8");
  };
  const owned = new Map();
  const workspaceDependencies = new Map();
  const sources = new Map();
  const tests = new Set([...tracked].filter((file) => isSelectionTest(file)));
  for (const file of tracked) {
    if (/^(?:packages|services)\/[^/]+\/package\.json$/u.test(file)) {
      const manifest = JSON.parse(read(file));
      owned.set(manifest.name, posix.dirname(file));
      workspaceDependencies.set(
        posix.dirname(file),
        Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }),
      );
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
  const trackedLookup = new Map();
  const validBasenames = new Set();
  const validAfterDot = new Uint8Array(65536);
  const validLast2 = new Uint8Array(65536);
  let maxBasenameLen = 0;
  const addLookup = (key, target) => {
    let list = trackedLookup.get(key);
    if (!list) {
      list = [];
      trackedLookup.set(key, list);
    }
    if (!list.includes(target)) list.push(target);
    const slash = key.lastIndexOf("/");
    const base = slash === -1 ? key : key.slice(slash + 1);
    if (!validBasenames.has(base)) {
      validBasenames.add(base);
      if (base.length > maxBasenameLen) maxBasenameLen = base.length;
      if (base.length >= 2) {
        const l1 = base.charCodeAt(base.length - 2);
        const l2 = base.charCodeAt(base.length - 1);
        if (l1 < 128 && l2 < 128) validLast2[(l1 << 8) | l2] = 1;
      }
      for (let p = base.indexOf("."); p !== -1; p = base.indexOf(".", p + 1)) {
        const c1 = p + 1 < base.length ? base.charCodeAt(p + 1) : 0;
        const c2 = p + 2 < base.length ? base.charCodeAt(p + 2) : 0;
        if (c1 < 128 && c2 < 128) validAfterDot[(c1 << 8) | c2] = 1;
      }
    }
  };
  for (const file of tracked) {
    addLookup(file, file);
    for (const extension of moduleExtensions) {
      if (extension && file.endsWith(extension)) {
        addLookup(file.slice(0, -extension.length), file);
      }
    }
    if (file.endsWith(".ts")) {
      const stem = file.slice(0, -3);
      addLookup(`${stem}.js`, file);
      addLookup(`${stem}.mjs`, file);
      addLookup(`${stem}.cjs`, file);
    }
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
    const workflow = file.startsWith(".github/workflows/");
    const action = /^\.github\/actions\/.+\/action\.ya?ml$/u.test(file);
    const dockerfile = /(?:^|\/)Dockerfile(?:\.|$)/u.test(file);
    const source =
      /\.(?:[cm]?[jt]sx?|py|rb|sh|css|[jt]oml|json|ya?ml|hcl)$/u.test(file);
    if ((terminal && !runner && !action) || (!source && !dockerfile)) continue;

    // A runner declaration can seed a lane without passing reach to other lanes.
    const entryInputs = new Set();
    const addDirectory = (
      directory,
      include = (input) => !tests.has(input),
    ) => {
      for (const input of directories.get(directory) ?? [])
        if (include(input)) entryInputs.add(input);
    };
    const edges = terminal && !action ? entryInputs : new Set();
    if (!terminal || action) dependencies.set(file, edges);
    if (runner) runnerInputs.set(file, entryInputs);
    if (file === "scripts/build-services.mjs") {
      // The shared build compiles workspace projects even when their sources already map to other lanes.
      for (const root of ["packages", "services"])
        for (const input of directories.get(root) ?? []) edges.add(input);
    }
    let contents = sources.get(file) ?? read(file);
    if (workflow || action) {
      for (const [, directory] of contents.matchAll(
        /^ +(?:- +)?uses: *['"]?(\.\/\.github\/actions\/[\w./-]+)(?=['"\s]|$)/gmu,
      )) {
        const candidates = ["action.yml", "action.yaml"].map((name) =>
          posix.join(directory, name),
        );
        const manifest = candidates.find((candidate) => tracked.has(candidate));
        if (!manifest)
          throw new Error(`missing local action manifest (${directory})`);
        edges.add(manifest);
      }
      if (action) {
        for (const [, args] of contents.matchAll(/\bhashFiles\(([^}]*)\)/gu)) {
          for (const [, path] of args.matchAll(/'([^']+)'/gu)) {
            if (!path.includes("*")) {
              if (tracked.has(path)) edges.add(path);
              continue;
            }
            for (const input of tracked)
              if (posix.matchesGlob(input, path)) edges.add(input);
          }
        }
      }
      const scripts = tracked.has("package.json")
        ? JSON.parse(read("package.json")).scripts
        : {};
      // Keep file inputs in env and with alongside the commands they configure.
      for (const [, name] of contents.matchAll(
        /^ +(?:- )?run: +pnpm run ([\w:-]+)(?=\s|$)/gmu,
      ))
        if (scripts?.[name]) contents += "\n" + scripts[name];
    }
    const tokens = extractTokens(
      contents,
      validBasenames,
      validAfterDot,
      validLast2,
      maxBasenameLen,
      dockerfile,
      runner && !dockerfile,
    );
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
    let imports;
    const getImports = () => {
      if (!imports) {
        imports = /\.[cm]?[jt]sx?$/u.test(file)
          ? sourceImports(contents)
          : new Set();
        // The visual spec delegates each browser journey to a child Node process.
        if (tests.has(file) && journeyLaunch.test(contents)) {
          for (const token of tokens)
            if (token.endsWith("-browser.mjs")) imports.add(token);
        }
      }
      return imports;
    };
    // Node resolves literal --import arguments from the child process's cwd.
    const preloads = new Set();
    if (contents.includes("--import")) {
      for (const [, reference] of contents.matchAll(
        /["']--import(?:["']\s*,\s*["']|=)(\.\/[\w./-]+)["']/gu,
      ))
        preloads.add(reference);
    }
    const commands = new Set();
    if (runner) {
      // Runner fixtures can start workspace executables through nested helpers.
      const runtimeFiles = new Set([file]);
      for (const runtimeFile of runtimeFiles) {
        const source = runtimeFile === file ? contents : read(runtimeFile);
        if (/\.[cm]?[jt]sx?$/u.test(runtimeFile)) {
          for (const reference of sourceImports(source)) {
            const fixture = posix.join(posix.dirname(runtimeFile), reference);
            if (
              /^tests\/(?:fixtures|helpers|support)\//u.test(fixture) &&
              tracked.has(fixture)
            )
              runtimeFiles.add(fixture);
          }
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
    // Joined fixture paths can name other tests, including Rails scenarios.
    if (contents.includes("process.cwd()")) {
      for (const [, parts] of contents.matchAll(
        /\bjoin\(\s*process\.cwd\(\)((?:\s*,\s*["'][^"']+["'])+)\s*,?\s*\)/gu,
      )) {
        const segments = [...parts.matchAll(/["']([^"']+)["']/gu)];
        const path = posix.join(...segments.map((match) => match[1]));
        if (tracked.has(path)) edges.add(path);
      }
    }
    const dir = posix.dirname(file);
    for (const token of tokens) {
      const hasSlash = token.includes("/");
      if (!hasSlash && !validBasenames.has(token)) continue;
      if (nonFileToken.test(token) || !/\w/u.test(token)) continue;
      if (hasSlash && token.charCodeAt(0) === 64) {
        const firstSlash = token.indexOf("/");
        const secondSlash = token.indexOf("/", firstSlash + 1);
        const workspace =
          secondSlash === -1 ? token : token.slice(0, secondSlash);
        if (owned.has(workspace)) edges.add(owned.get(workspace));
        if (token.charCodeAt(1) !== 47) continue;
      }
      const local = hasSlash
        ? token.charCodeAt(0) === 46 ||
          token.includes("/.") ||
          token.includes("//")
          ? posix.join(dir, token)
          : dir === "."
            ? token
            : `${dir}/${token}`
        : dir === "."
          ? token
          : `${dir}/${token}`;
      const path =
        token.startsWith("@/") ||
        (token.startsWith("./") && (workflow || action || preloads.has(token)))
          ? token.slice(2)
          : token;
      if (runner && !dockerfile && token.endsWith("/")) {
        for (const directory of new Set([local, path]))
          addDirectory(directory.replace(/\/$/u, ""));
      }
      const refs = local === path ? [local] : [local, path];
      for (const reference of refs) {
        const built = reference.includes("/dist/")
          ? builtWorkspace.exec(reference)
          : null;
        let source = reference;
        if (built) {
          const [, workspace, output] = built;
          source = /^(?:services|packages)\/[^/]+\/src\//u.test(output)
            ? output
            : `${workspace}/src/${output}`;
          if (getImports().has(token)) edges.add(workspace);
        }
        const candidates =
          source === reference ? [reference] : [reference, source];
        for (const candidate of candidates) {
          const matches = trackedLookup.get(candidate);
          if (!matches) continue;
          for (const target of matches) {
            if (
              workflow ||
              action ||
              !tests.has(target) ||
              getImports().has(token)
            )
              edges.add(target);
            if (tests.has(target) && commands.has(token))
              entryInputs.add(target);
          }
        }
      }
    }
  }
  return {
    dependencies,
    directories,
    runnerInputs,
    owned,
    tests,
    workspaceDependencies,
  };
}

function builtWorkspaces(inputs, { owned, workspaceDependencies }) {
  const built = new Set(
    inputs.filter((input) => workspaceDependencies.has(input)),
  );
  for (const workspace of built)
    for (const name of workspaceDependencies.get(workspace))
      if (owned.has(name)) built.add(owned.get(name));
  return built;
}

function reach(seeds, { dependencies, directories, owned, tests }, built) {
  const reached = new Set(seeds);
  const ownedDirectories = new Set(owned.values());
  for (const file of reached) {
    const product = built && productModule.exec(file);
    // A built workspace can also compile shared modules outside its own folder.
    if (product && (product[1] ? !built.has(product[1]) : !built.size)) {
      reached.delete(file);
      continue;
    }
    for (const dependency of dependencies.get(file) ?? [])
      reached.add(dependency);
    if (ownedDirectories.has(file)) {
      for (const input of directories.get(file) ?? [])
        if (!tests.has(input)) reached.add(input);
    }
  }
  return reached;
}

const full = (reason) => ({
  full: true,
  checks: true,
  lanes: {},
  reason,
});

const zammadTestEntries = [
  "tests/zammad-image-browser-compat.test.mjs",
  "tests/outbound-media.test.mjs",
  "tests/zammad-sidebar-component-harness.test.mjs",
  "scripts/fetch-zammad-addon.mjs",
];

function selectionInputs(tracked, cwd, deleted) {
  const graph = dependencyGraph(tracked, cwd, deleted);
  const jobInputs = Object.entries(runners).map(([job, seeds]) => {
    const inputs = [
      ...seeds.flatMap((seed) => [
        seed,
        ...(graph.runnerInputs.get(seed) ?? []),
      ]),
      ...(job === "zammad"
        ? zammadTestEntries.filter((entry) => tracked.has(entry))
        : []),
    ];
    const built = builtOnlyLanes.has(job)
      ? builtWorkspaces(inputs, graph)
      : null;
    return [job, reach(inputs, graph, built)];
  });
  return { graph, jobInputs, checkInputs: reach(graph.tests, graph) };
}

export function requiresRubyToolchain(selection, changes = []) {
  if (!selection?.checks) return false;
  if (selection.full) return true;
  const files = changes.map((entry) =>
    typeof entry === "string" ? entry : entry?.file,
  );
  if (files.length === 0) return true;
  return !files.every((file) => {
    if (typeof file !== "string") return false;
    const normalized = file.replace(/\\/gu, "/");
    return (
      pureTypeScriptFile.test(normalized) && !rubyOrZammadFile.test(normalized)
    );
  });
}

export function postgresScenarioSelection(changes = []) {
  const files = changes.map((entry) =>
    typeof entry === "string" ? entry : entry?.file,
  );
  const relevant = files.filter((file) => typeof file === "string");
  const scenarios = new Set(affectedDatabaseScenarios(relevant));
  const changed = new Set(relevant);
  for (const [file, scenario] of directPostgresScenarios)
    if (changed.has(file)) scenarios.add(scenario);
  if (changed.has("services/control-api/src/audit.ts")) {
    scenarios.add("platformOperatorAudit");
    scenarios.add("auditChains");
    scenarios.add("listPaging");
  }
  const metaSetup =
    /^(?:services\/control-api\/(?:src\/(?:meta-social-[^/]+|secret-cleanup\.(?:repository|service))\.ts|migrations\/\d+_meta_social_setup\.sql)|tests\/meta-social-oauth-callback[.-])/u;
  if (relevant.some((file) => metaSetup.test(file)))
    scenarios.add("messagingProvisioning");
  const last = postgresFixtures.findLastIndex((name) => scenarios.has(name));
  return [...new Set([...postgresFixtures.slice(0, last + 1), ...scenarios])];
}

function affectedDatabaseScenarios(relevant) {
  if (
    !relevant.some(
      (file) =>
        postgresMigrationPath.test(file) ||
        controlApiDatabasePath.test(file) ||
        coreDatabasePath.test(file),
    )
  )
    return [];
  // Migrations and unrecognised inputs require the core set, but other
  // changes in the same diff can still require additional scenarios.
  let needsCore = false;
  const selected = new Set();
  for (const file of relevant) {
    if (postgresMigrationPath.test(file)) {
      needsCore = true;
      continue;
    }
    let matched = false;
    for (const [pattern, scenarios] of postgresScenarioHints) {
      if (!pattern.test(file)) continue;
      matched = true;
      for (const scenario of scenarios) selected.add(scenario);
    }
    if (!matched) needsCore = true;
  }
  const hints = [...selected].sort();
  return needsCore ? [...new Set([...postgresCoreScenarios, ...hints])] : hints;
}

export function shouldRunDevInstall(changes = [], full = false) {
  if (full) return true;
  return changes.some((entry) => {
    const file = typeof entry === "string" ? entry : entry?.file;
    return typeof file === "string" && devInstallConfigPath.test(file);
  });
}

const testCode = /^(?:tests|scripts)\/.*\.(?:[cm]?[jt]sx?|py|sh)$/u;
const unitTestPattern = /^tests\/.*\.test\.(?:mjs|cjs|js|ts|mts|cts|tsx)$/u;
export const nonUnitTestFiles = new Set([
  "tests/installer-dev-recreatability.test.mjs",
  "tests/installer-nightly-grafana.test.mjs",
  "tests/installer-preimage.test.mjs",
  "tests/multitenant-e2e.test.mjs",
  "tests/platform-invitation-e2e.test.mjs",
  "tests/portal-security-headers.test.mjs",
  "tests/postgres-load-recovery.test.mjs",
  "tests/pull-verify.test.mjs",
  "tests/rendered-html.test.mjs",
  "tests/storybook-static-contract.test.mjs",
  "tests/zammad-image-browser-compat.test.mjs",
  "tests/zammad-sidebar-component-harness.test.mjs",
]);
const normalizeUnitTestPath = (file) =>
  file.replaceAll("\\\\", "/").replace(/^\.\//u, "");

function filesystemUnitTests(cwd) {
  const root = join(cwd, "tests");
  const files = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile())
        files.push(normalizeUnitTestPath(relative(cwd, path)));
    }
  };
  walk(root);
  return files;
}

function trackedUnitTests(cwd) {
  try {
    return execFileSync("git", ["ls-files", "-z", "--", "tests"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter(Boolean)
      .map(normalizeUnitTestPath);
  } catch {
    return filesystemUnitTests(cwd);
  }
}

export function isUnitTestFile(file) {
  const normalized = normalizeUnitTestPath(file);
  return (
    unitTestPattern.test(normalized) &&
    !normalized.startsWith("tests/zammad-sidebar-component/") &&
    !nonUnitTestFiles.has(normalized)
  );
}

function unitRunnerExclusions(cwd) {
  try {
    const config = JSON.parse(
      readFileSync(join(cwd, "scripts/hosted-ci-config.json"), "utf8"),
    );
    const excluded = new Set(Object.keys(config.unitAllowlist ?? {}));
    for (const file of filesystemUnitTests(cwd))
      if (
        (config.excludedPatterns ?? []).some((pattern) =>
          matchesGlob(file, pattern),
        )
      )
        excluded.add(file);
    return excluded;
  } catch {
    return new Set();
  }
}

export function discoverUnitTests(cwd = process.cwd(), tracked) {
  const candidates = tracked
    ? [...tracked]
    : [...new Set([...trackedUnitTests(cwd), ...filesystemUnitTests(cwd)])];
  const runnerExclusions = unitRunnerExclusions(cwd);
  return [...new Set(candidates.filter(isUnitTestFile))]
    .filter((file) => !runnerExclusions.has(normalizeUnitTestPath(file)))
    .sort((a, b) => a.localeCompare(b, "en"));
}
const directoryScan = /\b(?:readdir|opendir|glob)(?:Sync)?\s*\(/u;
const trackedListing = /["'\x60]ls-(?:files|tree)["'\x60]([^\]]*)/gu;
const quotedPath = /["'\x60]([\w./@-]+)["'\x60]/gu;
const rubyLaunch = /["'\x60]ruby["'\x60]\s*,\s*(?:\[|["'\x60]-)|\bruby\s+-/u;
// Only test:unit fetches the add-on and builds its package.
const addonInput =
  /["'\x60](?:\.\.?\/)*(?:\.zammad-addon|zammad-package|build\/zammad)[/"'\x60]/u;
// A path passed to read() is checked as text. Any other use can run the file.
const usedScript =
  /(?<!\bread\(\s*)["'\x60]([\w./-]+\/[\w.-]+\.(?:py|rb|sh))["'\x60]/gu;

// Directories whose files the code can list and then read. An empty string
// stands for the whole tree.
function listedDirectories(file, contents, directories) {
  const isTest = file.startsWith("tests/");
  const listed = new Set();
  const add = (path) => {
    for (const candidate of [path, posix.join(posix.dirname(file), path)]) {
      const directory = posix.normalize(candidate).replace(/\/$/u, "");
      if (directories.has(directory)) listed.add(`${directory}/`);
    }
  };
  for (const [, args] of contents.matchAll(trackedListing)) {
    const paths = [...args.matchAll(/["'\x60]([\w.:*][^"'\x60]*)["'\x60]/gu)];
    for (const [, path] of paths) add(path);
    // Release scripts list the whole tree to record hashes, not to check it.
    if (!paths.length && isTest) listed.add("");
  }
  // The scanned path is often a variable, so every directory named here counts.
  if (isTest && directoryScan.test(contents))
    for (const [, path] of contents.matchAll(quotedPath)) add(path);
  return listed;
}

// Tests also build a path from a folder and a name, such as `app/${name}.tsx`.
// A shared file name (`route.ts`) can select a test, but it proves nothing:
// `proves` also needs the full path, or the folder that the name goes in.
function composedPaths(file, contents) {
  const names = new Set();
  const paths = new Set();
  const siblings = new Set();
  for (const [, path] of contents.matchAll(quotedPath)) {
    names.add(path.replace(/^(?:\.{0,2}\/)+/u, ""));
    if (/^\.\.?\//u.test(path))
      siblings.add(posix.join(posix.dirname(file), path));
    // The dependency graph skips a full path that starts with a slash.
    else paths.add(posix.normalize(path).replace(/^\//u, ""));
  }
  const folders = new Set();
  for (const [, path] of contents.matchAll(
    /["'\x60]([\w./@-]*\/)(?:\$\{|["'\x60]\s*\+)/gu,
  ))
    for (const base of [path, posix.join(posix.dirname(file), path)])
      folders.add(posix.normalize(base).replace(/^\//u, ""));
  const matchesSuffix = (target, matches) => {
    for (
      let start = target.lastIndexOf("/") + 1;
      start > 0;
      start = target.lastIndexOf("/", start - 2) + 1
    )
      if (matches(target.slice(start), folders.has(target.slice(0, start))))
        return true;
    return false;
  };
  const has = (set, name) =>
    set.has(name) || set.has(name.replace(/\.\w+$/u, ""));
  return {
    mentions: (target) =>
      names.has(target) ||
      matchesSuffix(
        target,
        (name, inFolder) => names.has(name) || (inFolder && has(names, name)),
      ),
    proves: (target) =>
      paths.has(target) ||
      siblings.has(target) ||
      matchesSuffix(target, (name, inFolder) => inFolder && has(paths, name)),
  };
}

// Finds the unit tests that the changed files can affect. Null `files` means
// that the graph cannot prove the answer, so the caller must run every test.
function selectUnitTests(changed, graph, tracked, cwd) {
  const unproven = (reason) => ({ files: null, reason });
  if (
    changed.some(
      (file) =>
        file === "scripts/test-unit.mjs" ||
        file === "scripts/unit-test-discovery.mjs",
    )
  )
    return unproven("unit discovery runner changed");
  const read = (file) => readFileSync(join(cwd, file), "utf8");
  const once = (compute) => {
    const known = new Map();
    return (file) => {
      if (!known.has(file)) known.set(file, compute(file));
      return known.get(file);
    };
  };
  const unitTests = new Set(discoverUnitTests(cwd, tracked));
  if (!unitTests.size) return unproven("unit test discovery unavailable");
  const listedBy = once((file) => [
    ...listedDirectories(file, read(file), graph.directories),
  ]);
  const composes = once((file) => composedPaths(file, read(file)));
  const launchesRuby = once((file) => rubyLaunch.test(read(file)));
  const needsFullSetup = once(
    (file) =>
      launchesRuby(file) ||
      addonInput.test(read(file)) ||
      [...read(file).matchAll(usedScript)].some(
        ([, script]) =>
          script.endsWith(".rb") ||
          (tracked.has(script) && launchesRuby(script)),
      ),
  );

  const covered = new Set();
  const selected = [];
  for (const test of unitTests) {
    const inputs = reach([test], graph);
    // Follow code only: a Compose file can name scripts that no test runs.
    const code = new Set([test]);
    for (const file of code)
      for (const dependency of graph.dependencies.get(file) ?? [])
        if (testCode.test(dependency)) code.add(dependency);
    const testSide = [...code].filter((file) => file.startsWith("tests/"));
    const direct = changed.filter(
      (file) =>
        inputs.has(file) ||
        testSide.some((source) => composes(source).mentions(file)),
    );
    const directories = [...code].flatMap(listedBy);
    const listed = changed.filter((file) =>
      directories.some((directory) => file.startsWith(directory)),
    );
    if (!direct.length && !listed.length) continue;
    if (testSide.some(needsFullSetup)) {
      // These tests list other tests by name, and an edit keeps the names.
      if (!direct.length && listed.every((file) => unitTests.has(file)))
        continue;
      return unproven(
        `affected unit test needs Ruby or the Zammad add-on (${test})`,
      );
    }
    for (const file of direct)
      if (
        inputs.has(file) ||
        testSide.some((source) => composes(source).proves(file))
      )
        covered.add(file);
    selected.push(test);
  }
  // A test that only lists directories, or only names a file with the same base
  // name, does not prove that a file is covered.
  const missing = changed.find((file) => !covered.has(file));
  return missing
    ? unproven(`no proven unit test reachability (${missing})`)
    : { files: selected.sort(), reason: "verified dependency graph" };
}

// The caller supplies one fixed checkout for the lifetime of this planner.
export function createSelectionPlanner(tracked, cwd) {
  const inputs = new Map();
  const load = (deleted = []) => {
    const key = deleted.join("\0");
    if (!inputs.has(key))
      inputs.set(key, selectionInputs(tracked, cwd, new Set(deleted)));
    return inputs.get(key);
  };
  const plan = (changes) => {
    // Full PR checks don't include the scheduled PostgreSQL shards. Keep
    // affected scenarios even when a new migration or sidecar forces full CI.
    const postgresScenarios = postgresScenarioSelection(changes);
    const fullPlan = (reason) => ({
      ...full(reason),
      ...(postgresScenarios.length
        ? { integration: true, postgresScenarios }
        : {}),
    });
    for (const { status, file } of changes) {
      const graphed =
        status === "M" ||
        ((status === "A" || status === "D") && graphedPath.test(file));
      const dedicatedLane =
        status === "M" &&
        (devInstallPath.test(file) ||
          postgresMigrationPath.test(file) ||
          controlApiDatabasePath.test(file));
      if (fullInput.test(file) || (!graphed && !dedicatedLane)) {
        return fullPlan(`shared or structural input changed (${file})`);
      }
    }
    const deleted = changes
      .filter(({ status }) => status === "D")
      .map(({ file }) => file)
      .sort();
    let graphInputs;
    try {
      graphInputs = load(deleted);
    } catch (error) {
      return fullPlan(`selection unavailable (${error.code ?? error.message})`);
    }
    const { jobInputs, checkInputs } = graphInputs;
    const files = changes.map(({ file }) => file);
    const selects = (inputs) => files.some((file) => inputs.has(file));
    const unmapped = files.find(
      (file) =>
        !documentation.test(file) &&
        !devInstallPath.test(file) &&
        !postgresMigrationPath.test(file) &&
        !controlApiDatabasePath.test(file) &&
        !checkInputs.has(file) &&
        !jobInputs.some(([, inputs]) => inputs.has(file)),
    );
    if (unmapped) return fullPlan(`unmapped input (${unmapped})`);
    return {
      full: false,
      // The checks matrix guards path names, so every added or deleted path runs it.
      checks:
        changes.some(
          ({ status, file }) => status !== "M" || !documentation.test(file),
        ) || selects(checkInputs),
      lanes: Object.fromEntries(
        jobInputs.map(([job, inputs]) => [job, selects(inputs)]),
      ),
      // DEV install is intentionally a path contract, rather than a broad
      // dependency-graph guess. Full plans still run it through the workflow
      // output fallback below.
      devInstall: shouldRunDevInstall(changes),
      integration: postgresScenarios.length > 0,
      postgresScenarios,
      reason: "verified diff and dependency graph",
    };
  };
  plan.unitTests = (changes) => {
    const moved = changes.find(({ status }) => status !== "M");
    if (moved)
      return { files: null, reason: `added or deleted file (${moved.file})` };
    try {
      const files = changes.map(({ file }) => file);
      return selectUnitTests(files, load().graph, tracked, cwd);
    } catch (error) {
      return {
        files: null,
        reason: `unit test graph unavailable (${error.code ?? error.message})`,
      };
    }
  };
  return plan;
}

export function planSelection(event, base, cwd = process.cwd()) {
  if (event !== "pull_request") return full(`full suite for ${event}`);
  try {
    const { changes, tracked } = readPrDiff(cwd, base);
    const plan = createSelectionPlanner(tracked, cwd)(changes);
    const provisioning =
      /^(?:services\/control-api\/src\/messaging-provisioning\.ts|packages\/core\/src\/messaging-providers\.ts|tests\/messaging-provisioning[.-]|services\/control-api\/migrations\/\d+_messaging_provisioning\.sql$)/u;
    if (!changes.some(({ file }) => provisioning.test(file))) return plan;
    const scenarios =
      plan.postgresScenarios ?? postgresScenarioSelection(changes);
    return {
      ...plan,
      integration: true,
      postgresScenarios: [...new Set([...scenarios, "messagingProvisioning"])],
    };
  } catch (error) {
    return full(`selection unavailable (${error.code ?? error.message})`);
  }
}

export function selectionOutputs(plan) {
  const reason = plan.reason.replace(/[\r\n]/gu, " ");
  return {
    full: plan.full,
    checks: plan.checks,
    ...plan.lanes,
    devInstall: plan.devInstall ?? plan.full,
    "dev-install": plan.devInstall ?? plan.full,
    integration: plan.integration ?? false,
    postgresScenarios: (plan.postgresScenarios ?? []).join(","),
    reason,
  };
}

// Keep the singular export as a compatibility alias for existing callers.
export function selectionOutput(plan) {
  return selectionOutputs(plan);
}

// ci-gate compares this record, made by the base copy of this file, with the
// candidate plan. Keep this module self-contained (Node built-ins only) so the
// base copy runs unchanged from a temporary path.
export function selectionRecord(event, base, cwd = process.cwd()) {
  const plan = planSelection(event, base, cwd);
  // Bind full commit IDs only: a revision such as HEAD^1 cannot be checked later.
  const commit = (revision) => {
    if (!revision) return null;
    try {
      const sha = execFileSync(
        "git",
        ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`],
        {
          cwd,
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
      return /^[0-9a-f]{40}$/u.test(sha) ? sha : null;
    } catch {
      return null;
    }
  };
  return {
    schema: 1,
    base: commit(base),
    head: commit("HEAD"),
    full: plan.full,
    checks: plan.checks,
    lanes: plan.lanes,
    devInstall: plan.devInstall ?? plan.full,
    integration: plan.integration ?? false,
    postgresScenarios: plan.postgresScenarios ?? [],
    reason: plan.reason.replace(/[\r\n]/gu, " "),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href &&
  process.env.CI_SELECTION_RECORD === "1"
) {
  const record = selectionRecord(
    process.env.GITHUB_EVENT_NAME,
    process.env.BASE,
  );
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `record=${JSON.stringify(record)}\n`,
  );
} else if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const plan = planSelection(process.env.GITHUB_EVENT_NAME, process.env.BASE);
  const output = selectionOutputs(plan);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(output)
      .map((entry) => entry.join("="))
      .join("\n") + "\n",
  );
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Test selection: ${output.reason}.\n`,
  );
}
