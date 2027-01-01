import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  OMNICHANNEL_MESSAGING_TARGET_TYPES,
  discoverOmnichannelMessagingPrivacy,
  emptyOmnichannelMessagingExport,
  exportOmnichannelMessagingPrivacy,
  finalizeOmnichannelMessagingPrivacy,
  sanitizeExportJsonValue,
} from "../services/connector-worker/dist/services/connector-worker/src/omnichannel-messaging-privacy.js";
import { PrivacyProcessor } from "../services/connector-worker/dist/services/connector-worker/src/privacy-processor.js";
import {
  PrivacyLegalHoldError,
  shouldAuditPrivacySuccess,
} from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { exportRows } from "../services/connector-worker/dist/services/connector-worker/src/privacy-export-parts.js";

const tid = "10000000-0000-4000-8000-000000000011";
const JOB_DEFAULTS = JSON.parse(
  `{"id":"30000000-0000-4000-8000-000000000011","tenantId":"${tid}","requestId":"20000000-0000-4000-8000-000000000011","state":"RUNNING","attempts":1,"maxAttempts":25,"fencingToken":2,"createdAt":"2027-01-01T00:00:00.000Z","zammadBaseUrl":"https://zammad.example.test","zammadPrivacySecretReference":"secret://tenants/${tid}/zammad/privacy","unmatchedDiagnosticHours":24,"exportTtlHours":24}`,
);
const mkJob = (
  jobType = "DELETE",
  scopeType = "PARTICIPANT",
  stage = "DISCOVER",
  extra = {},
) => ({
  ...JOB_DEFAULTS,
  jobType,
  scopeType,
  scopeValue: scopeType === "TENANT" ? tid : "+15550100001",
  disposition: jobType === "EXPORT" ? "EXPORT_ONLY" : "DELETE_TICKETS",
  stage,
  ...extra,
});
const TABLES =
  "messaging_channel_types,messaging_provider_adapters,messaging_connections,messaging_connection_revisions,messaging_webhook_routes,messaging_conversations,messaging_participant_addresses,messaging_messages,messaging_receipts".split(
    ",",
  );

test("sanitizeExportJsonValue strips secrets and credential strings while preserving benign content", () => {
  const out = sanitizeExportJsonValue({
    body: "Hello",
    token: "tok",
    secret_reference: "secret://tenants/demo/key",
    route_token_hash: "a".repeat(64),
    authorization: "Bearer secret",
    nested: {
      headers: { Authorization: "Bearer x", "Content-Type": "text/plain" },
      ref: "secret://tenants/demo/nested",
      basic: "Basic dXNlcjpwYXNz",
      webhook_secret: "whsec_123",
    },
    items: [{ label: "safe", password: "pw" }, "Bearer inline", "plain"],
  });
  assert.deepEqual(out, {
    body: "Hello",
    nested: {
      headers: { "Content-Type": "text/plain" },
      ref: "[redacted]",
      basic: "[redacted]",
    },
    items: [{ label: "safe" }, "[redacted]", "plain"],
  });
});

test("discovery fails closed on held DELETE and filters holds/config on RETENTION_SWEEP", async () => {
  const delSql = [];
  const held = {
    query: async (sql) => {
      delSql.push(sql);
      const hit = sql.includes("app.messaging_privacy_hold_active");
      return { rows: hit ? [{ blocked: true }] : [], rowCount: hit ? 1 : 0 };
    },
  };
  await assert.rejects(
    discoverOmnichannelMessagingPrivacy(held, mkJob()),
    PrivacyLegalHoldError,
  );
  assert.ok(!delSql.some((s) => s.includes("INSERT INTO")));

  const swSql = [];
  const swClient = {
    query: async (s) => (swSql.push(s), { rows: [], rowCount: 0 }),
  };
  await discoverOmnichannelMessagingPrivacy(
    swClient,
    mkJob("RETENTION_SWEEP", "TENANT"),
  );
  assert.equal(swSql.length, 4);
  for (const kind of OMNICHANNEL_MESSAGING_TARGET_TYPES.slice(5)) {
    const q = swSql.find((s) => s.includes(`'${kind}'`));
    assert.match(q, /NOT app\.messaging_privacy_hold_active/u);
  }
  for (const tbl of TABLES.slice(0, 5))
    assert.ok(!swSql.some((s) => s.includes(tbl)));
});

test("export omits secrets/tokens/config, scopes config to TENANT, and wires PrivacyProcessor + cursors", async () => {
  const partSql = [];
  const partClient = {
    query: async (sql) => {
      partSql.push(sql);
      const hit = sql.includes("FROM messaging_messages");
      const row = {
        id: "m1",
        content: { body: "hi", authorization: "Bearer x" },
      };
      return { rows: hit ? [row] : [], rowCount: hit ? 1 : 0 };
    },
  };
  const partOut = await exportOmnichannelMessagingPrivacy(
    partClient,
    mkJob("EXPORT"),
    [],
  );
  assert.deepEqual(partOut.messages, [{ id: "m1", content: { body: "hi" } }]);
  assert.ok(!partSql.some((s) => s.includes("messaging_connections")));

  const tSql = [];
  const next = {};
  const client = {
    query: async (s) => (tSql.push(s), { rows: [], rowCount: 0 }),
  };
  const tJob = mkJob("EXPORT", "TENANT", "EXPORT", {
    exportPart: { number: 1, cursors: {} },
  });
  const reader = exportRows(client, tJob.exportPart, next);
  await exportOmnichannelMessagingPrivacy(client, tJob, [], reader);
  const find = (tbl) => tSql.find((s) => s.includes(`FROM ${tbl}`));
  assert.doesNotMatch(find("messaging_connections"), /secret_reference/u);
  const revSql = find("messaging_connection_revisions");
  assert.doesNotMatch(revSql, /\bconfiguration\b/u);
  assert.doesNotMatch(find("messaging_webhook_routes"), /route_token_hash/u);
  assert.equal(Object.keys(next).length, 9);

  let uploaded;
  let summary;
  const omni = {
    ...emptyOmnichannelMessagingExport(),
    messages: [{ id: "m1", text_content: "synthetic text" }],
    connections: [{ id: "cn1", name: "Synthetic Channel" }],
  };
  const keys =
    "ticketIds,messages,participantIdentities,metaDirectAliases,metaDirectIdentityEvents,metaDirectRecipients,metaBillingEvidence,metaAccountPolicies,metaAccountTransitions,metaManagedAuthority,metaFinancialEffects,metaCostAssessments,metaCostTariffs,metaCostStatements,metaCostSourceReviewStatus,metaSignupAttempts,groupWorkspaceParticipants,correlations,botConversations,botEvents,botActions".split(
      ",",
    );
  const payload = {
    ...Object.fromEntries(keys.map((k) => [k, []])),
    omnichannelMessaging: omni,
  };
  const noop = async () => {};
  const repo = {
    expireHolds: async () => 0,
    ensureMaintenanceJob: async () => null,
    claim: async () => [mkJob("EXPORT", "TENANT")],
    discover: async () => ({}),
    exportData: async () => payload,
    renew: noop,
    reserveArtifactUpload: noop,
    persistArtifact: async () => ({
      id: "a1",
      expiresAt: "2027-01-02T00:00:00Z",
    }),
    finalize: async () => ({ zammadTickets: 0 }),
    complete: async (_j, _l, s) => ((summary = s), true),
    fail: async () => assert.fail("export must not fail"),
  };
  const proc = new PrivacyProcessor(
    repo,
    { resolve: async () => ({ token: "t" }) },
    { put: async (_k, b) => (uploaded = b), delete: noop },
  );
  assert.equal((await proc.drainTenant(tid)).succeeded, 1);
  const parsed = JSON.parse(new TextDecoder().decode(uploaded));
  assert.deepEqual(parsed.local.omnichannelMessaging, omni);
  assert.equal(summary.messagingMessages, 1);
  assert.ok(!JSON.stringify(summary).includes("synthetic text"));
});

test("finalize runs child-to-parent deletes, active_revision unlink, retention redaction, audit gating, and migration grants", async () => {
  const delSql = [];
  const delClient = {
    query: async (sql) => {
      delSql.push(sql);
      if (
        sql.includes("FROM privacy_job_targets") &&
        !sql.includes("messaging_privacy_hold_active")
      )
        return { rows: [{ ok: 1 }], rowCount: 1 };
      const hit = /^(?:DELETE FROM |UPDATE messaging_connections)/u.test(sql);
      return { rows: [], rowCount: hit ? 1 : 0 };
    },
  };
  const delOut = await finalizeOmnichannelMessagingPrivacy(
    delClient,
    mkJob("DELETE", "TENANT", "LOCAL"),
  );
  assert.equal(delOut.messagingChannelTypes, 1);
  const label = (s) =>
    s.includes("set_config('app.actor_id'")
      ? "audit"
      : s.startsWith("UPDATE messaging_connections")
        ? "unlink"
        : (s.match(/^DELETE FROM (\w+)/u)?.[1] ?? null);
  const ops = delSql.map(label).filter(Boolean).join(",");
  assert.equal(
    ops,
    "audit,messaging_receipts,messaging_messages,messaging_participant_addresses,messaging_conversations,messaging_webhook_routes,unlink,messaging_connection_revisions,messaging_connections,messaging_provider_adapters,messaging_channel_types",
  );

  const swSql = [];
  const swClient = {
    query: async (sql) => {
      swSql.push(sql);
      if (sql.startsWith("UPDATE messaging_messages"))
        return { rows: [], rowCount: 2 };
      const ok = sql.includes("FROM privacy_job_targets");
      return { rows: ok ? [{ ok: 1 }] : [], rowCount: ok ? 1 : 0 };
    },
  };
  const swOut = await finalizeOmnichannelMessagingPrivacy(
    swClient,
    mkJob("RETENTION_SWEEP", "TENANT", "LOCAL"),
  );
  assert.equal(swOut.messagingMessagesRedacted, 2);
  assert.ok(swSql.some((s) => s.includes("SET state='SKIPPED'")));
  const audit = (n) =>
    shouldAuditPrivacySuccess(
      { jobType: "RETENTION_SWEEP" },
      { messagingMessagesRedacted: n },
    );
  assert.deepEqual([audit(0), audit(1)], [false, true]);

  const migPath =
    "../services/control-api/migrations/20270101003000_omnichannel_messaging_privacy_worker_grants.sql";
  const mig = await readFile(new URL(migPath, import.meta.url), "utf8");
  for (const tbl of TABLES)
    assert.match(mig, new RegExp(`public\\.${tbl}\\b`, "u"));
  assert.match(mig, /TO wasalx_connector_worker/u);
});
