import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  OMNICHANNEL_MESSAGING_TARGET_TYPES as TARGET_TYPES,
  assertMappedRetentionAllowed,
  assertMappedRetentionComplete,
  discoverOmnichannelMessagingPrivacy as discover,
  emptyOmnichannelMessagingExport as emptyExport,
  exportOmnichannelMessagingPrivacy as exportOmni,
  finalizeOmnichannelMessagingPrivacy as finalize,
  sanitizeExportJsonValue as sanitize,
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
const mkJob = (jt = "DELETE", st = "PARTICIPANT", sg = "DISCOVER", x = {}) => ({
  ...JOB_DEFAULTS,
  jobType: jt,
  scopeType: st,
  scopeValue: st === "TENANT" ? tid : "+15550100001",
  disposition: jt === "EXPORT" ? "EXPORT_ONLY" : "DELETE_TICKETS",
  stage: sg,
  ...x,
});
const TABLES =
  "messaging_channel_types,messaging_provider_adapters,messaging_connections,messaging_connection_revisions,messaging_webhook_routes,messaging_conversations,messaging_participant_addresses,messaging_messages,messaging_receipts".split(
    ",",
  );
const SCOPES = "TENANT,PARTICIPANT,REFERENCE,ZAMMAD_TICKET,ZAMMAD_USER".split(
  ",",
);
const hasSql = (xs, s) => xs.some((q) => q.includes(s));
const readRel = (p) => readFile(new URL(p, import.meta.url), "utf8");
const mkClient = (fn = () => ({ rows: [], rowCount: 0 })) => {
  const calls = [];
  const query = async (sql, values = []) => {
    const nums = [...sql.matchAll(/\$(\d+)/gu)].map((m) => Number(m[1]));
    const max = nums.length ? Math.max(...nums) : 0;
    assert.equal(values.length, max, `param mismatch: ${sql}`);
    for (let i = 1; i <= max; i += 1)
      assert.ok(nums.includes(i), `missing $${i}: ${sql}`);
    calls.push({ sql, values });
    return fn(sql, values);
  };
  return { client: { query }, calls, sqls: () => calls.map((c) => c.sql) };
};

test("sanitizeExportJsonValue strips snake/camel secrets and credential strings", () => {
  const out = sanitize({
    accessToken: "x",
    refreshToken: "x",
    clientSecret: "x",
    webhookSecret: "x",
    authToken: "x",
    bearerToken: "x",
    body: "Hello",
    displayName: "Agent",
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
  const expected = {
    body: "Hello",
    displayName: "Agent",
    nested: {
      headers: { "Content-Type": "text/plain" },
      ref: "[redacted]",
      basic: "[redacted]",
    },
    items: [{ label: "safe" }, "[redacted]", "plain"],
  };
  assert.deepEqual(out, expected);
});

test("discovery enforces param parity, TENANT DELETE, holds, and ACTIVE policy", async () => {
  for (const scope of ["PARTICIPANT", "TENANT"]) {
    const held = mkClient(() => ({ rowCount: 1 }));
    const job = mkJob("DELETE", scope);
    await assert.rejects(discover(held.client, job), PrivacyLegalHoldError);
    assert.ok(hasSql(held.sqls(), "app.messaging_privacy_hold_active"));
    assert.ok(!hasSql(held.sqls(), "INSERT INTO"));
  }
  for (const scope of SCOPES) {
    const ok = mkClient();
    await discover(ok.client, mkJob("DELETE", scope));
    assert.equal(ok.calls.length, 2);
    if (scope === "TENANT") {
      assert.deepEqual(ok.calls[0].values, [tid]);
      assert.deepEqual(ok.calls[1].values, [tid, JOB_DEFAULTS.id]);
    }
  }

  const swJob = mkJob("RETENTION_SWEEP", "TENANT");
  const paused = mkClient();
  await discover(paused.client, swJob);
  assert.equal(paused.calls.length, 1);
  const activePolicy = /FROM retention_policies .*state='ACTIVE'/u;
  assert.match(paused.calls[0].sql, activePolicy);

  const active = mkClient(() => ({ rowCount: 1 }));
  await discover(active.client, swJob);
  const inserts = active.sqls().slice(1);
  assert.equal(inserts.length, 4);
  for (const kind of TARGET_TYPES.slice(5)) {
    const q = inserts.find((s) => s.includes(`'${kind}',row_id::text`));
    assert.ok(
      q.includes(`protected.kind='${kind}' AND protected.id=src.row_id`),
    );
    assert.match(q, activePolicy);
    assert.match(q, /NOT app\.messaging_privacy_hold_active/u);
  }
  for (const tbl of TABLES.slice(0, 5))
    assert.ok(!inserts.some((s) => s.includes(tbl)));
});

test("export omits secrets/tokens/config, scopes config to TENANT, and wires processor", async () => {
  const part = mkClient((sql) => {
    const hit = sql.includes("FROM messaging_messages");
    const content = { body: "hi", authorization: "Bearer x", accessToken: "t" };
    const recipient_addresses = [{ address: "a", authToken: "t" }];
    const rows = hit ? [{ id: "m1", content, recipient_addresses }] : [];
    return { rows, rowCount: rows.length };
  });
  const partOut = await exportOmni(part.client, mkJob("EXPORT"), []);
  const message = { id: "m1", content: { body: "hi" } };
  assert.deepEqual(partOut.messages, [
    { ...message, recipient_addresses: [{ address: "a" }] },
  ]);
  assert.ok(!part.sqls().some((s) => s.includes("messaging_connections")));
  for (const scope of SCOPES.slice(2))
    await exportOmni(mkClient().client, mkJob("EXPORT", scope), ["t1"]);

  const next = {};
  const ten = mkClient();
  const ep = { number: 1, cursors: {} };
  const tJob = mkJob("EXPORT", "TENANT", "EXPORT", { exportPart: ep });
  await exportOmni(ten.client, tJob, [], exportRows(ten.client, ep, next));
  const find = (tbl) => ten.sqls().find((s) => s.includes(`FROM ${tbl}`));
  assert.doesNotMatch(find("messaging_connections"), /secret_reference/u);
  const revisionSql = find("messaging_connection_revisions");
  assert.doesNotMatch(revisionSql, /\bconfiguration\b/u);
  assert.doesNotMatch(find("messaging_webhook_routes"), /route_token_hash/u);
  assert.equal(Object.keys(next).length, 9);

  let uploaded;
  let summary;
  const omni = {
    ...emptyExport(),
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
  const art = { id: "a1", expiresAt: "2027-01-02T00:00:00Z" };
  const repo = {
    expireHolds: async () => 0,
    ensureMaintenanceJob: async () => null,
    claim: async () => [mkJob("EXPORT", "TENANT")],
    discover: async () => ({}),
    exportData: async () => payload,
    renew: noop,
    reserveArtifactUpload: noop,
    persistArtifact: async () => art,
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

test("finalize runs ordered deletes, safe UUID hold cast, redaction, audit, and grants", async () => {
  const del = mkClient((sql) => {
    if (sql.startsWith("SELECT 1 FROM privacy_job_targets WHERE"))
      return { rowCount: 1 };
    const hit = /^(?:DELETE FROM |UPDATE messaging_connections)/u.test(sql);
    return { rows: [], rowCount: hit ? 1 : 0 };
  });
  const delOut = await finalize(del.client, mkJob("DELETE", "TENANT", "LOCAL"));
  assert.equal(delOut.messagingChannelTypes, 1);
  const ds = del.sqls();
  const safeCast =
    "CASE WHEN t.target_type=ANY($3::text[]) THEN app.messaging_privacy_hold_active(t.tenant_id,t.target_type,t.target_id::uuid) ELSE false END";
  assert.ok(hasSql(ds, safeCast));
  assert.ok(hasSql(ds, "rd.messaging_conversation_record_id=row.id"));
  assert.ok(hasSql(ds, "rd.messaging_connection_id=row.id"));
  const label = (s) =>
    s.includes("set_config('app.actor_id'")
      ? "audit"
      : s.startsWith("UPDATE messaging_connections")
        ? "unlink"
        : (s.match(/^DELETE FROM (\w+)/u)?.[1] ?? null);
  assert.equal(
    ds.map(label).filter(Boolean).join(","),
    "audit,messaging_receipts,messaging_messages,messaging_participant_addresses,messaging_conversations,messaging_webhook_routes,unlink,messaging_connection_revisions,messaging_connections,messaging_provider_adapters,messaging_channel_types",
  );

  const retained = mkClient((sql) => ({
    rowCount:
      sql.startsWith("SELECT 1") && !sql.includes("hold_active") ? 1 : 0,
  }));
  await assert.rejects(
    finalize(retained.client, mkJob("DELETE", "REFERENCE", "LOCAL")),
    { code: "PRIVACY_CONVERSATION_RETAINED", retryable: false },
  );
  const sw = mkClient((sql) => {
    if (sql.startsWith("UPDATE messaging_messages"))
      return { rows: [], rowCount: 2 };
    if (sql.startsWith("SELECT 1 FROM messaging_conversations"))
      return { rows: [], rowCount: 0 };
    const ok = sql.includes("FROM privacy_job_targets");
    return { rows: ok ? [{ ok: 1 }] : [], rowCount: ok ? 1 : 0 };
  });
  const swJob = mkJob("RETENTION_SWEEP", "TENANT", "LOCAL");
  assert.equal((await finalize(sw.client, swJob)).messagingMessagesRedacted, 2);
  assert.ok(hasSql(sw.sqls(), "SET state='SKIPPED'"));
  assert.ok(hasSql(sw.sqls(), "NOT EXISTS (SELECT 1 FROM retention_policies"));
  const audit = (n) =>
    shouldAuditPrivacySuccess(swJob, { messagingMessagesRedacted: n });
  assert.deepEqual([audit(0), audit(1)], [false, true]);

  const mig = await readRel(
    "../services/control-api/migrations/20270101003000_omnichannel_messaging_privacy_worker_grants.sql",
  );
  for (const tbl of TABLES)
    assert.match(mig, new RegExp(`public\\.${tbl}\\b`, "u"));
  assert.match(mig, /TO wasalx_connector_worker/u);
});

test("mapped retention rejects a pause, a hold, or live content left by an incomplete manifest", async () => {
  const job = mkJob("RETENTION_SWEEP", "TENANT", "LOCAL");
  const paused = mkClient();
  await assert.rejects(assertMappedRetentionAllowed(paused.client, job), {
    code: "PRIVACY_RETENTION_PAUSED",
    retryable: true,
  });
  const held = mkClient(() => ({ rowCount: 1 }));
  await assert.rejects(
    assertMappedRetentionAllowed(held.client, job),
    PrivacyLegalHoldError,
  );
  const incomplete = mkClient(() => ({ rowCount: 1 }));
  await assert.rejects(assertMappedRetentionComplete(incomplete.client, job), {
    code: "PRIVACY_MESSAGE_RETAINED",
    retryable: false,
  });
  const healthy = mkClient((sql) => ({
    rowCount: sql.includes("FROM retention_policies") ? 1 : 0,
  }));
  await assertMappedRetentionAllowed(healthy.client, job);
  await assertMappedRetentionComplete(healthy.client, job);
  for (const query of healthy.calls.slice(1)) {
    assert.deepEqual(query.values, [tid, job.id]);
    assert.match(query.sql, /target_type='NORMALIZED_MESSAGE'/u);
    assert.match(query.sql, /target_id=m.legacy_normalized_message_id::text/u);
  }
});
