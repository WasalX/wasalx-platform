import assert from "node:assert/strict";
import test from "node:test";
import {
  createSelectionPlanner,
  postgresScenarioSelection,
  selectionOutputs,
  shouldRunDevInstall,
} from "../scripts/ci-selection.mjs";
import { unitFilesNeedRubyOrAddon } from "../scripts/affected-unit-tests.mjs";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const change = (file) => ({ status: "M", file });

test("DEV install selection stays off ordinary application and test changes", () => {
  assert.equal(shouldRunDevInstall([change("app/page.tsx")]), false);
  assert.equal(
    shouldRunDevInstall([change("services/control-api/src/users.ts")]),
    false,
  );
  assert.equal(shouldRunDevInstall([change("tests/users.test.mjs")]), false);
  assert.equal(
    shouldRunDevInstall([change("scripts/dev-install/test_pull_agent.py")]),
    true,
  );
  assert.equal(
    shouldRunDevInstall([change("scripts/test-docker-stack.sh")]),
    true,
  );
  assert.equal(
    shouldRunDevInstall([
      change("tests/installer-dev-recreatability.test.mjs"),
    ]),
    true,
  );
  assert.equal(
    shouldRunDevInstall([change("infra/docker/full/portal/entrypoint.sh")]),
    true,
  );
  assert.equal(
    shouldRunDevInstall([change("services/control-api/migrations/0042.sql")]),
    true,
  );
  assert.equal(shouldRunDevInstall([change("compose.full.yaml")]), true);
  assert.equal(shouldRunDevInstall([], true), true);
});

test("affected PostgreSQL selection uses a fail-closed migration core and deterministic hints", () => {
  assert.deepEqual(
    postgresScenarioSelection([
      change("services/control-api/migrations/0042_add_rls.sql"),
    ]),
    [
      "migrations",
      "sharedCore",
      "tenantIsolation",
      "nativeRouting",
      "nativeMembership",
    ],
  );
  assert.deepEqual(
    postgresScenarioSelection([
      change("services/control-api/src/native-routing.repository.ts"),
    ]),
    ["clientRouting", "nativeRouting"],
  );
  assert.deepEqual(
    postgresScenarioSelection([
      change("services/control-api/src/http.controller.ts"),
    ]),
    [
      "migrations",
      "sharedCore",
      "tenantIsolation",
      "nativeRouting",
      "nativeMembership",
    ],
  );
  assert.deepEqual(
    postgresScenarioSelection([
      change("services/control-api/src/audit.controller.ts"),
    ]),
    [
      "migrations",
      "sharedCore",
      "tenantIsolation",
      "nativeRouting",
      "nativeMembership",
    ],
  );
  assert.deepEqual(
    postgresScenarioSelection([
      change("packages/core/src/tenant-permissions.ts"),
    ]),
    [
      "migrations",
      "sharedCore",
      "tenantIsolation",
      "nativeRouting",
      "nativeMembership",
    ],
  );
  const privacy = "services/connector-worker/src/privacy-repository.ts";
  const omni = "services/control-api/src/omnichannel-messaging.service.ts";
  const scenario = "omnichannelMessagingPrivacy";
  const core = postgresScenarioSelection([
    "services/control-api/migrations/0042_add_rls.sql",
  ]);
  const routing = "services/control-api/src/native-routing.repository.ts";
  const hints = ["metaDeletion", "privacyTargetLookup", scenario];
  assert.deepEqual(postgresScenarioSelection([privacy]), hints);
  assert.deepEqual(postgresScenarioSelection([omni]), [...core, scenario]);
  const routes = ["clientRouting", "metaDeletion", "nativeRouting"];
  assert.deepEqual(postgresScenarioSelection([privacy, routing]), [
    ...routes,
    "privacyTargetLookup",
    scenario,
  ]);
  assert.deepEqual(postgresScenarioSelection(["docs/privacy.md"]), []);
  const migration =
    "20270101003000_omnichannel_messaging_privacy_worker_grants.sql";
  const add = (file) => ({ status: "A", file });
  const plan = createSelectionPlanner(new Set(), process.cwd());
  const selector = change("scripts/ci-selection.mjs");
  const mixed = [
    add(`scripts/release/migration-reviews/${migration}.json`),
    add(`services/control-api/migrations/${migration}`),
    add("services/connector-worker/src/omnichannel-messaging-privacy.ts"),
    change("tests/omnichannel-messaging-privacy-postgres.mjs"),
  ];
  const unmapped = [change("lib/unmapped.ts"), change(privacy)];
  const closure = change("tests/workspace-closure-postgres.mjs");
  const combined = [...mixed, closure, change(routing)];
  for (const inputs of [[selector, ...mixed], mixed, unmapped, combined]) {
    const output = selectionOutputs(plan(inputs));
    assert.equal(output.full, true);
    assert.equal(output.integration, true);
    const selected = output.postgresScenarios.split(",");
    const expected = [...core, ...hints];
    if (inputs.includes(closure))
      expected.push("workspaceClosure", "clientRouting");
    assert.deepEqual(new Set(selected), new Set(expected));
    assert.equal(selected.length, new Set(selected).size);
  }
  assert.deepEqual(
    postgresScenarioSelection([
      change("services/connector-worker/src/worker.ts"),
    ]),
    [],
  );
});

test("direct PostgreSQL edits retain their exact scenarios on full PR plans", () => {
  const plan = createSelectionPlanner(new Set(), process.cwd());
  const settings = change("tests/platform-settings-postgres.mjs");
  const status = change("tests/platform-status-postgres.mjs");
  const access = change("tests/access-requests-postgres.mjs");
  for (const [file, scenario] of [
    [settings, "platformSettings"],
    [status, "platformStatus"],
    [access, "accessRequests"],
  ]) {
    assert.deepEqual(postgresScenarioSelection([file]), [scenario]);
    const output = selectionOutputs(plan([change("package.json"), file]));
    assert.equal(output.full, true);
    assert.equal(output.integration, true);
    assert.equal(output.postgresScenarios, scenario);
  }
  const migration = {
    status: "A",
    file: "services/control-api/migrations/0042.sql",
  };
  const output = selectionOutputs(
    plan([
      status,
      access,
      migration,
      settings,
      status,
      change("tests/workspace-closure-postgres.mjs"),
    ]),
  );
  assert.equal(
    output.postgresScenarios,
    [
      ...postgresScenarioSelection([migration]),
      "platformSettings",
      "platformStatus",
      "workspaceClosure",
      "accessRequests",
    ].join(","),
  );
  assert.deepEqual(
    postgresScenarioSelection(["docs/platform-status-postgres.mjs"]),
    [],
  );
});

test("provider rollback edits run sharedCore once alongside other affected scenarios", () => {
  const fixture = change("tests/workspace-provider-rollback-postgres.mjs");
  for (const input of [
    fixture,
    change("services/workspace-provider/src/migrate.ts"),
    change("services/workspace-provider/src/repository.ts"),
    change("services/workspace-provider/src/service.ts"),
  ]) {
    assert.deepEqual(postgresScenarioSelection([input]), ["sharedCore"]);
  }
  const migration = change("services/workspace-provider/migrations/0042.sql");
  assert.deepEqual(
    postgresScenarioSelection([
      fixture,
      migration,
      change("tests/workspace-closure-postgres.mjs"),
    ]),
    [...postgresScenarioSelection([migration]), "workspaceClosure"],
  );
});

test("full PR selection retains PostgreSQL coverage for added migrations", () => {
  const plan = createSelectionPlanner(new Set(), process.cwd());
  const migration = {
    status: "A",
    file: "services/workspace-provider/migrations/20270101000000_replay.sql",
  };
  const sidecar = {
    status: "A",
    file: "scripts/release/migration-reviews/20270101000000_replay.sql.json",
  };
  for (const changes of [
    [migration],
    [sidecar, migration],
    [change("package.json"), migration, sidecar],
  ]) {
    const output = selectionOutputs(plan(changes));
    assert.equal(output.full, true);
    assert.equal(output.integration, true);
    assert.equal(
      output.postgresScenarios,
      "migrations,sharedCore,tenantIsolation,nativeRouting,nativeMembership",
    );
  }
  const mixed = selectionOutputs(
    plan([
      sidecar,
      {
        ...migration,
        file: migration.file.replace("workspace-provider", "control-api"),
      },
      change("services/control-api/src/native-routing.repository.ts"),
    ]),
  );
  assert.equal(mixed.full, true);
  assert.equal(mixed.integration, true);
  assert.equal(
    mixed.postgresScenarios,
    "migrations,sharedCore,tenantIsolation,nativeRouting,nativeMembership,clientRouting",
  );
  assert.equal(
    selectionOutputs(plan([change("package.json")])).integration,
    false,
  );
});

test("generic integration lane cannot override affected PostgreSQL selection", () => {
  const output = selectionOutputs({
    full: false,
    checks: true,
    lanes: { integration: true },
    integration: false,
    postgresScenarios: [],
    reason: "verified diff and dependency graph",
  });
  assert.equal(output.integration, false);
  assert.equal(output.postgresScenarios, "");
});

test("unit Ruby and add-on setup follows selected unit files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-selection-ruby-"));
  try {
    mkdirSync(join(cwd, "tests"), { recursive: true });
    writeFileSync(
      join(cwd, "tests/pure.test.mjs"),
      "import test from 'node:test';",
    );
    writeFileSync(
      join(cwd, "tests/zammad.test.mjs"),
      "execFileSync('ruby', ['fixture.rb']);",
    );
    assert.equal(unitFilesNeedRubyOrAddon(["tests/pure.test.mjs"], cwd), false);
    assert.equal(
      unitFilesNeedRubyOrAddon(["tests/zammad.test.mjs"], cwd),
      true,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Wave 2A workflow contracts keep docs, image, and Ready PR gates explicit", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  assert.match(
    workflow,
    /types: \[opened, synchronize, reopened, ready_for_review\]/u,
  );
  assert.match(
    workflow,
    /dev-install-dryrun:\n {4}needs: \[changes, infra-validate\]/u,
  );
  assert.match(workflow, /uses: \.\/\.github\/actions\/ci-pnpm/u);
  assert.match(workflow, /\*\*\/\.dockerignore/u);
  assert.match(workflow, /infra\/docker\/full\/\*\*/u);
  assert.match(workflow, /postgres-pr-integration:/u);
  assert.match(workflow, /!github\.event\.pull_request\.draft/u);
  assert.match(workflow, /steps\.selection\.outputs\.integration/u);
  const postgresPr = workflow.slice(
    workflow.indexOf("  postgres-pr-integration:"),
    workflow.indexOf(
      "\n  portal-http:",
      workflow.indexOf("  postgres-pr-integration:"),
    ),
  );
  assert.match(
    postgresPr,
    /POSTGRES_SCENARIOS:\s*\$\{\{\s*needs\.changes\.outputs\[['"]postgres-scenarios['"]\]\s*\}\}/u,
    "the affected PostgreSQL job must read the hyphenated job output with bracket notation",
  );
  assert.doesNotMatch(
    postgresPr,
    /needs\.changes\.outputs\.postgres-scenarios/u,
    "dot notation cannot address the hyphenated PostgreSQL output",
  );
  const portal = workflow.slice(
    workflow.indexOf("  portal-http:"),
    workflow.indexOf("  portal-browser-build:"),
  );
  assert.doesNotMatch(portal, /build-portal-twice\.sh/u);
  assert.match(portal, /pnpm run build/u);
});
