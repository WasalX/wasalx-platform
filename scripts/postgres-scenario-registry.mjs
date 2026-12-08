import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Scenario timings from Actions run 45001010261, before runner setup and builds.
const postgresScenarioDefinitions = [
  // Keep the shared fixtures and the direct-identity history from before migration 0171 together.
  [
    // 88.4 s
    [
      "migrations",
      "services/control-api/src/migrate.ts",
      "tests/notion-oauth-upgrade-postgres.mjs",
      "tests/meta-routing-upgrade-postgres.mjs",
    ],
    [
      "sharedCore",
      "tests/audit-targets-postgres.mjs",
      "tests/direct-keep-open-postgres.mjs",
      "tests/group-designation-postgres.mjs",
      "tests/group-participant-dedup-postgres.mjs",
      "tests/group-quote-postgres.mjs",
      "tests/group-workspace-receipts-postgres.mjs",
      "tests/owned-work-restoration-postgres.mjs",
      "tests/participant-identity-postgres.mjs",
      "tests/review-summary-postgres.mjs",
      "tests/routing-reconnect-postgres.mjs",
      "tests/team-numbers-postgres.mjs",
      "tests/waha-renewal-postgres.mjs",
    ],
    [
      "metaDirectIdentity",
      "tests/meta-direct-identity-postgres.mjs",
      "tests/meta-routing-upgrade-postgres.mjs",
    ],
    ["metaTemplatePreparation", "tests/meta-template-preparation-postgres.mjs"],
    ["listPaging", "tests/list-paging-postgres.mjs"],
    [
      "metaAccountIdentitySuccessor",
      "tests/meta-account-identity-successor-postgres.mjs",
    ],
    ["metaCostHistoricalRepair", "tests/meta-cost-historical-postgres.mjs"],
    ["metaLegacyNullBilling", "tests/meta-account-policy-postgres.mjs"],
    ["metaCostFactInterleavings", "tests/meta-cost-interleaving-postgres.mjs"],
    ["metaAccountPolicy", "tests/meta-account-policy-postgres.mjs"],
    ["metaCostProducer", "tests/meta-cost-postgres.mjs"],
    ["metaCostTariffAdmissions", "tests/meta-cost-admission-postgres.mjs"],
    ["metaPricingObservations", "tests/meta-pricing-postgres.mjs"],
    ["metaBillingDiagnostics", "tests/meta-billing-diagnostic-postgres.mjs"],
    ["nativeRouting", "tests/native-routing-postgres.mjs"],
  ],
  [
    // 88.3 s
    ["metaLegacyMigration", "tests/meta-legacy-migration-postgres.mjs"],
    ["metaManagedSoftware", "tests/meta-managed-software-postgres.mjs"],
    [
      "metaTransitionOperatorReviews",
      "tests/meta-transition-operator-postgres.mjs",
    ],
    [
      "metaPublicTariffAcceptance",
      "tests/meta-public-tariff-acceptance-postgres.mjs",
    ],
    ["postgresLoadRecovery", "tests/postgres-load-recovery.test.mjs"],
    ["metaCostRetention", "tests/meta-cost-interleaving-postgres.mjs"],
    ["metaCostCustomerHistory", "tests/meta-cost-admission-postgres.mjs"],
    ["metaLifecycle/worker", "tests/meta-lifecycle-postgres.mjs"],
    ["qualificationFixtures", "tests/qualification-fixtures-postgres.mjs"],
  ],
  [
    // 88.2 s
    ["metaCostStatements", "tests/meta-cost-statements-postgres.mjs"],
    ["metaSignup", "tests/meta-signup-postgres.mjs"],
    ["metaDeletion", "tests/meta-deletion-postgres.mjs"],
    ["metaCostAgedExpiry", "tests/meta-cost-aged-expiry-postgres.mjs"],
    ["metaCostMoney", "tests/meta-cost-scenarios-postgres.mjs"],
    [
      "metaTransitionSuccessors",
      "tests/meta-account-transition-successor-postgres.mjs",
    ],
    ["metaCostSelectorSemantics", "tests/meta-cost-admission-postgres.mjs"],
    ["metaCostPrivacyFences", "tests/meta-cost-interleaving-postgres.mjs"],
    ["currentOperatorLocks", "tests/current-operator-locks-postgres.mjs"],
    ["nativeMembership", "tests/native-membership-postgres.mjs"],
    ["wahaWorkerModeIdempotency", "tests/waha-worker-mode-postgres.mjs"],
  ],
  [
    // 88.2 s
    ["metaCostFactAndBatchBounds", "tests/meta-cost-admission-postgres.mjs"],
    ["metaNumberRelease", "tests/meta-number-release-postgres.mjs"],
    ["metaCostSnapshotBound", "tests/meta-cost-admission-postgres.mjs"],
    [
      "metaTransitionObserverRenewal",
      "tests/meta-account-transition-observer-postgres.mjs",
    ],
    [
      "metaCostLookupPrivacy",
      "tests/meta-cost-lookup-orchestration-postgres.mjs",
    ],
    ["metaCostCausalOrders", "tests/meta-cost-scenarios-postgres.mjs"],
    ["operatorUuidReplay", "tests/operator-uuid-replay-postgres.mjs"],
    [
      "metaTransitionExecution",
      "tests/meta-account-transition-execution-postgres.mjs",
    ],
    [
      "metaCostActivationInterleaving",
      "tests/meta-cost-interleaving-postgres.mjs",
    ],
    ["metaLifecycle/consumers", "tests/meta-lifecycle-postgres.mjs"],
    ["metaLifecycle/ingress", "tests/meta-lifecycle-postgres.mjs"],
  ],
];

export const postgresScenarioGroups = postgresScenarioDefinitions.map((group) =>
  group.map(([name]) => name),
);
export const postgresScenarioInputs = Object.fromEntries(
  postgresScenarioDefinitions.flat().map(([name, ...inputs]) => [name, inputs]),
);

const registry = new Map(
  postgresScenarioGroups.flatMap((names, index) =>
    names.map((name) => [name, index + 1]),
  ),
);
assert.equal(
  registry.size,
  postgresScenarioGroups.flat().length,
  "Duplicate PostgreSQL scenario in registry",
);

export function scenarioShard(name) {
  assert(registry.has(name), "Unregistered PostgreSQL scenario: " + name);
  return registry.get(name);
}

export function parsePostgresShardArgs(args) {
  if (args.length === 0) return {};
  const [flag, selection, reportFlag, report] = args;
  if (flag === "--selected") {
    const scenarios = JSON.parse(selection ?? "null");
    assert(
      args.length === 2 || (args.length === 3 && reportFlag === "--rls-smoke"),
      "Usage: --selected '<JSON array>' [--rls-smoke]",
    );
    assert(
      Array.isArray(scenarios) && new Set(scenarios).size === scenarios.length,
      "Expected unique PostgreSQL scenarios",
    );
    for (const name of scenarios) scenarioShard(name);
    const smoke = reportFlag === "--rls-smoke";
    assert(
      smoke || scenarios.length,
      "Empty PostgreSQL selection without the RLS smoke",
    );
    assert(
      !scenarios.includes("metaDirectIdentity") ||
        scenarios.includes("migrations"),
      "Meta direct identity requires its migration history",
    );
    return { scenarios, smoke };
  }
  const match = /^([1-4])\/4$/u.exec(selection ?? "");
  if (
    flag !== "--shard" ||
    !match ||
    (args.length !== 2 &&
      (args.length !== 4 || reportFlag !== "--report" || !report))
  ) {
    throw new Error(
      "Usage: node scripts/test-postgres-integration.mjs [--shard 1/4 ... 4/4 [--report file]]",
    );
  }
  return { shard: Number(match[1]), report };
}

export function verifyPostgresShard(shard, executed) {
  const expected = postgresScenarioGroups[shard - 1];
  assert(expected, "Unknown PostgreSQL shard: " + shard);
  verifyPostgresSelection(expected, executed, " in PostgreSQL shard " + shard);
}

export function verifyPostgresSelection(expected, executed, description = "") {
  assert(Array.isArray(executed), "Missing PostgreSQL scenario list");
  assert.deepEqual(
    executed.toSorted(),
    expected.toSorted(),
    "Incomplete or duplicate coverage" + description,
  );
}

export async function verifyPostgresReports(directory) {
  const files = postgresScenarioGroups.map(
    (_, index) => "postgres-shard-" + (index + 1) + ".json",
  );
  assert.deepEqual(
    (await readdir(directory)).sort(),
    files,
    "Expected one report from each PostgreSQL shard",
  );
  for (const [index, file] of files.entries()) {
    const { shard, scenarios } = JSON.parse(
      await readFile(join(directory, file), "utf8"),
    );
    assert.equal(shard, index + 1, "PostgreSQL shard report identity mismatch");
    verifyPostgresShard(shard, scenarios);
  }
  return registry.size;
}

if (import.meta.main) {
  const count = await verifyPostgresReports(process.argv[2]);
  console.log(
    "Verified exactly-once coverage of " + count + " PostgreSQL scenarios",
  );
}
