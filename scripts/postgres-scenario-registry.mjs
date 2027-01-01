import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Scenario timings from Actions run 45001010261, before runner setup and builds.
export const postgresScenarioGroups = [
  // Keep the shared fixtures and the direct-identity history from before migration 0171 together.
  [
    // 88.4 s
    "migrations",
    "policyResolver",
    "sharedCore",
    "platformOperatorAudit",
    "messagingProvisioning",
    "auditChains",
    "clientRouting",
    "lastOwnerConcurrency",
    "metaDirectIdentity",
    "metaTemplatePreparation",
    "messageTemplates",
    "listPaging",
    "metaAccountIdentitySuccessor",
    "metaCostHistoricalRepair",
    "metaLegacyNullBilling",
    "metaCostFactInterleavings",
    "metaAccountPolicy",
    "metaCostProducer",
    "metaCostTariffAdmissions",
    "metaPricingObservations",
    "metaBillingDiagnostics",
    "nativeRouting",
    "scopedRbac",
    "tenantIsolation",
  ],
  [
    // 88.3 s
    "metaLegacyMigration",
    "metaManagedSoftware",
    "metaTransitionOperatorReviews",
    "metaPublicTariffAcceptance",
    "postgresLoadRecovery",
    "metaCostRetention",
    "metaCostCustomerHistory",
    "metaLifecycle/worker",
    "qualificationFixtures",
    "notifications",
    "developerAccess",
    "caseWorkspaceHealth",
    "tenantDiscovery",
    "failingWorkspaces",
  ],
  [
    // 88.2 s
    "metaCostStatements",
    "metaSignup",
    "metaDeletion",
    "accessRequests",
    "metaCostAgedExpiry",
    "metaCostMoney",
    "metaTransitionSuccessors",
    "metaCostSelectorSemantics",
    "metaCostPrivacyFences",
    "currentOperatorLocks",
    "billing",
    "billingZatca",
    "nativeMembership",
    "messagingRevisionPublication",
    "wahaWorkerModeIdempotency",
    "workspaceClosure",
    "platformSettings",
    "platformStatus",
    "omnichannelMessagingPrivacy",
    "messagingConnections",
    "webChatSessions",
    "productReleases",
    "groupChatReads",
  ],
  [
    // 88.2 s
    "metaCostFactAndBatchBounds",
    "metaNumberRelease",
    "metaCostSnapshotBound",
    "metaTransitionObserverRenewal",
    "metaCostLookupPrivacy",
    "metaCostCausalOrders",
    "ticketEventFeedbackInserts",
    "operatorUuidReplay",
    "metaTransitionExecution",
    "metaCostActivationInterleaving",
    "metaLifecycle/consumers",
    "metaLifecycle/ingress",
    "deliveryClaimScale",
    "groupMemberRoutingBulk",
    "inboundClaimOrder",
    "dueWorkDiscovery",
    "metaWebhookBatches",
    "privacyTargetLookup",
    "databaseScale",
  ],
];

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

function appendScenarioSelection(scenarios, rawValue, flag) {
  const values = flag === "--scenarios" ? rawValue.split(",") : [rawValue];
  for (const [index, value] of values.entries()) {
    const name = value.trim();
    if (!name) {
      const entry = flag === "--scenarios" ? ` entry ${index + 1}` : "";
      throw new Error(
        `${flag} contains an empty scenario${entry}; provide registered PostgreSQL scenario names`,
      );
    }
    scenarios.push(name);
  }
}

export function parsePostgresShardArgs(args) {
  const result = {};
  const scenarios = [];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag.startsWith("--scenarios=")) {
      appendScenarioSelection(
        scenarios,
        flag.slice("--scenarios=".length),
        "--scenarios",
      );
      continue;
    }
    if (flag.startsWith("--scenario=")) {
      appendScenarioSelection(
        scenarios,
        flag.slice("--scenario=".length),
        "--scenario",
      );
      continue;
    }
    const value = args[++index];
    if (flag === "--shard" && /^([1-4])\/4$/u.test(value ?? "")) {
      result.shard = Number(value[0]);
    } else if (flag === "--report" && value) {
      result.report = value;
    } else if (flag === "--scenarios") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(
          "--scenarios requires a comma-separated list of registered PostgreSQL scenario names",
        );
      }
      appendScenarioSelection(scenarios, value, flag);
    } else if (flag === "--scenario") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(
          "--scenario requires a registered PostgreSQL scenario name",
        );
      }
      appendScenarioSelection(scenarios, value, flag);
    } else if (flag === "--worker-db" && value) {
      result.workerDatabase = value;
    } else if (flag === "--worker-template" && value) {
      result.workerTemplate = value;
    } else {
      throw new Error(
        "Usage: node scripts/test-postgres-integration.mjs [--shard 1/4 ... 4/4] [--scenarios name,name] [--report file]",
      );
    }
  }
  if (scenarios.length > 0) {
    for (const name of scenarios)
      assert(registry.has(name), "Unknown PostgreSQL scenario: " + name);
    result.scenarios = [...new Set(scenarios)];
  }
  if (result.workerDatabase && !result.workerTemplate) {
    throw new Error("--worker-db requires --worker-template");
  }
  if (result.workerTemplate && !result.workerDatabase) {
    throw new Error("--worker-template requires --worker-db");
  }
  return result;
}

export function verifyPostgresShard(shard, executed) {
  const expected = postgresScenarioGroups[shard - 1];
  assert(expected, "Unknown PostgreSQL shard: " + shard);
  assert(
    Array.isArray(executed),
    "Missing PostgreSQL scenario list for shard " + shard,
  );
  assert.deepEqual(
    executed.toSorted(),
    expected.toSorted(),
    "Incomplete or duplicate coverage in PostgreSQL shard " + shard,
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
