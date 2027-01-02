import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  createSelectionPlanner,
  planSelection,
  postgresScenarioSelection,
  readPrDiff,
  requiresRubyToolchain,
  selectionOutput,
  selectionOutputs,
  selectionRecord,
} from "./ci-selection.mjs";
import { planLocalChecks, runCheckChanged } from "./check-changed.mjs";
import { parsePostgresShardArgs } from "./postgres-scenario-registry.mjs";
import { discoverUnitTests } from "./unit-test-discovery.mjs";

const execFileAsync = promisify(execFile);

async function gitAsync(cwd, ...args) {
  const { stdout } = await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      ...args,
    ],
    { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true },
  );
  return stdout;
}

function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

async function setMergeHead(cwd, base) {
  const tree = (await gitAsync(cwd, "write-tree")).trim();
  const commit = ["commit-tree", tree, "-p", base, "-m", "Selection fixture"];
  const feature = (await gitAsync(cwd, ...commit)).trim();
  const merge = (await gitAsync(cwd, ...commit, "-p", feature)).trim();
  await gitAsync(cwd, "update-ref", "HEAD", merge);
}

function readBlockScalar(lines, startIndex, parentIndent) {
  const block = [];
  let blockIndent = null;
  for (let i = startIndex; i < lines.length; i += 1) {
    const raw = lines[i];
    if (/^\s*$/u.test(raw)) {
      block.push("");
      continue;
    }
    const indent = raw.match(/^[ ]*/u)[0].length;
    if (indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = indent;
    block.push(raw.slice(Math.min(indent, blockIndent)));
  }
  return block.join("\n");
}

function extractJobCheckoutSparseCheckout(ciYaml, jobName) {
  const lines = ciYaml.split(/\r?\n/u);
  let jobsIndent = null;
  let jobIndent = null;
  let stepsIndent = null;
  let firstStepIndent = null;
  let withIndent = null;
  let seenFirstStep = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/u.test(line)) continue;
    const indent = line.match(/^[ ]*/u)[0].length;
    const trimmed = line.slice(indent);
    if (jobsIndent === null) {
      if (/^jobs:\s*(?:#.*)?$/u.test(trimmed)) jobsIndent = indent;
      continue;
    }
    if (indent <= jobsIndent) break;
    if (jobIndent === null) {
      if (new RegExp(`^${jobName}:\\s*(?:#.*)?$`, "u").test(trimmed)) {
        jobIndent = indent;
      }
      continue;
    }
    if (indent <= jobIndent) break;
    if (stepsIndent === null) {
      if (/^steps:\s*(?:#.*)?$/u.test(trimmed)) stepsIndent = indent;
      continue;
    }
    if (
      indent < stepsIndent ||
      (indent === stepsIndent && !trimmed.startsWith("- "))
    ) {
      break;
    }
    if (!seenFirstStep) {
      if (trimmed.startsWith("- ")) {
        seenFirstStep = true;
        firstStepIndent = indent;
      }
      continue;
    }
    if (indent <= firstStepIndent) break;
    if (withIndent === null) {
      if (/^with:\s*(?:#.*)?$/u.test(trimmed)) withIndent = indent;
      continue;
    }
    if (indent <= withIndent) break;
    if (/^sparse-checkout:\s*\|[-+]?\s*(?:#.*)?$/u.test(trimmed)) {
      return readBlockScalar(lines, i + 1, indent);
    }
    const inlineMatch = /^sparse-checkout:\s*(['"]?)(.+?)\1\s*$/u.exec(trimmed);
    if (inlineMatch) return inlineMatch[2];
  }
  return null;
}

function normalizeSparseRules(sparseCheckout) {
  if (typeof sparseCheckout !== "string") return [];
  return sparseCheckout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function readChangesSparseCheckout(ciYaml) {
  const fallback = extractJobCheckoutSparseCheckout(ciYaml, "changes");
  try {
    const { parse } = await import("yaml");
    const workflow = parse(ciYaml);
    const parsed =
      workflow?.jobs?.changes?.steps?.[0]?.with?.["sparse-checkout"];
    assert.equal(
      typeof parsed,
      "string",
      "ci.yml jobs.changes.steps[0].with.sparse-checkout must be a string",
    );
    assert.deepEqual(
      normalizeSparseRules(fallback),
      normalizeSparseRules(parsed),
      "zero-dependency changes sparse-checkout extractor must match YAML parse",
    );
    return parsed;
  } catch (error) {
    // The changes job runs this test before pnpm install, without node_modules.
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return fallback;
  }
}

const postgresCore =
  "migrations,sharedCore,tenantIsolation,nativeRouting,nativeMembership";

test("audit writer changes retain core scenarios and exercise tenant denials on PRs", () => {
  const plan = createSelectionPlanner(new Set(), process.cwd());
  const audit = { status: "M", file: "services/control-api/src/audit.ts" };
  const selector = { status: "M", file: "scripts/ci-selection.mjs" };
  for (const changes of [[audit], [audit, selector]]) {
    const output = selectionOutputs(plan(changes));
    assert.equal(output.integration, true);
    assert.equal(
      output.postgresScenarios,
      `${postgresCore},platformOperatorAudit,auditChains,listPaging`,
    );
  }
});

test("edited PostgreSQL tests select their registered parent scenarios", () => {
  const plan = createSelectionPlanner(new Set(), process.cwd());
  const changes = [];
  for (const [file, scenario] of [
    ["tests/direct-keep-open-postgres.mjs", "sharedCore"],
    ["tests/meta-primary-delivery-postgres.mjs", "metaNumberRelease"],
    ["tests/meta-number-release-postgres.mjs", "metaNumberRelease"],
    ["tests/meta-social-setup-postgres.mjs", "messagingProvisioning"],
    ["tests/platform-settings-postgres.mjs", "platformSettings"],
    ["tests/platform-status-postgres.mjs", "platformStatus"],
  ]) {
    const change = { status: "M", file };
    changes.push(change);
    const output = selectionOutputs(plan([change]));
    assert.equal(output.integration, true, file);
    assert.equal(output.postgresScenarios, scenario, file);
  }
  const output = selectionOutputs(
    plan([
      {
        status: "A",
        file: "services/control-api/migrations/20270101000000_records.sql",
      },
      { status: "M", file: "tests/workspace-closure-postgres.mjs" },
      ...changes.reverse(),
    ]),
  );
  assert.equal(output.full, true);
  assert.equal(output.integration, true);
  assert.equal(
    output.postgresScenarios,
    `${postgresCore},metaNumberRelease,messagingProvisioning,platformSettings,platformStatus,workspaceClosure`,
  );
  assert.deepEqual(
    parsePostgresShardArgs(["--scenarios", output.postgresScenarios]).scenarios,
    output.postgresScenarios.split(","),
  );
});

test("full PR outputs keep PostgreSQL coverage for new migrations and mixed changes", () => {
  const plan = createSelectionPlanner(new Set(), process.cwd());
  const migration = "20270101000000_tenant_records.sql";
  const added = [
    {
      status: "A",
      file: `scripts/release/migration-reviews/${migration}.json`,
    },
    { status: "A", file: `services/control-api/migrations/${migration}` },
    { status: "M", file: "tests/tenant-isolation-postgres.mjs" },
    { status: "A", file: "tests/tenant-records-postgres.mjs" },
  ];
  const routing = {
    status: "M",
    file: "services/control-api/src/native-routing.repository.ts",
  };
  const structural = { status: "M", file: "package.json" };
  for (const [changes, scenarios] of [
    [added, postgresCore],
    [[structural, ...added], postgresCore],
    [[structural, routing], `${postgresCore},clientRouting`],
    [[routing, ...added], `${postgresCore},clientRouting`],
    [
      [
        ...added,
        routing,
        { status: "M", file: "tests/workspace-closure-postgres.mjs" },
      ],
      `${postgresCore},clientRouting,workspaceClosure`,
    ],
    [
      [routing, { status: "M", file: "lib/unmapped.ts" }],
      `${postgresCore},clientRouting`,
    ],
  ]) {
    const output = selectionOutputs(plan(changes));
    assert.equal(output.full, true, output.reason);
    assert.equal(output.integration, true, output.reason);
    assert.equal(output.postgresScenarios, scenarios, output.reason);
  }
  const narrow = selectionOutputs(plan([routing]));
  assert.equal(narrow.full, false);
  assert.equal(narrow.integration, true);
  assert.equal(narrow.postgresScenarios, "clientRouting,nativeRouting");
  for (const change of [structural, { status: "M", file: "docs/guide.md" }]) {
    const output = selectionOutputs(plan([change]));
    assert.equal(output.integration, false);
    assert.equal(output.postgresScenarios, "");
  }
});

test("package changes retain the messaging provisioning PostgreSQL races", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-provisioning-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await gitAsync(cwd, "init", "--quiet");
  await gitAsync(cwd, "commit", "--allow-empty", "-m", "Base");
  const base = (await gitAsync(cwd, "rev-parse", "HEAD")).trim();
  write(join(cwd, "packages/core/package.json"), "{}");
  write(join(cwd, "services/control-api/src/messaging-provisioning.ts"), "");
  await gitAsync(cwd, "add", ".");
  await setMergeHead(cwd, base);
  const output = selectionOutput(planSelection("pull_request", base, cwd));
  assert.equal(output.full, true);
  assert.equal(output.integration, true);
  assert.equal(
    output.postgresScenarios,
    `${postgresCore},messagingProvisioning`,
  );
});

function selectedLanes(plan) {
  assert.equal(plan.full, false, plan.reason);
  return Object.keys(plan.lanes).filter((lane) => plan.lanes[lane]);
}

test("selector output keeps affected PostgreSQL selection authoritative", () => {
  const output = selectionOutput({
    full: false,
    checks: true,
    devInstall: false,
    integration: false,
    postgresScenarios: [],
    reason: "verified diff and dependency graph",
    // The dependency graph can select the integration runner when the runner
    // itself changes. That must not enable the affected-scenarios job without
    // a scenario list.
    lanes: { integration: true },
  });
  assert.equal(output.integration, false);
  assert.equal(output.postgresScenarios, "");
});

test("messaging connection lifecycle runs PostgreSQL even on structural changes", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-mapping-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await gitAsync(cwd, "init", "--quiet");
  await gitAsync(cwd, "commit", "--allow-empty", "-m", "Base");
  const base = (await gitAsync(cwd, "rev-parse", "HEAD")).trim();
  write(join(cwd, "packages/core/package.json"), "{}");
  for (const file of [
    "services/control-api/src/messaging-connections.controller.ts",
    "packages/core/src/messaging-connection.ts",
    "tests/messaging-connections-postgres.mjs",
  ]) {
    write(join(cwd, file), "");
    await gitAsync(cwd, "add", ".");
    await setMergeHead(cwd, base);
    const output = selectionOutput(planSelection("pull_request", base, cwd));
    assert.equal(output.integration, true);
    const scenarios = output.postgresScenarios.split(",");
    assert.ok(scenarios.includes("messagingConnections"));
    assert.ok(!scenarios.includes("messagingProvisioning"));
    await gitAsync(cwd, "rm", "--quiet", file);
  }
});

test("workspace closure regressions run on their own and alongside a new migration", () => {
  const scenario = {
    status: "M",
    file: "tests/workspace-closure-postgres.mjs",
  };
  assert.deepEqual(postgresScenarioSelection([scenario]), ["workspaceClosure"]);
  const migration = {
    status: "A",
    file: "services/control-api/migrations/20270101000000_expiry.sql",
  };
  const plan = createSelectionPlanner(new Set(), ".");
  const output = selectionOutput(
    plan([
      migration,
      {
        status: "A",
        file: "scripts/release/migration-reviews/20270101000000_expiry.sql.json",
      },
      scenario,
    ]),
  );
  assert.equal(output.full, true);
  assert.equal(output.integration, true);
  assert.equal(
    output.postgresScenarios,
    [...postgresScenarioSelection([migration]), "workspaceClosure"].join(","),
  );
});

const topLevelTests = [];
function concurrentTest(name, fn) {
  topLevelTests.push([name, fn]);
}

concurrentTest(
  "selection follows dependencies and falls back to the full suite",
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const pkg = "services/example/src/query.ts";
    const route = "app/api/new-route/route.ts";
    const served = "services/runtime/src/served.ts";
    const launcher = "tests/helpers/start-service.mjs";
    const unrelatedTrace = "helpers/public-browser-trace.py";
    const fixtures = {
      [pkg]: "export const query = 1;",
      [route]: "export const GET = () => Response.json(true);",
      [served]: "export const served = true;",
      "services/runtime/package.json": '{"name":"@wasalx/runtime"}',
      "tests/hosted-platform-operator.mjs": `
      import "./support/portal.mjs";
      const sanitizer = new URL("./helpers/public-browser-trace.py", import.meta.url);
    `,
      "tests/helpers/public-browser-trace.py": "# Trace sanitizer\n",
      [unrelatedTrace]: "# Unreferenced trace helper\n",
      "tests/support/portal.mjs": 'import "../helpers/start-service.mjs";',
      [launcher]:
        'const entry = "services/runtime/dist/cli.js"; spawn(process.execPath, [entry]);',
      "app/page.tsx": "export default function Page() {}",
      "services/example/package.json": '{"name":"@wasalx/example"}',
      "scripts/test-postgres-integration.mjs":
        'import "../tests/query.fixture.mjs";',
      "scripts/validate-infra.sh": 'printf "%s" "/api/new-route" "/app" "/"',
      "tests/query.fixture.mjs": 'import "@wasalx/example";',
      "playwright.application.config.ts":
        'export default { testDir: "./tests/e2e" };',
      "tests/e2e/new-route.spec.ts":
        'import "./fixtures.mjs"; page.goto("/"); const patterns = ["", "//", "/.", "/..", "*", "**", "**/app", "/${view}"];',
      "tests/e2e/fixtures.mjs": 'export const route = "/api/new-route";',
      "docs/guide.md": "# A guide",
      "lib/unmapped.ts": "export const unrelated = 1;",
      ".github/settings.yml": "setting: true",
      ".github/workflows/ci.yml": "name: CI",
      ".github/actions/ci-pnpm/action.yml": "name: Set up pnpm",
      ".github/actions/ci-pnpm/bootstrap.sh": "#!/bin/bash",
      "pnpm-workspace.yaml": "packages: []",
      ".npmrc": "ignore-scripts=true",
      "patches/fixture.patch": "fixture dependency patch",
      "package.json": "{}",
      "pnpm-lock.yaml": "lockfileVersion: 9",
      "playwright.other.config.ts": "export default {};",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const tracked = new Set(Object.keys(fixtures));
    const planChanges = createSelectionPlanner(tracked, cwd);
    const change = (file) => planChanges([{ status: "M", file }]);

    // Verify inert docs skip heavy suites and added docs still run the checks.
    const docs = change("docs/guide.md");
    assert.deepEqual(selectedLanes(docs), []);
    assert.equal(docs.checks, false);
    const addedDocs = planChanges([{ status: "A", file: "docs/agents.md" }]);
    assert.deepEqual(selectedLanes(addedDocs), []);
    assert.equal(
      addedDocs.checks,
      true,
      "an added docs file must run the path-name guards",
    );
    assert.deepEqual(selectedLanes(change(pkg)), ["integration"]);
    assert.deepEqual(selectedLanes(change(served)), ["application-e2e"]);
    assert.deepEqual(selectedLanes(change(launcher)), ["application-e2e"]);
    assert.deepEqual(
      selectedLanes(change("tests/helpers/public-browser-trace.py")),
      ["application-e2e"],
    );
    assert.deepEqual(change(unrelatedTrace), {
      full: true,
      checks: true,
      lanes: {},
      reason: `unmapped input (${unrelatedTrace})`,
    });
    assert.deepEqual(selectedLanes(change(route)), ["application-e2e"]);
    assert.deepEqual(selectedLanes(change("app/page.tsx")), [
      "application-e2e",
    ]);
    const action = ".github/actions/ci-pnpm/action.yml";
    assert.deepEqual(change(action), {
      full: true,
      checks: true,
      lanes: {},
      reason: `shared or structural input changed (${action})`,
    });
    const workflow = ".github/workflows/ci.yml";
    assert.deepEqual(change(workflow), {
      full: true,
      checks: true,
      lanes: {},
      reason: `shared or structural input changed (${workflow})`,
    });
    for (const file of [
      ".github/settings.yml",
      ".github/actions/ci-pnpm/cache.py",
      ".github/actions/ci-pnpm/bootstrap.sh",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "patches/fixture.patch",
      "playwright.other.config.ts",
      "lib/unmapped.ts",
    ]) {
      assert.equal(change(file).full, true, file);
    }
    assert.equal(
      planChanges([{ status: "A", file: "app/api/added/route.ts" }]).full,
      true,
    );

    // Verify git-backed readPrDiff and fail-open fallbacks on a real repository.
    await gitAsync(cwd, "init", "--quiet");
    await gitAsync(cwd, "add", ".");
    await gitAsync(cwd, "commit", "--quiet", "-m", "Base");
    const base = (await gitAsync(cwd, "rev-parse", "HEAD")).trim();
    write(join(cwd, launcher), "export const disabled = true;");
    write(join(cwd, served), fixtures[served] + "\n");
    await gitAsync(cwd, "add", "--", launcher, served);
    await setMergeHead(cwd, base);
    assert.deepEqual(readPrDiff(cwd, base).changes, [
      { status: "M", file: served },
      { status: "M", file: launcher },
    ]);
    const removedDependency = planSelection("pull_request", base, cwd);
    assert.deepEqual(removedDependency, {
      full: true,
      checks: true,
      lanes: {},
      reason: `unmapped input (${served})`,
    });
    for (const unreadable of ["", "0".repeat(40)]) {
      const plan = planSelection("pull_request", unreadable, cwd);
      assert.deepEqual(
        { full: plan.full, checks: plan.checks, lanes: plan.lanes },
        { full: true, checks: true, lanes: {} },
      );
      assert.match(plan.reason, /^selection unavailable/u);
    }
    assert.equal(planSelection("schedule", base, cwd).full, true);
    assert.equal(planSelection("push", base, cwd).full, true);
    // The base record binds the plan to its tree; unknown inputs run everything.
    const merge = (await gitAsync(cwd, "rev-parse", "HEAD")).trim();
    const record = selectionRecord("pull_request", base, cwd);
    assert.deepEqual(
      { schema: record.schema, base: record.base, head: record.head },
      { schema: 1, base, head: merge },
    );
    assert.equal(record.full, removedDependency.full);
    assert.equal(record.reason, removedDependency.reason);
    for (const unknown of [undefined, "", "0".repeat(40), merge]) {
      const failOpen = selectionRecord("pull_request", unknown, cwd);
      assert.equal(failOpen.full, true, String(unknown));
      assert.equal(failOpen.checks, true, String(unknown));
      assert.equal(failOpen.head, merge);
      assert.match(failOpen.reason, /^selection unavailable/u);
    }
    assert.equal(
      selectionRecord("pull_request", base, join(cwd, "missing")).head,
      null,
      "an unreadable tree has no head to bind",
    );
    // A dependency-graph error fails open to the full plan, never a partial one.
    write(
      join(cwd, ".github/actions/broken/action.yml"),
      "steps:\n  - uses: ./.github/actions/missing\n",
    );
    await gitAsync(cwd, "add", ".github/actions/broken/action.yml");
    await gitAsync(cwd, "commit", "--quiet", "-m", "Broken graph base");
    const brokenBase = (await gitAsync(cwd, "rev-parse", "HEAD")).trim();
    write(join(cwd, pkg), fixtures[pkg] + "\n");
    await gitAsync(cwd, "add", "--", pkg);
    await setMergeHead(cwd, brokenBase);
    const graphError = selectionRecord("pull_request", brokenBase, cwd);
    assert.equal(graphError.full, true);
    assert.equal(graphError.checks, true);
    assert.deepEqual(graphError.lanes, {});
    assert.match(
      graphError.reason,
      /^selection unavailable \(missing local action manifest/u,
    );
    const billing = "services/control-api/src/billing.ts";
    write(join(cwd, billing), "export const amount = 1;");
    await gitAsync(cwd, "add", "--", billing);
    await setMergeHead(cwd, graphError.head);
    const databaseError = selectionOutputs(
      planSelection("pull_request", graphError.head, cwd),
    );
    assert.equal(databaseError.full, true);
    assert.match(databaseError.reason, /missing local action manifest/u);
    assert.equal(databaseError.integration, true);
    assert.equal(databaseError.postgresScenarios, "billing,metaCostStatements");
  },
);

concurrentTest(
  "Storybook selection follows browser journeys with and without arguments",
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-journeys-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const helper = "tests/helpers/journey-fixture.mjs";
    const spec = "tests/visual/journeys.spec.ts";
    const fixtures = {
      "package.json": "{}",
      "playwright.storybook.config.ts":
        'export default { testDir: "./tests/visual" };',
      "tests/admin-browser.mjs": 'import "./helpers/journey-fixture.mjs";',
      [helper]: "export const fixture = true;",
      [spec]: "",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const lanes = (launch) => {
      write(
        join(cwd, spec),
        `const script = "tests/admin-browser.mjs";\n${launch}\n`,
      );
      const plan = createSelectionPlanner(new Set(Object.keys(fixtures)), cwd);
      return selectedLanes(plan([{ status: "M", file: helper }]));
    };
    for (const launch of [
      "spawn(process.execPath, [script], {});",
      "spawn(process.execPath, [script, ...args], {});",
      "spawn(\n  process.execPath,\n  [\n    script,\n    phase,\n  ],\n);",
    ])
      assert.deepEqual(lanes(launch), ["storybook"], launch);
    assert.deepEqual(
      lanes("spawn(process.execPath, [scriptName]);"),
      [],
      "a spec that launches something else does not run the named journey",
    );
  },
);

concurrentTest(
  "Zammad selection follows composite build actions and their inputs",
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-zammad-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const image = "scripts/zammad-compat-image.mjs";
    const build = "scripts/build-services.mjs";
    const serviceSource =
      "services/identity-policy-activator/src/attestation.ts";
    const packageSource = "packages/core/src/policy.ts";
    const manifest = ".github/actions/ci-pnpm/action.yml";
    const nested = ".github/actions/zammad-compat-image/action.yml";
    const fixtures = {
      [manifest]: `
      steps:
        - uses: './.github/actions/zammad-compat-image'
        - run: pnpm run build:services --build
    `,
      [nested]: `
      steps:
        - name: Resolve image inputs
          env:
            INPUTS: \${{ hashFiles('fixtures/*.mjs') }}
          run: |
            node ${image}
    `,
      "package.json": JSON.stringify({
        scripts: { "build:services": `node ${build}` },
      }),
      [image]: "export const image = true;",
      [build]: "export const build = true;",
      [serviceSource]: "export const attestation = true;",
      [packageSource]: "export const policy = true;",
      "scripts/test-postgres-integration.mjs": `import '../${serviceSource}';\nimport '../${packageSource}';`,
      "fixtures/image-input.mjs": "export const fixture = true;",
      "tests/build-inputs.test.mjs": `import '../${image}'; import '../${build}';`,
      "docs/guide.md": "# Guide",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const planChanges = createSelectionPlanner(
      new Set(Object.keys(fixtures)),
      cwd,
    );
    const change = (file) => planChanges([{ status: "M", file }]);
    for (const file of [image, build, "fixtures/image-input.mjs"])
      assert.deepEqual(selectedLanes(change(file)), ["zammad"], file);
    for (const file of [serviceSource, packageSource])
      assert.deepEqual(
        selectedLanes(change(file)),
        ["integration", "zammad"],
        file,
      );
    assert.deepEqual(selectedLanes(change("docs/guide.md")), []);
  },
);

concurrentTest(
  "portal runners trace worker, Vite build plugin, drizzle, and hosting inputs",
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-portal-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const fixtures = {
      "package.json": "{}",
      "app/page.tsx": "export default function Page() {}",
      "public/favicon.svg": "<svg />",
      "worker/index.ts": `
      import { safeRequestId } from "@wasalx/observability";
      import { portalContentSecurityPolicy } from "../lib/portal-security";
      export default { fetch: () => new Response(safeRequestId(portalContentSecurityPolicy("/"))) };
    `,
      "lib/portal-security.ts":
        "export const portalContentSecurityPolicy = (path) => `default-src ${path}`;",
      "packages/observability/package.json": '{"name":"@wasalx/observability"}',
      "packages/observability/src/index.ts":
        "export const safeRequestId = (value) => value;",
      "build/sites-vite-plugin.ts":
        'export const sites = () => ({ name: "sites" });',
      // Unit-test references ensure none of these files rely on unmapped full-tier fallback.
      "tests/portal-build-inputs.test.mjs": `
      import worker from "../worker/index.ts";
      import { portalContentSecurityPolicy } from "../lib/portal-security.ts";
      import { sites } from "../build/sites-vite-plugin.ts";
      const configs = ["hosting.json", "wrangler.jsonc", "drizzle/meta/_journal.json"];
      console.log(worker, portalContentSecurityPolicy, sites, configs);
    `,
      "hosting.json": '{"d1":null,"r2":null}\n',
      "wrangler.jsonc": '{"name":"wasalx-portal"}\n',
      "drizzle/meta/_journal.json": '{"version":"7","entries":[]}\n',
      "tests/portal-security-headers.test.mjs":
        'const cmd = "node_modules/vinext/dist/cli.js start"; console.log(cmd);',
      "tests/rendered-html.test.mjs":
        'const cmd = "node_modules/vinext/dist/cli.js start"; console.log(cmd);',
      "playwright.application.config.ts":
        'export default { testDir: "./tests/e2e", webServer: { command: "node_modules/vinext/dist/cli.js start" } };',
      "tests/e2e/app.spec.ts": 'page.goto("/");',
      "services/example/package.json": '{"name":"@wasalx/example"}',
      "services/example/src/query.ts": "export const query = 1;",
      "scripts/test-postgres-integration.mjs": 'import "@wasalx/example";',
      "docs/guide.md": "# Guide\n",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const planChanges = createSelectionPlanner(
      new Set(Object.keys(fixtures)),
      cwd,
    );
    const change = (file) => planChanges([{ status: "M", file }]);

    const expectedPortalLanes = [
      "integration",
      "portal-http",
      "application-e2e",
    ];
    for (const file of [
      "worker/index.ts",
      "lib/portal-security.ts",
      "packages/observability/src/index.ts",
      "build/sites-vite-plugin.ts",
      "hosting.json",
      "wrangler.jsonc",
      "drizzle/meta/_journal.json",
    ]) {
      await t.test(file, () => {
        assert.deepEqual(
          selectedLanes(change(file)),
          expectedPortalLanes,
          `${file} must select portal-http, integration, and application-e2e`,
        );
      });
    }
    await t.test("unrelated backend and docs stay off portal-http", () => {
      assert.deepEqual(selectedLanes(change("services/example/src/query.ts")), [
        "integration",
      ]);
      const docs = change("docs/guide.md");
      assert.deepEqual(selectedLanes(docs), []);
      assert.equal(docs.checks, false);
    });
  },
);

concurrentTest(
  "dev-install traces preflight script, SMTP bind mounts, and Compose asset directories",
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-dev-install-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const fixtures = {
      "package.json": "{}",
      "compose.yaml": "services: {}\n",
      "compose.full.yaml": `
services:
  keycloak:
    volumes:
      - ./infra/docker/full/keycloak/themes/wasalx:/opt/keycloak/themes/wasalx:ro
      - ./app/fonts:/opt/keycloak/themes/wasalx/login/resources/fonts:ro
      - ./public:/opt/keycloak/themes/wasalx/login/resources/shared:ro
  tenant-provisioner:
    volumes:
      - type: bind
        source: \${WASALX_PROVISIONER_TOKEN_FILE:-./infra/docker/full/provisioner/unconfigured-token}
        target: /run/token
        read_only: true
`,
      "scripts/test-docker-stack.sh":
        "#!/usr/bin/env bash\nnode --test scripts/dev-install/startup-preflight.test.mjs\n",
      "scripts/dev-install/startup-preflight.test.mjs":
        'import "./container-stack.mjs";\n',
      "scripts/dev-install/container-stack.mjs": `
const volumes = [
  "scripts/dev-install/smtp-sink.mjs",
  "scripts/contracts/smtp-simulation-server.mjs",
];
export const files = ["compose.yaml", "compose.full.yaml", ...volumes];
`,
      "scripts/dev-install/smtp-sink.mjs":
        'import "../contracts/smtp-simulation-server.mjs";\n',
      "scripts/contracts/smtp-simulation-server.mjs":
        "export const createSmtpBoundary = () => null;\n",
      "infra/docker/full/keycloak/themes/wasalx/login/theme.properties":
        "parent=keycloak.v2\n",
      "app/fonts/LICENSE.txt": "OFL\n",
      "public/favicon.svg": "<svg />\n",
      "infra/docker/full/provisioner/unconfigured-token": "placeholder\n",
      // Unit-test references ensure none of these files rely on unmapped full-tier fallback.
      "tests/dev-install-unit-coverage.test.mjs": `
const refs = [
  "scripts/test-docker-stack.sh",
  "scripts/dev-install/smtp-sink.mjs",
  "scripts/contracts/smtp-simulation-server.mjs",
  "infra/docker/full/keycloak/themes/wasalx/login/theme.properties",
  "app/fonts/LICENSE.txt",
  "public/favicon.svg",
  "infra/docker/full/provisioner/unconfigured-token",
];
console.log(refs);
`,
      "services/example/package.json": '{"name":"@wasalx/example"}',
      "services/example/src/query.ts": "export const query = 1;",
      "scripts/test-postgres-integration.mjs": 'import "@wasalx/example";',
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const planChanges = createSelectionPlanner(
      new Set(Object.keys(fixtures)),
      cwd,
    );
    const change = (file) => planChanges([{ status: "M", file }]);

    for (const file of [
      "scripts/test-docker-stack.sh",
      "scripts/dev-install/smtp-sink.mjs",
      "scripts/contracts/smtp-simulation-server.mjs",
      "infra/docker/full/keycloak/themes/wasalx/login/theme.properties",
      "app/fonts/LICENSE.txt",
      "public/favicon.svg",
      "infra/docker/full/provisioner/unconfigured-token",
    ]) {
      await t.test(file, () => {
        assert.deepEqual(
          selectedLanes(change(file)),
          ["dev-install"],
          `${file} must select dev-install`,
        );
      });
    }
    await t.test("unrelated service stays off dev-install", () => {
      assert.deepEqual(selectedLanes(change("services/example/src/query.ts")), [
        "integration",
      ]);
    });
  },
);

concurrentTest(
  "added and deleted paths use the graph only for mapped source, tests and docs",
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-paths-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const source = "services/example/src/added.ts";
    const unit = "tests/added.test.mjs";
    const fixtures = {
      "package.json": "{}",
      "compose.full.yaml": "services: {}",
      "Dockerfile.example": "COPY services/example ./services/example",
      "infra/helm/values.yaml": "enabled: true",
      "services/example/package.json": '{"name":"@wasalx/example"}',
      "services/example/migrations/0001_first.sql": "SELECT 1;",
      "services/example/Dockerfile": "FROM scratch",
      [source]: "export const added = 1;",
      "lib/unmapped.ts": "export const unused = 1;",
      "lib/settings.config.ts": "export default {};",
      "app/view.module.css": ".view {}",
      "docs/guide.md": "# Guide",
      "tests/helpers/shared.mjs": "export const shared = 1;",
      "scripts/tool.mjs": "export const tool = 1;",
      "scripts/validate-infra.sh":
        "cat compose.full.yaml Dockerfile.example infra/helm/values.yaml",
      "scripts/test-postgres-integration.mjs": 'import "@wasalx/example";',
      [unit]:
        'import "../scripts/tool.mjs"; import "./helpers/shared.mjs"; import "../lib/removed.ts"; read("app/view.module.css");',
      ".github/workflows/ci.yml": "name: CI",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const tracked = new Set(Object.keys(fixtures));
    const planChanges = createSelectionPlanner(tracked, cwd);

    for (const status of ["A", "D"]) {
      for (const [file, lanes] of [
        [source, ["integration"]],
        [unit, []],
        ["app/view.module.css", []],
        ["docs/guide.md", []],
      ]) {
        // A deleted file is absent from both the checkout and the tracked set.
        const plan =
          status === "A"
            ? planChanges([{ status, file }])
            : (() => {
                const remaining = new Set(tracked);
                remaining.delete(file);
                rmSync(join(cwd, file));
                try {
                  return createSelectionPlanner(
                    remaining,
                    cwd,
                  )([{ status, file }]);
                } finally {
                  write(join(cwd, file), fixtures[file]);
                }
              })();
        assert.deepEqual(selectedLanes(plan), lanes, `${status} ${file}`);
        assert.equal(plan.checks, true, `${status} ${file}`);
      }
      for (const file of [
        ".github/workflows/ci.yml",
        "compose.full.yaml",
        "Dockerfile.example",
        "services/example/Dockerfile",
        "infra/helm/values.yaml",
        "services/example/migrations/0001_first.sql",
        "lib/settings.config.ts",
        "scripts/tool.mjs",
        "tests/helpers/shared.mjs",
        "lib/unmapped.ts",
      ])
        assert.equal(
          planChanges([{ status, file }]).full,
          true,
          `${status} ${file}`,
        );
    }
    // A deleted module that a remaining file still imports stays mapped.
    assert.equal(
      planChanges([{ status: "D", file: "lib/removed.ts" }]).full,
      false,
    );
    assert.equal(
      planChanges([{ status: "D", file: "lib/never-used.ts" }]).full,
      true,
    );
    for (const status of ["T", "R100", "U"])
      assert.equal(planChanges([{ status, file: source }]).full, true, status);
    // One structural path keeps the whole diff on the full suite.
    assert.equal(
      planChanges([
        { status: "A", file: source },
        { status: "A", file: "compose.full.yaml" },
      ]).full,
      true,
    );
  },
);

concurrentTest(
  "infra and dev-install skip workspaces that their runners never build",
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-built-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const manifest = (name, dependency) =>
      JSON.stringify({
        name: `@wasalx/${name}`,
        dependencies: dependency ? { [`@wasalx/${dependency}`]: "*" } : {},
      });
    const fixtures = {
      "compose.full.yaml": "dockerfile: Dockerfile.api\n",
      "Dockerfile.api":
        "COPY services ./services\nRUN pnpm --filter @wasalx/api --filter @wasalx/mailer build\n",
      "services/api/package.json": manifest("api"),
      "services/api/src/handler.ts": "export const handler = 1;",
      "services/api/src/rules.json": "{}",
      "services/api/healthcheck.mjs": "process.exit(0);",
      "services/api/migrations/0001_first.sql": "SELECT 1;",
      "services/mailer/package.json": manifest("mailer", "shared"),
      "services/mailer/src/main.ts": 'import "@wasalx/shared";',
      "packages/shared/package.json": manifest("shared"),
      "packages/shared/src/index.ts": "export const shared = 1;",
      "scripts/validate-infra.sh": "cat compose.full.yaml",
      "scripts/dev-install/startup-preflight.test.mjs":
        'const run = "services/mailer/dist/main.js"; read("compose.full.yaml");',
      "scripts/test-postgres-integration.mjs":
        'import "@wasalx/api"; import "@wasalx/mailer";',
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const planChanges = createSelectionPlanner(
      new Set(Object.keys(fixtures)),
      cwd,
    );
    const both = ["infra", "dev-install"];
    for (const [file, lanes] of [
      ["services/api/src/handler.ts", []],
      ["services/mailer/src/main.ts", ["dev-install"]],
      ["packages/shared/src/index.ts", ["dev-install"]],
      // Only modules are exempt. Other image inputs keep their lanes.
      ["services/api/src/rules.json", both],
      ["services/api/healthcheck.mjs", both],
      ["services/api/migrations/0001_first.sql", both],
      ["Dockerfile.api", both],
      ["compose.full.yaml", both],
    ])
      assert.deepEqual(
        selectedLanes(planChanges([{ status: "M", file }])).filter((lane) =>
          both.includes(lane),
        ),
        lanes,
        file,
      );
  },
);

concurrentTest(
  "single-file changes in the PR tree reach only affected lanes",
  async (t) => {
    const cwd = (
      await gitAsync(process.cwd(), "rev-parse", "--show-toplevel")
    ).trim();
    const tracked = new Set(
      (await gitAsync(cwd, "ls-files", "-z")).split("\0").filter(Boolean),
    );
    const planChanges = createSelectionPlanner(tracked, cwd);
    let comparisons = 0;
    const modify = (file) => {
      assert(tracked.has(file), `expected a tracked file: ${file}`);
      comparisons += 1;
      return planChanges([{ status: "M", file }]);
    };
    const application = (lanes) =>
      assert(lanes.includes("application-e2e"), lanes.join(", "));
    const onlyApplication = (lanes) =>
      assert.deepEqual(lanes, ["application-e2e"]);
    const integration = (lanes) =>
      assert(lanes.includes("integration"), lanes.join(", "));
    const portalHttp = (lanes) =>
      assert(lanes.includes("portal-http"), lanes.join(", "));
    const devInstall = (lanes) =>
      assert(lanes.includes("dev-install"), lanes.join(", "));
    const infra = (lanes) => assert(lanes.includes("infra"), lanes.join(", "));
    const storybook = (lanes) =>
      assert(lanes.includes("storybook"), lanes.join(", "));
    const zammad = (lanes) =>
      assert(lanes.includes("zammad"), lanes.join(", "));
    const noInstaller = (lanes) =>
      assert(
        !lanes.includes("infra") && !lanes.includes("dev-install"),
        lanes.join(", "),
      );
    const noPortalHttp = (lanes) =>
      assert(!lanes.includes("portal-http"), lanes.join(", "));
    const cases = [
      ["tests/native-close-rails-scenario.rb", zammad],
      ["release/installer-images.json", zammad],
      ["tests/e2e/team-actions.fixture.ts", onlyApplication],
      [
        "app/api/team/route.ts",
        (lanes) => {
          application(lanes);
          assert.deepEqual(lanes, [
            "integration",
            "portal-http",
            "application-e2e",
          ]);
        },
      ],
      [
        "app/platform/page.tsx",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
        },
      ],
      [
        "app/api/connections/[id]/disconnect/route.ts",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
        },
      ],
      [
        "public/favicon.svg",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          devInstall(lanes);
        },
      ],
      [
        "worker/index.ts",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          application(lanes);
        },
      ],
      [
        "lib/portal-security.ts",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          application(lanes);
        },
      ],
      [
        "hosting.json",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          application(lanes);
        },
      ],
      [
        "build/sites-vite-plugin.ts",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          application(lanes);
        },
      ],
      [
        "drizzle/meta/_journal.json",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          application(lanes);
        },
      ],
      [
        "tests/app-first-load-js-budget.json",
        (lanes) => {
          assert.deepEqual(lanes, ["integration", "portal-http"]);
        },
      ],
      [
        "tests/rendered-html.test.mjs",
        (lanes) => {
          assert.deepEqual(lanes, ["integration", "portal-http"]);
        },
      ],
      [
        "tests/portal-security-headers.test.mjs",
        (lanes) => {
          assert.deepEqual(lanes, ["integration", "portal-http"]);
        },
      ],
      [
        "tests/multitenant-e2e.test.mjs",
        (lanes) => {
          integration(lanes);
          noPortalHttp(lanes);
        },
      ],
      [
        "tests/support/notion-token-provider.fixture.mjs",
        (lanes) => assert.deepEqual(lanes, ["integration"]),
      ],
      [
        "tests/support/compose-readiness.mjs",
        (lanes) => assert.deepEqual(lanes, ["integration", "dev-install"]),
      ],
      [
        "scripts/release/installer-nightly.sh",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/dev-install/test-container-sandbox.mjs",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/dev-install/test_pull_agent.py",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/dev-install/pull-verify.mjs",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/dev-install/startup-preflight.test.mjs",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/test-docker-stack.sh",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/dev-install/smtp-sink.mjs",
        (lanes) => assert.deepEqual(lanes, ["dev-install"]),
      ],
      [
        "scripts/contracts/smtp-simulation-server.mjs",
        (lanes) =>
          assert.deepEqual(lanes, ["keycloak-identity", "dev-install"]),
      ],
      [
        "app/fonts/LICENSE.txt",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          devInstall(lanes);
        },
      ],
      [
        "infra/docker/full/keycloak/themes/wasalx/login/theme.properties",
        (lanes) => {
          integration(lanes);
          devInstall(lanes);
        },
      ],
      [
        "app/platform/PlatformConsole.tsx",
        (lanes) => {
          application(lanes);
          portalHttp(lanes);
        },
      ],
      [
        "app/page.tsx",
        (lanes) => {
          application(lanes);
          portalHttp(lanes);
        },
      ],
      [
        "app/not-found.tsx",
        (lanes) => {
          application(lanes);
          portalHttp(lanes);
        },
      ],
      [
        "services/control-api/src/audit.ts",
        (lanes) => {
          application(lanes);
          integration(lanes);
          noPortalHttp(lanes);
          noInstaller(lanes);
        },
      ],
      [
        "services/control-api/src/native-membership.service.ts",
        (lanes) => {
          integration(lanes);
          noInstaller(lanes);
        },
      ],
      [
        "lib/domain.ts",
        (lanes) => {
          devInstall(lanes);
          assert(!lanes.includes("infra"), lanes.join(", "));
        },
      ],
      [
        "services/connector-worker/src/repository.ts",
        (lanes) => {
          integration(lanes);
          noInstaller(lanes);
        },
      ],
      // The startup preflight builds and runs this service.
      [
        "services/invitation-mailer/src/main.ts",
        (lanes) => {
          devInstall(lanes);
          assert(!lanes.includes("infra"), lanes.join(", "));
        },
      ],
      [
        "services/control-api/migrations/0001_control_plane.sql",
        (lanes) => {
          infra(lanes);
          devInstall(lanes);
        },
      ],
      [
        "compose.full.yaml",
        (lanes) => {
          infra(lanes);
          devInstall(lanes);
        },
      ],
      [
        "Dockerfile.control-api",
        (lanes) => {
          infra(lanes);
          devInstall(lanes);
        },
      ],
      ["infra/terraform/main.tf", infra],
      [
        "docs/control-api-pagination.md",
        (lanes) => assert.deepEqual(lanes, []),
      ],
      [
        "infra/helm/wasalx/values.yaml",
        (lanes) => {
          assert.deepEqual(lanes, ["infra"]);
          noPortalHttp(lanes);
        },
      ],
      [
        "services/workspace-provider/src/repository.ts",
        (lanes) => {
          assert(
            lanes.includes("integration") && lanes.length <= 3,
            lanes.join(", "),
          );
          noPortalHttp(lanes);
        },
      ],
      [
        "next-env.d.ts",
        (lanes) => {
          integration(lanes);
          application(lanes);
          zammad(lanes);
          infra(lanes);
          devInstall(lanes);
        },
      ],
      [
        ".env.example",
        (lanes) => {
          assert.deepEqual(lanes, ["integration", "dev-install"]);
        },
      ],
      [
        "app/Groups.tsx",
        (lanes) => {
          integration(lanes);
          portalHttp(lanes);
          application(lanes);
          storybook(lanes);
        },
      ],
      [
        "infra/docker/full/postgres/seed.sql",
        (lanes) => {
          integration(lanes);
          application(lanes);
          zammad(lanes);
          infra(lanes);
          devInstall(lanes);
        },
      ],
      [
        "packages/core/src/delivery.ts",
        (lanes) => {
          integration(lanes);
          application(lanes);
          zammad(lanes);
          // The invitation mailer that dev-install builds depends on this package.
          devInstall(lanes);
          assert(!lanes.includes("infra"), lanes.join(", "));
        },
      ],
    ];
    for (const [file, check] of cases) {
      await t.test(file, (subtest) => {
        const plan = modify(file);
        const lanes = selectedLanes(plan);
        subtest.diagnostic(`${file}: ${lanes.join(", ") || "no lanes"}`);
        check(lanes);
      });
    }
    // Every shared test helper is pinned to the exact lanes that reach it. Most
    // reach them through dependencyGraph(): spec and fixture imports, spawned
    // browser journeys, runner path tokens and the Zammad workflow's --import
    // preload. operator-input-fixtures.mjs is also a direct integration seed.
    // An empty list is a source-reading helper that only unit tests import: the
    // checks job maps it and no lane runs it. A new helper must be added here.
    const helperLanes = {
      "tests/helpers/account-page.mjs": ["integration"],
      "tests/helpers/admin-bridge-fixture.mjs": [
        "integration",
        "application-e2e",
        "storybook",
      ],
      "tests/helpers/axe.ts": ["application-e2e"],
      "tests/helpers/bots-source.mjs": [],
      "tests/helpers/browser-readiness.mjs": [
        "integration",
        "application-e2e",
        "keycloak-identity",
        "storybook",
        "zammad",
      ],
      "tests/helpers/css-source.mjs": [],
      "tests/helpers/customers-source.mjs": [],
      "tests/helpers/meta-simulation-fixture.mjs": ["integration", "zammad"],
      "tests/helpers/number-sections.ts": ["application-e2e"],
      "tests/helpers/operator-input-fixtures.mjs": [
        "integration",
        "zammad",
        "dev-install",
      ],
      "tests/helpers/public-browser-trace.py": ["application-e2e", "storybook"],
      "tests/helpers/quality-workflow-fixture.mjs": [],
      "tests/helpers/setup-workspace.mjs": ["application-e2e"],
      "tests/helpers/synthetic-browser-trace.mjs": ["storybook"],
      "tests/helpers/tenant-lanes.mjs": [],
      "tests/helpers/tenant-portal-source.mjs": [],
      "tests/helpers/x-mock-dispatcher.mjs": [],
    };
    await t.test("every tests/helpers file has pinned lanes", () => {
      assert.deepEqual(
        [...tracked].filter((file) => file.startsWith("tests/helpers/")).sort(),
        Object.keys(helperLanes).sort(),
      );
    });
    for (const [file, expected] of Object.entries(helperLanes)) {
      await t.test(file, (subtest) => {
        const lanes = selectedLanes(modify(file));
        subtest.diagnostic(`${file}: ${lanes.join(", ") || "no lanes"}`);
        assert.deepEqual(lanes, expected);
      });
    }
    for (const sharedConfig of ["vite.config.ts", "next.config.ts"]) {
      await t.test(`${sharedConfig} selects full tier`, () => {
        const plan = modify(sharedConfig);
        assert.equal(plan.full, true, plan.reason);
        assert.equal(plan.checks, true);
      });
    }
    await t.test("zero orphan unit tests and 100% shard coverage", () => {
      const unitFiles = discoverUnitTests(cwd, tracked);
      assert(unitFiles.length > 0, "unitFiles must be non-empty");
      const unitSet = new Set(unitFiles);
      assert.equal(
        unitSet.size,
        unitFiles.length,
        "unitFiles must not contain duplicates",
      );
      for (const file of unitFiles) {
        assert(tracked.has(file), `unitFiles entry must be tracked: ${file}`);
      }
      const timings = JSON.parse(
        readFileSync(join(cwd, "scripts/hosted-ci-timings.json"), "utf8"),
      );
      const weight = (file) =>
        Object.hasOwn(timings.filesMs, file)
          ? timings.filesMs[file]
          : timings.defaultMs;
      const shards = Array.from({ length: 4 }, (_, index) => ({
        files: [],
        duration: index === 0 ? BigInt(timings.firstShardSetupMs * 4) : 0n,
      }));
      for (const file of [...unitSet].sort(
        (a, b) => weight(b) - weight(a) || a.localeCompare(b, "en"),
      )) {
        const next = shards.reduce((lightest, candidate) =>
          candidate.duration < lightest.duration ? candidate : lightest,
        );
        next.files.push(file);
        next.duration += BigInt(weight(file));
      }
      assert(shards.every((shard) => shard.files.length > 0));
      const combined = shards.flatMap((shard) => shard.files);
      assert.equal(new Set(combined).size, combined.length);
      assert.deepEqual(
        combined.sort(),
        [...unitSet].sort(),
        "unit shards 1/4 through 4/4 must provide 100% coverage of unitFiles",
      );
      const config = JSON.parse(
        readFileSync(join(cwd, "scripts/hosted-ci-config.json"), "utf8"),
      );
      const isOwnedTest = (file) =>
        file.startsWith("tests/") &&
        !file.startsWith("tests/zammad-sidebar-component/") &&
        /\.test\.(?:mjs|cjs|js|ts|mts|cts|tsx)$/u.test(file);
      const orphans = [...tracked].filter((file) => {
        if (!isOwnedTest(file)) return false;
        if (unitSet.has(file) || Object.hasOwn(config.unitAllowlist, file))
          return false;
        if (
          config.excludedPatterns.some((pattern) => matchesGlob(file, pattern))
        )
          return false;
        // Non-unit, non-excluded test files are collected by the Collection leg
        // and must be mapped by the selector (never orphaned).
        const plan = planChanges([{ status: "M", file }]);
        return plan.full === true && plan.reason.startsWith("unmapped input");
      });
      assert.deepEqual(orphans, [], "every tracked test file must be owned");
    });
    await t.test(
      "changes sparse-checkout includes every selector and test input",
      async () => {
        const ciYaml = readFileSync(
          join(cwd, ".github/workflows/ci.yml"),
          "utf8",
        );
        const sparseCheckout = await readChangesSparseCheckout(ciYaml);
        const rules = normalizeSparseRules(sparseCheckout);
        assert(
          rules.length > 0,
          "ci.yml changes job must declare sparse-checkout patterns",
        );
        const ruleDir = mkdtempSync(join(tmpdir(), "ci-sparse-rules-"));
        try {
          const rulesFile = join(ruleDir, "sparse-rules");
          writeFileSync(rulesFile, rules.join("\n") + "\n");
          const needed = [...tracked].filter(
            (file) =>
              /\.(?:[cm]?[jt]sx?|py|rb|sh|css|[jt]oml|json|ya?ml|hcl)$/u.test(
                file,
              ) ||
              /(?:^|\/)Dockerfile(?:\.|$)/u.test(file) ||
              file === "docs/runbooks/held-oneshot-prereqs.json",
          );
          const included = new Set(
            execFileSync(
              "git",
              [
                "sparse-checkout",
                "check-rules",
                "--no-cone",
                "--rules-file",
                rulesFile,
              ],
              {
                cwd,
                input: needed.join("\n") + "\n",
                encoding: "utf8",
                maxBuffer: 8 * 1024 * 1024,
                windowsHide: true,
              },
            )
              .split(/\r?\n/u)
              .filter(Boolean),
          );
          const missing = needed.filter((file) => !included.has(file));
          assert.deepEqual(
            missing,
            [],
            "changes sparse-checkout must not exclude selector-readable files",
          );
        } finally {
          rmSync(ruleDir, { recursive: true, force: true });
        }
      },
    );
    t.diagnostic(`One full-tree planner for ${comparisons} path cases`);
  },
);

concurrentTest(
  "check:changed shares ci-selection for inert docs, affected modules, and fail-open triggers",
  (t) => {
    const pkgJson = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    );
    assert.equal(
      pkgJson.scripts?.["check:changed"],
      "node scripts/check-changed.mjs",
      "package.json must wire check:changed to scripts/check-changed.mjs",
    );

    const cwd = mkdtempSync(join(tmpdir(), "check-changed-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const fixtures = {
      "package.json": "{}",
      "docs/guide.md": "# Guide\n",
      "services/example/package.json": '{"name":"@wasalx/example"}',
      "services/example/src/query.ts": "export const query = 1;",
      "scripts/test-postgres-integration.mjs": 'import "@wasalx/example";',
      "packages/zammad/src/client.ts": "export const zammadClient = true;",
      "lib/orphan.ts": "export const orphan = 1;",
      "lib/format.ts": 'export { pad } from "./pad.ts";',
      "lib/pad.ts": "export const pad = 1;",
      "app/listed/panel.tsx": "export const panel = 1;",
      "app/listed/unread.tsx": "export const unread = 1;",
      // Another runner reaches these files, so only the unit graph can miss them.
      "tests/other-runner.test.mjs":
        'import "../lib/orphan.ts";\nimport "../app/listed/unread.tsx";\nimport "../app/composed/Home.tsx";\nimport "../app/composed/Report.tsx";\nimport "../app/composed/Rooted.tsx";\nimport "../app/api/items/route.ts";\nimport "../lib/widgets/index.ts";\nimport "../app/widgets/index.tsx";\nimport "../app/other/Home.tsx";',
      "tests/domain.test.ts": "export const ok = true;",
      "tests/query.test.mjs":
        'import "../services/example/dist/query.js";\nimport "../services/example/src/query.ts";',
      "tests/format.test.ts": 'import "../lib/format.ts";',
      "tests/panel.test.ts": 'import "../app/listed/panel.tsx";',
      "tests/listing.test.mjs":
        'import { readdir } from "node:fs/promises";\nawait readdir(new URL("../app/listed/", import.meta.url));',
      "tests/ruby-names.test.mjs":
        'execFileSync("git", ["ls-files", "-z", "--", "tests"]);\nspawnSync("ruby", ["-c"]);',
      "tests/ruby-backed.test.mjs":
        'import "./helpers/run-ruby.mjs";\nimport "../lib/render.ts";',
      "tests/addon.test.mjs":
        'import "../lib/addon.ts";\nreadFile(new URL("../.zammad-addon/pin.json", import.meta.url));',
      "lib/addon.ts": "export const addon = 1;",
      "app/composed/Home.tsx": "export const home = 1;",
      "app/composed/Report.tsx": "export const report = 1;",
      "app/composed/Rooted.tsx": "export const rooted = 1;",
      // These share only a file name with the paths that the tests below quote.
      "app/api/items/route.ts": "export const items = 1;",
      "lib/widgets/index.ts": "export const widgets = 1;",
      "app/widgets/index.tsx": "export const widget = 1;",
      "app/other/Home.tsx": "export const other = 1;",
      "app/api/known/route.ts": "export const known = 1;",
      "tests/basenames.test.mjs":
        'load("../route.ts");\nload("./index.ts");\nload("/index.tsx");\nload(`../app/unrelated/${name}`);',
      "tests/known-route.test.mjs": 'import "../app/api/known/route.ts";',
      "tests/rooted.test.mjs": 'load("/app/composed/Rooted.tsx");',
      "tests/composed.test.mjs":
        'for (const file of ["Home.tsx"]) load(`/app/composed/${file}`);\nread(`../app/composed/${"Report"}.tsx`);',
      "tests/helpers/run-ruby.mjs":
        'spawnSync("python3", ["scripts/render.py"]);',
      "scripts/render.py": 'run(["ruby", "-rjson"])',
      "lib/render.ts": "export const backed = 1;",
      "scripts/test-unit.mjs": `export const unitFiles = ${JSON.stringify([
        "tests/domain.test.ts",
        "tests/query.test.mjs",
        "tests/format.test.ts",
        "tests/panel.test.ts",
        "tests/listing.test.mjs",
        "tests/ruby-names.test.mjs",
        "tests/ruby-backed.test.mjs",
        "tests/addon.test.mjs",
        "tests/composed.test.mjs",
        "tests/basenames.test.mjs",
        "tests/known-route.test.mjs",
        "tests/rooted.test.mjs",
        "tests/zammad-integration-contract.test.ts",
      ])};`,
      "scripts/hosted-ci-config.json": JSON.stringify({
        unitAllowlist: {
          "tests/other-runner.test.mjs": {
            runner: "other-runner",
            reason: "Runs in its dedicated runner.",
          },
        },
        excludedPatterns: [],
      }),
      "tests/zammad-integration-contract.test.ts":
        'import "../packages/zammad/src/client.ts";\nexport const zammad = true;',
      "tests/native-close-rails-scenario.rb": "require 'minitest/autorun'\n",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const tracked = new Set(Object.keys(fixtures));
    const planner = createSelectionPlanner(tracked, cwd);

    const runDry = (argv, changes) => {
      let out = "";
      let err = "";
      let executed = false;
      const code = runCheckChanged(argv, {
        cwd,
        changes,
        tracked,
        planner,
        stdout: {
          write: (chunk) => {
            out += chunk;
          },
        },
        stderr: {
          write: (chunk) => {
            err += chunk;
          },
        },
        execute: () => {
          executed = true;
          return { status: 0 };
        },
      });
      return { code, out, err, executed };
    };

    const inert = runDry(
      ["--dry-run"],
      [{ status: "M", file: "docs/guide.md" }],
    );
    assert.equal(inert.code, 0, inert.err);
    assert.equal(inert.executed, false);
    assert.match(
      inert.out,
      /Selection: skip \(verified diff and dependency graph\)/u,
    );
    assert.match(inert.out, /Checks: none/u);

    const affected = runDry(
      ["--json"],
      [{ status: "M", file: "services/example/src/query.ts" }],
    );
    assert.equal(affected.code, 0, affected.err);
    assert.equal(affected.executed, false);
    const affectedPlan = JSON.parse(affected.out);
    assert.equal(affectedPlan.full, false);
    assert.equal(affectedPlan.checks, true);
    assert.equal(affectedPlan.requiresRuby, false);
    assert.deepEqual(affectedPlan.lanes, ["integration"]);
    const unitRun = (...files) => [
      ["pnpm", "run", "lint"],
      ["pnpm", "run", "typecheck"],
      [
        "node",
        "--experimental-strip-types",
        "--import",
        "./tests/helpers/operator-input-fixtures.mjs",
        "--test",
        "--test-concurrency=4",
        ...files,
      ],
    ];
    const fullRun = [
      ["pnpm", "run", "lint"],
      ["pnpm", "run", "typecheck"],
      ["pnpm", "run", "test:unit"],
    ];
    assert.deepEqual(affectedPlan.commands, unitRun("tests/query.test.mjs"));

    // A TypeScript source edit runs its unit tests, or all of them, never none.
    const planFor = (...files) => {
      const run = runDry(
        ["--json"],
        files.map((file) => ({ status: "M", file })),
      );
      assert.equal(run.code, 0, run.err);
      const plan = JSON.parse(run.out);
      assert.equal(plan.full, false, plan.reason);
      return plan;
    };
    for (const [files, tests] of [
      [["lib/pad.ts"], ["tests/format.test.ts"]],
      [["app/composed/Home.tsx"], ["tests/composed.test.mjs"]],
      [["app/composed/Report.tsx"], ["tests/composed.test.mjs"]],
      [["app/composed/Rooted.tsx"], ["tests/rooted.test.mjs"]],
      // A shared file name still adds its test when another test proves coverage.
      [
        ["app/api/known/route.ts"],
        ["tests/basenames.test.mjs", "tests/known-route.test.mjs"],
      ],
      [
        ["app/listed/panel.tsx"],
        ["tests/listing.test.mjs", "tests/panel.test.ts"],
      ],
      [
        ["lib/pad.ts", "services/example/src/query.ts"],
        ["tests/format.test.ts", "tests/query.test.mjs"],
      ],
    ]) {
      const plan = planFor(...files);
      assert.equal(plan.requiresRuby, false, plan.unitReason);
      assert.deepEqual(plan.commands, unitRun(...tests), files.join());
    }
    for (const [files, reason] of [
      [["lib/orphan.ts"], /^no proven unit test/u],
      [["lib/pad.ts", "lib/orphan.ts"], /^no proven unit/u],
      // A test that only lists the directory does not prove coverage.
      [["app/listed/unread.tsx"], /^no proven unit test/u],
      // Nor does a test that only quotes the same file name.
      [["app/api/items/route.ts"], /^no proven unit test/u],
      [["lib/widgets/index.ts"], /^no proven unit test/u],
      [["app/widgets/index.tsx"], /^no proven unit test/u],
      [["app/other/Home.tsx"], /^no proven unit test/u],
      [["app/composed/Home.tsx", "app/other/Home.tsx"], /^no proven unit/u],
      [["lib/render.ts"], /needs Ruby .*\(tests\/ruby-backed\.test\.mjs\)/u],
      [["lib/addon.ts"], /add-on \(tests\/addon\.test\.mjs\)/u],
    ]) {
      const plan = planFor(...files);
      assert.equal(plan.requiresRuby, true, files.join());
      assert.match(plan.unitReason, reason);
      assert.deepEqual(plan.commands, fullRun, files.join());
    }

    for (const status of ["A", "D"]) {
      const { files, reason } = planner.unitTests([
        { status: "M", file: "lib/pad.ts" },
        { status, file: "lib/format.ts" },
      ]);
      assert.equal(files, null, status);
      assert.match(reason, /^added or deleted file/u);
    }

    // Discovery is independent of runner source text, so a runner edit remains fail-closed.
    const { files: runnerFiles, reason: runnerReason } = planner.unitTests([
      { status: "M", file: "scripts/test-unit.mjs" },
    ]);
    assert.equal(runnerFiles, null);
    assert.match(runnerReason, /unit discovery runner changed/u);

    const pureTsTest = runDry(
      ["--json"],
      [{ status: "M", file: "tests/domain.test.ts" }],
    );
    assert.equal(pureTsTest.code, 0, pureTsTest.err);
    const pureTsTestPlan = JSON.parse(pureTsTest.out);
    assert.equal(pureTsTestPlan.full, false);
    assert.equal(pureTsTestPlan.checks, true);
    assert.equal(pureTsTestPlan.requiresRuby, false);
    assert.deepEqual(pureTsTestPlan.commands, unitRun("tests/domain.test.ts"));

    const zammadTs = runDry(
      ["--json"],
      [{ status: "M", file: "tests/zammad-integration-contract.test.ts" }],
    );
    assert.equal(zammadTs.code, 0, zammadTs.err);
    const zammadTsPlan = JSON.parse(zammadTs.out);
    assert.equal(zammadTsPlan.requiresRuby, true);
    assert.deepEqual(zammadTsPlan.commands, [
      ["pnpm", "run", "lint"],
      ["pnpm", "run", "typecheck"],
      ["pnpm", "run", "test:unit"],
    ]);

    const zammadDirTs = runDry(
      ["--json"],
      [{ status: "M", file: "packages/zammad/src/client.ts" }],
    );
    assert.equal(zammadDirTs.code, 0, zammadDirTs.err);
    const zammadDirTsPlan = JSON.parse(zammadDirTs.out);
    assert.equal(zammadDirTsPlan.full, false);
    assert.equal(zammadDirTsPlan.checks, true);
    assert.equal(zammadDirTsPlan.requiresRuby, true);
    assert.deepEqual(zammadDirTsPlan.commands, [
      ["pnpm", "run", "lint"],
      ["pnpm", "run", "typecheck"],
      ["pnpm", "run", "test:unit"],
    ]);

    const rubyChange = runDry(
      ["--json"],
      [{ status: "M", file: "tests/native-close-rails-scenario.rb" }],
    );
    assert.equal(rubyChange.code, 0, rubyChange.err);
    const rubyChangePlan = JSON.parse(rubyChange.out);
    assert.equal(rubyChangePlan.requiresRuby, true);
    assert.deepEqual(rubyChangePlan.commands, [
      ["pnpm", "run", "lint"],
      ["pnpm", "run", "typecheck"],
      ["pnpm", "run", "test:unit"],
    ]);

    assert.equal(
      requiresRubyToolchain(
        { full: false, checks: true, lanes: { zammad: true } },
        [{ status: "M", file: "services/control-api/src/audit.ts" }],
      ),
      false,
    );
    for (const file of [
      "packages/zammad/src/client.ts",
      "app/api/zammad/routing-sync/route.ts",
      "packages\\zammad\\src\\client.ts",
      "services/ruby-bridge/src/index.ts",
    ]) {
      assert.equal(
        requiresRubyToolchain({ full: false, checks: true, lanes: {} }, [
          { status: "M", file },
        ]),
        true,
        file,
      );
    }
    assert.equal(
      requiresRubyToolchain({ full: false, checks: true, lanes: {} }, [
        { status: "M", file: "app/Groups.tsx" },
        { status: "M", file: "tests/native-close-rails-scenario.rb" },
      ]),
      true,
    );
    assert.equal(
      requiresRubyToolchain({ full: true, checks: true, lanes: {} }, [
        { status: "M", file: "app/Groups.tsx" },
      ]),
      true,
    );
    assert.equal(
      requiresRubyToolchain({ full: false, checks: false, lanes: {} }, [
        { status: "M", file: "docs/guide.md" },
      ]),
      false,
    );

    const globalTrigger = runDry(
      ["--dry-run"],
      [{ status: "M", file: "package.json" }],
    );
    assert.equal(globalTrigger.code, 0, globalTrigger.err);
    assert.equal(globalTrigger.executed, false);
    assert.match(
      globalTrigger.out,
      /Selection: full \(shared or structural input changed \(package\.json\)\)/u,
    );
    assert.match(globalTrigger.out, /pnpm run test:unit/u);

    const clean = runDry(["--json"], []);
    assert.equal(clean.code, 0, clean.err);
    assert.deepEqual(JSON.parse(clean.out).commands, []);
    assert.equal(JSON.parse(clean.out).reason, "no changed files");

    const failOpen = planLocalChecks({ cwd, base: "0".repeat(40) });
    assert.equal(failOpen.full, true);
    assert.equal(failOpen.checks, true);
    assert.match(failOpen.reason, /^selection unavailable/u);

    const badArg = runDry(["--unknown-flag"], []);
    assert.equal(badArg.code, 2);
    assert.match(badArg.err, /Unknown argument/u);
  },
);

concurrentTest(
  "selection traces multiline JS/TS imports without lane escape",
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-selection-multiline-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const fixtures = {
      "package.json": "{}",
      "scripts/test-postgres-integration.mjs": `
import defaultHelper, {
  namedHelper,
} from "../tests/multiline-default-named.test.mjs";
import { fromNewline } from
  "../tests/multiline-from-path.test.mjs";
import
  afterImport from "../tests/multiline-after-import.test.mjs";
import *
  as starNamespace from "../tests/multiline-star-as.test.mjs";
import
  "../tests/multiline-bare-import.test.mjs";
export {
  reexported,
} from
  "../tests/multiline-export-from.test.mjs";
console.log(defaultHelper, namedHelper, fromNewline, afterImport, starNamespace);
`,
      "tests/multiline-default-named.test.mjs":
        "export default 1; export const namedHelper = 2;",
      "tests/multiline-from-path.test.mjs": "export const fromNewline = 3;",
      "tests/multiline-after-import.test.mjs": "export default 4;",
      "tests/multiline-star-as.test.mjs": "export const star = 5;",
      "tests/multiline-bare-import.test.mjs": "export const bare = 6;",
      "tests/multiline-export-from.test.mjs": "export const reexported = 7;",
    };
    for (const [file, contents] of Object.entries(fixtures))
      write(join(cwd, file), contents);
    const planChanges = createSelectionPlanner(
      new Set(Object.keys(fixtures)),
      cwd,
    );
    const change = (file) => planChanges([{ status: "M", file }]);

    for (const file of [
      "tests/multiline-default-named.test.mjs",
      "tests/multiline-from-path.test.mjs",
      "tests/multiline-after-import.test.mjs",
      "tests/multiline-star-as.test.mjs",
      "tests/multiline-bare-import.test.mjs",
      "tests/multiline-export-from.test.mjs",
    ]) {
      assert.deepEqual(
        selectedLanes(change(file)),
        ["integration"],
        `${file} must select integration via multiline import`,
      );
    }
  },
);

concurrentTest(
  "the base selector stays self-contained so ci-gate can run its base copy",
  () => {
    const source = readFileSync(
      new URL("./ci-selection.mjs", import.meta.url),
      "utf8",
    );
    const specifiers = [
      ...source.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gmu),
      ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/gu),
    ].map((match) => match[1]);
    assert(specifiers.length > 0);
    assert.deepEqual(
      specifiers.filter((specifier) => !specifier.startsWith("node:")),
      [],
    );
  },
);

test("ci-selection", { concurrency: true }, async (t) => {
  await Promise.all(
    topLevelTests.map(([name, fn]) => t.test(name, { concurrency: true }, fn)),
  );
});
