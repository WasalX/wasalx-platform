import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BadRequestException } from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  AuditController,
  auditCsv,
  csvCell,
} from "../services/control-api/dist/audit.controller.js";

import { PlatformAuditController, platformAuditCsv } from "../services/control-api/dist/platform-audit.controller.js";

const portalBridge = await readFile(new URL("../lib/control-plane-data.ts", import.meta.url), "utf8");

test("demo audit list and CSV match UUID targets before limiting and preserve opaque casing", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  const binding = Symbol.for("wasalx.test.audit-demo-binding");
  const previousBackend = process.env.PORTAL_DATA_BACKEND;
  process.env.PORTAL_DATA_BACKEND = "d1";
  globalThis[binding] = {
    DB: {
      prepare: (sql) => ({
        run: () => sqlite.exec(sql),
        bind: (...values) => ({
          run: () => sqlite.prepare(sql).run(...values),
          first: () => sqlite.prepare(sql).get(...values),
          all: () => ({ results: sqlite.prepare(sql).all(...values) }),
        }),
      }),
      batch: (statements) => statements.map((statement) => statement.run()),
    },
  };
  t.after(() => {
    sqlite.close();
    delete globalThis[binding];
    if (previousBackend === undefined) delete process.env.PORTAL_DATA_BACKEND;
    else process.env.PORTAL_DATA_BACKEND = previousBackend;
  });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers")
        return { url: 'data:text/javascript,export const env = globalThis[Symbol.for("wasalx.test.audit-demo-binding")]', shortCircuit: true };
      if (specifier === "./backend" && context.parentURL?.endsWith("/lib/data.ts"))
        return nextResolve("./backend.ts", context);
      return nextResolve(specifier, context);
    },
  });
  const { exportAuditCsv, getAuditEvents } = await import("../lib/data.ts").finally(() => hooks.deregister());
  await getAuditEvents();
  const uuid = "aBc00000-0000-4000-8000-000000000001";
  const opaque = "Ticket:CaseSensitive";
  const longOpaque = "opaque-" + "x".repeat(3000);
  const from = "2026-11-23T00:00:00.000Z";
  const to = "2026-11-26T00:00:00.000Z";
  const insert = sqlite.prepare(`INSERT INTO audit_events
    (id,tenant_id,actor,action,target,detail,request_id,created_at)
    VALUES (?,'tenant_northstar','fixture','fixture.audit',?,'fixture',?,?)`);
  insert.run("audit-demo-uuid", uuid, "request-uuid", from);
  insert.run("audit-demo-opaque", opaque, "request-opaque", "2026-11-24T00:00:00.000Z");
  insert.run("audit-demo-long-opaque", longOpaque, "request-long-opaque", "2026-11-25T00:00:00.000Z");

  for (const [input, expected] of [[uuid.toLowerCase(), [uuid]], [opaque, [opaque]], [opaque.toLowerCase(), []]]) {
    assert.deepEqual((await getAuditEvents(undefined, "include", input)).map(({ target }) => target), expected);
    const { body, contentType } = await exportAuditCsv({ from, to, limit: 1, targetId: input });
    assert.equal(contentType, "text/csv; charset=utf-8");
    assert.deepEqual(
      body.trim().split("\r\n").slice(1).map((row) => row.split(",")[3]),
      expected.map((target) => `"${target}"`),
    );
  }
  assert.deepEqual((await getAuditEvents(undefined, "include", longOpaque)).map(({ target }) => target), [longOpaque]);
  const json = await exportAuditCsv({ from, to, limit: 1, targetId: uuid, format: "json" });
  assert.equal(json.contentType, "application/json; charset=utf-8");
  assert.match(json.filename, /\.json$/u);
  assert.deepEqual(JSON.parse(json.body).items.map(({ target }) => target), [uuid]);
});

const tenantId = "10000000-0000-4000-8000-000000000001";
const actorId = "30000000-0000-4000-8000-000000000003";
const request = {
  id: "audit-export-request",
  principal: {
    subject: "auditor-subject",
    userId: "20000000-0000-4000-8000-000000000002",
    tenantId,
    email: "auditor@example.test",
    displayName: "Auditor",
    role: "auditor",
  },
};

test("audit CSV is spreadsheet-safe and recursively redacts secret-like values", () => {
  const csv = auditCsv([
    {
      id: "audit-1",
      actor_type: "USER",
      actor_id: "=HYPERLINK(\"https://bad.example\")",
      actor_display_name: "+Malicious",
      action: "connection.updated",
      target_type: "connection",
      target_id: "-1",
      request_id: "@request",
      created_at: "2026-08-09T09:00:00.000Z",
      previous_value: {
        state: "WORKING",
        hmacKey: "must-not-export",
        scope_value: "+12025550199",
        nested: { access_token: "also-secret", safe: "visible" },
      },
      new_value: {
        payload: { message_body: "private group content" },
        state: "DEGRADED",
      },
    },
  ]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.match(csv, /'=[^,]+/);
  assert.match(csv, /'\+Malicious/);
  assert.match(csv, /'@request/);
  assert.match(csv, /\[REDACTED\]/);
  assert.match(csv, /visible/);
  assert.match(csv, /DEGRADED/);
  assert.doesNotMatch(csv, /must-not-export|also-secret|private group content|12025550199/);
});

test("the portal audit-export bridge never reflects upstream error bodies", () => {
  const start = portalBridge.indexOf("export async function exportAuditCsv");
  const end = portalBridge.indexOf("export async function inviteTeamMember", start);
  const source = portalBridge.slice(start, end);
  assert.match(source, /if \(!response\.ok\) \{[\s\S]*new ControlPlaneError\("Audit export failed", response\.status\)/u);
  assert.match(source, /if \(!response\.ok\) \{[^}]*throw new ControlPlaneError[^}]*\}[\s\S]*await response\.arrayBuffer\(\)/u);
  assert.doesNotMatch(source, /body\.slice|JSON\.parse\(body\)|parsed\.message|parsed\.error/u);
});

test("audit list and CSV project generated workspace metadata without rewriting audit identities or authored data", async () => {
  const metadata = {
    zammad_ticket_id: "10380", zammad_article_id: "90381", zammad_group_id: 4,
    zammad_instance_id: "instance-reference", zammad_state: "open",
    zammad_state_id: 2, zammad_state_name: "Zammad custom state",
    zammad_state_type_name: "open", zammadGroupId: 4, zammadTickets: 3,
    ZAMMAD_TICKET: 2, ZAMMAD_USER: 1, scope_type: "ZAMMAD_USER",
    disposition: "ZAMMAD_USER_DATA_PRIVACY", reason: "Keep Zammad authored text exact",
    nested: { zammad_ticket_id: "authored nested value", access_token: "secret" },
    message_body: "private content", constructor: "unchanged",
  };
  const expectedMetadata = {
    workspace_ticket_id: "10380", workspace_article_id: "90381", workspace_group_id: 4,
    workspace_instance_id: "instance-reference", workspace_state: "open",
    workspace_state_id: 2, workspace_state_name: "Zammad custom state",
    workspace_state_type_name: "open", workspaceGroupId: 4, workspaceTickets: 3,
    WORKSPACE_TICKET: 2, WORKSPACE_USER: 1, scope_type: "WORKSPACE_USER",
    disposition: "WORKSPACE_USER_DATA_PRIVACY", reason: "Keep Zammad authored text exact",
    nested: { zammad_ticket_id: "authored nested value", access_token: "[REDACTED]" },
    message_body: "[REDACTED]", constructor: "unchanged",
  };
  const actions = ["zammad_email.route_pinned", "zammad_email.route_applied", "zammad_email.route_manually_overridden", "delivery.retry_requested_from_zammad"];
  const publicActions = ["workspace_email.route_pinned", "workspace_email.route_applied", "workspace_email.route_manually_overridden", "delivery.retry_requested_from_workspace"];
  const targets = ["zammad_ticket", "zammad_email_route", "zammad_instance"];
  const publicTargets = ["workspace_ticket", "workspace_email_route", "workspace_instance"];
  const failures = ["ENDPOINT_INVALID", "TIMEOUT_INVALID", "ID_INVALID", "PRIVACY_ADMISSION_REQUIRED", "PRIVACY_CREDENTIAL_INVALID", "PRIVACY_PERMISSION_DENIED", "PRIVACY_HTTP", "PRIVACY_RESPONSE_INVALID", "PRIVACY_NETWORK", "PRIVACY_RESPONSE_TOO_LARGE", "PRIVACY_OUTCOME_UNKNOWN", "PRIVACY_TASK_FAILED"];
  const rows = failures.map((failure, index) => ({
    id: `audit-${index}`, actor_type: index % 2 ? "ZAMMAD_AGENT" : "ZAMMAD_USER",
    actor_id: "instance:agent:42", actor_display_name: null,
    action: actions[index % actions.length], target_type: targets[index % targets.length],
    target_id: "zammad-ticket:10380", request_id: "zammad-group-link:exact-reference",
    created_at: "2026-10-20T00:00:00.000Z",
    previous_value: { scope_type: "ZAMMAD_TICKET", error_code: `ZAMMAD_${failure}` },
    new_value: { ...metadata, code: `ZAMMAD_${failure}` },
  }));
  const original = structuredClone(rows);
  const controller = new AuditController({ rows: async () => rows });
  const listed = await controller.list(request);
  const expected = rows.map((row, index) => ({
    ...row, actor_type: index % 2 ? "WORKSPACE_AGENT" : "WORKSPACE_USER",
    action: publicActions[index % publicActions.length], target_type: publicTargets[index % publicTargets.length],
    previous_value: { scope_type: "WORKSPACE_TICKET", error_code: `WORKSPACE_${failures[index]}` },
    new_value: { ...expectedMetadata, code: `WORKSPACE_${failures[index]}` },
  }));
  assert.deepEqual(listed, expected);
  const csv = auditCsv(rows);
  const expectedRecords = expected.map(row => [row.created_at, row.actor_type, row.actor_id, "", row.action, row.target_type, row.target_id, row.request_id, JSON.stringify(row.previous_value), JSON.stringify(row.new_value)].map(csvCell).join(","));
  assert.deepEqual(csv.split("\r\n").slice(1, -1), expectedRecords);
  assert.doesNotMatch(csv, /secret|private content/u);
  assert.deepEqual(rows, original);
});

test("audit export is tenant-scoped, bounded, no-store, and emits a fixed attachment name", async () => {
  const calls = [];
  const database = {
    withTenant: async (selectedTenant, operation) => {
      return operation({
        query: async (sql, values) => {
          calls.push({ selectedTenant, sql, values });
          if (sql.includes("INSERT INTO audit_events")) return { rows: [], rowCount: 1 };
          return { rows: [{
            id: "audit-1",
            actor_type: "USER",
            actor_id: request.principal.userId,
            actor_display_name: "Auditor",
            action: "rule.activated",
            target_type: "rule_set",
            target_id: "rule-1",
            request_id: "request-1",
            previous_value: null,
            new_value: { state: "ACTIVE" },
            created_at: "2026-08-09T09:00:00.000Z",
          }], rowCount: 1 };
        },
      });
    },
  };
  const headers = new Map();
  let body;
  const reply = {
    header(name, value) { headers.set(name, value); return this; },
    send(value) { body = value; return this; },
  };
  const controller = new AuditController(database);
  await controller.export(
    request,
    reply,
    "2026-08-01T00:00:00Z",
    "2026-08-10T00:00:00Z",
    "100",
  );
  assert.equal(calls[0].selectedTenant, tenantId);
  assert.match(calls[0].sql, /a\.tenant_id=\$1/);
  assert.deepEqual(calls[0].values, [
    tenantId,
    "2026-08-01T00:00:00.000Z",
    "2026-08-10T00:00:00.000Z",
    100,
  ]);
  assert.equal(headers.get("cache-control"), "private, no-store");
  assert.equal(headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(
    headers.get("content-disposition"),
    'attachment; filename="wasalx-audit-2026-08-01-2026-08-10.csv"',
  );
  assert.match(body, /rule\.activated/);
  assert.ok(calls.some(({ sql }) => sql.includes("INSERT INTO audit_events")));
});

test("audit export rejects abusive limits, invalid timestamps, and excessive ranges", async () => {
  const controller = new AuditController({ withTenant: async () => assert.fail("database must not run") });
  const reply = { header() { return this; }, send() { return this; } };
  await assert.rejects(
    () => controller.export(request, reply, "2026-08-10", "2026-08-01", "100"),
    (error) => error instanceof BadRequestException && /earlier than/.test(error.message),
  );
  await assert.rejects(
    () => controller.export(request, reply, "2024-01-01", "2026-08-01", "100"),
    (error) => error instanceof BadRequestException && /366 days/.test(error.message),
  );
  await assert.rejects(
    () => controller.export(request, reply, "2026-08-01", "2026-08-02", "10001"),
    (error) => error instanceof BadRequestException && /between 1 and 10000/.test(error.message),
  );
  await assert.rejects(
    () => controller.export(request, reply, "not-a-date", "2026-08-02", "100"),
    (error) => error instanceof BadRequestException && /timestamp is invalid/.test(error.message),
  );
});

test("audit queries reject repeated timestamps and cursor IDs before accessing storage", async () => {
  const controller = new AuditController({});
  const timestamp = "2026-08-09T09:00:00.000Z";
  await assert.rejects(controller.list(request, [timestamp], tenantId), {
    status: 400,
    message: "Audit cursor timestamp is invalid",
  });
  await assert.rejects(controller.list(request, timestamp, [tenantId]), {
    status: 400,
    message: "Audit cursor ID is invalid",
  });
  await assert.rejects(controller.export(request, {}, undefined, [timestamp]), {
    status: 400,
    message: "Audit to timestamp is invalid",
  });
  for (const invalid of [[], "", "a\u0000b", "a".repeat(4097)]) {
    const error = { status: 400, message: "Audit target ID is invalid" };
    await assert.rejects(controller.list(request, undefined, undefined, undefined, invalid), error);
    await assert.rejects(controller.export(request, {}, undefined, undefined, undefined, invalid), error);
  }
});

test("audit activity uses a complete cursor and excludes routine no-op checks before its limit", async () => {
  const calls = [];
  const controller = new AuditController({
    rows: async (selectedTenant, sql, values) => {
      calls.push({ selectedTenant, sql, values });
      return [{
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
        actor_type: "USER",
        actor_id: request.principal.userId,
        actor_display_name: "Auditor",
        action: "connection.updated",
        target_type: "connection",
        target_id: "connection-1",
        request_id: "request-1",
        created_at: "2026-08-20T12:29:00.000Z",
        previous_value: { access_token: "must-not-return", safe: "visible" },
        new_value: { payload: { message_body: "private" }, state: "WORKING" },
      }];
    },
  });
  const cursor = "2026-08-20T12:30:00.000Z";
  const cursorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const listed = await controller.list(request, cursor, cursorId, "exclude");
  assert.equal(JSON.stringify(listed).includes("must-not-return"), false);
  assert.equal(JSON.stringify(listed).includes("private"), false);
  assert.equal(JSON.stringify(listed).includes("visible"), true);
  assert.equal(calls[0].selectedTenant, tenantId);
  assert.match(calls[0].sql, /\(a\.created_at,a\.id\)<\(\(SELECT COALESCE\(\(SELECT last\.created_at[\s\S]*last\.tenant_id=\$1 AND last\.id=\$3::uuid\),\$2::timestamptz\)\),\$3::uuid\)/u);
  assert.match(calls[0].sql, /ORDER BY a\.created_at DESC,a\.id DESC LIMIT 100/u);
  assert.match(calls[0].sql, /privacy\.job_succeeded[\s\S]*EXISTS \([\s\S]*privacy_jobs job[\s\S]*job\.tenant_id=a\.tenant_id[\s\S]*job\.id::text=a\.target_id[\s\S]*job\.job_type='RETENTION_SWEEP'[\s\S]*LIMIT 100/u);
  for (const counter of ["zammadTickets", "botConversations", "normalizedMessages", "groupNotes", "participantIdentities", "groupWorkspaceParticipants", "mediaObjects", "exportArtifacts", "unmatchedDiagnostics"]) {
    assert.match(calls[0].sql, new RegExp(counter));
  }
  assert.deepEqual(calls[0].values, [tenantId, cursor, cursorId, false]);
  await assert.rejects(
    () => controller.list(request, cursor),
    (error) => error instanceof BadRequestException && /provided together/u.test(error.message),
  );
  await assert.rejects(
    () => controller.list(request, cursor, "not-a-uuid"),
    (error) => error instanceof BadRequestException && /cursor ID is invalid/u.test(error.message),
  );
  await assert.rejects(
    () => controller.list(request, undefined, undefined, "unexpected"),
    (error) => error instanceof BadRequestException && /routine filter is invalid/u.test(error.message),
  );
  await controller.list(request, undefined, undefined, "include");
  assert.equal(calls[1].values[3], true);
});

test("audit list limit is validated, bounds the SQL page, and keeps the response shape", async () => {
  const calls = [];
  const row = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
    actor_type: "USER",
    actor_id: request.principal.userId,
    actor_display_name: "Auditor",
    action: "connection.updated",
    target_type: "connection",
    target_id: "connection-1",
    request_id: "request-1",
    previous_value: null,
    new_value: { state: "WORKING" },
    created_at: "2026-08-20T12:29:00.000Z",
  };
  const controller = new AuditController({
    rows: async (_tenant, sql, values) => {
      calls.push({ sql, values });
      return [row];
    },
  });
  const defaultPage = await controller.list(request);
  assert.deepEqual(defaultPage, [row]);
  assert.match(calls[0].sql, /ORDER BY a\.created_at DESC,a\.id DESC LIMIT 100/u);
  const homePage = await controller.list(request, undefined, undefined, "exclude", undefined, { limit: "4" });
  assert.deepEqual(homePage, [row]);
  assert.match(calls[1].sql, /ORDER BY a\.created_at DESC,a\.id DESC LIMIT 4/u);
  assert.equal(calls[1].values[3], false, "routine exclusion remains enabled");
  await controller.list(request, undefined, undefined, undefined, undefined, { limit: "1" });
  assert.match(calls[2].sql, /ORDER BY a\.created_at DESC,a\.id DESC LIMIT 1/u);
  await controller.list(request, undefined, undefined, undefined, undefined, { limit: "100" });
  assert.match(calls[3].sql, /ORDER BY a\.created_at DESC,a\.id DESC LIMIT 100/u);
  for (const invalid of ["0", "101", "1.5", "abc", "", ["4"], 4]) {
    await assert.rejects(
      () => controller.list(request, undefined, undefined, undefined, undefined, { limit: invalid }),
      (error) => error instanceof BadRequestException && /between 1 and 100/u.test(error.message),
      `invalid limit ${JSON.stringify(invalid)}`,
    );
  }
});

test("audit filters combine by area, person and time, and the export records what it was limited to", async () => {
  const calls = [];
  const query = async (sql, values) => { calls.push({ sql, values }); return { rows: [], rowCount: 0 }; };
  const controller = new AuditController({
    rows: async (_tenant, sql, values) => (await query(sql, values)).rows,
    withTenant: async (_tenant, run) => run({ query }),
  });
  const from = "2026-08-01T00:00:00.000Z";
  const to = "2026-08-08T00:00:00.000Z";
  const actor = request.principal.userId;
  await controller.list(request, undefined, undefined, undefined, undefined, { area: "connection", actor, from, to });
  assert.match(calls[0].sql, /a\.created_at>=\$5[\s\S]*a\.created_at<\$6/u);
  assert.deepEqual(calls[0].values.slice(4, 6), [from, to]);
  assert.ok(calls[0].values.flat().includes("waha"), "an area covers every action root it owns");
  assert.ok(calls[0].values.includes(actor));

  const reply = { header() { return this; }, send() { return this; } };
  await controller.export(request, reply, from, to, "10", undefined, { area: "team", actor: "automation" });
  const recorded = calls.find(({ sql }) => sql.includes("INSERT INTO audit_events"));
  assert.match(JSON.stringify(recorded.values), /automation/u);
  assert.match(JSON.stringify(recorded.values), /area/u);

  for (const invalid of [{ area: "unknown" }, { area: ["team"] }, { actor: "someone" }, { actor: [actor] }, { from: to, to: from }, { from: "later" }])
    await assert.rejects(controller.list(request, undefined, undefined, undefined, undefined, invalid), BadRequestException, JSON.stringify(invalid));
});

test("tenant audit export metadata reconstructs every filter and requested format", async () => {
  const calls = [];
  const controller = new AuditController({ withTenant: async (_tenant, run) => run({ query: async (sql, values) => { calls.push({ sql, values }); return { rows: [] }; } }) });
  const from = "2026-08-01T00:00:00.000Z";
  const to = "2026-08-02T00:00:00.000Z";
  const filter = { area: "connection", actor: actorId, action: "connection.updated", outcome: "FAILED", targetType: "connection", targetId: "connection-1", format: "json" };
  await controller.export(request, { header() { return this; }, send() { return this; } }, from, to, "10", filter.targetId, filter);
  const metadata = calls.find(({ sql }) => sql.includes("INSERT INTO audit_events")).values[6];
  assert.deepEqual(metadata, { from, to, area: filter.area, actor: filter.actor, action: filter.action, outcome: filter.outcome, targetType: filter.targetType, targetId: filter.targetId, format: filter.format, requested_limit: 10, exported_rows: 0, redaction_policy: "SECRET_AND_MESSAGE_FIELDS" });
});

test("platform audit CSV includes the event outcome column and value", () => {
  const csv = platformAuditCsv([{ id: actorId, created_at: "2026-08-01T00:00:00.123456Z", operator_subject: "operator", operator_name: null, is_self: false, action: "auth.denied", outcome: "DENIED", target_type: "authorization", target_id: tenantId, tenant_id: tenantId, tenant_name: null, details: null, request_id: "request" }]);
  const [header, row] = csv.replace(/^\uFEFF/u, "").trimEnd().split("\r\n");
  assert.match(header, /"outcome"/u);
  assert.match(row, /"auth\.denied","DENIED","authorization"/u);
});

test("tenant audit BFF selects JSON response headers and validates the format", async () => {
  const source = await readFile(new URL("../app/api/audit/export/route.ts", import.meta.url), "utf8");
  assert.match(source, /result\.contentType \?\? \(input\.format === "json" \? "application\/json; charset=utf-8" : "text\/csv; charset=utf-8"\)/u);
  assert.match(source, /format !== "csv" && format !== "json"/u);
});

test("the operators' log validates filters before storage and exports redacted, spreadsheet-safe rows", async () => {
  const calls = [];
  const row = {
    id: actorId, created_at: "2026-08-01T00:00:00.123456Z", operator_subject: "=operator", operator_name: null, is_self: false,
    action: "platform.quota_changed", target_type: "tenant", target_id: tenantId, tenant_id: tenantId, tenant_name: "Example",
    details: { access_token: "must-not-export", limit: 5 }, request_id: "request",
  };
  const controller = new PlatformAuditController({
    audit: async (filter) => { calls.push(filter); return { items: [row], next_cursor: { time: row.created_at, id: row.id } }; },
  });
  const operatorRequest = { id: "request", platformOperator: { subject: "operator" } };
  const page = await controller.list(operatorRequest, { tenantId, operator: "operator" });
  assert.equal(calls[0].exporting, false);
  assert.equal(JSON.stringify(page).includes("must-not-export"), false);
  assert.equal(page.next_cursor, `${row.created_at}~${row.id}`, "the cursor keeps microseconds");
  await controller.list(operatorRequest, { cursor: page.next_cursor });
  assert.deepEqual(calls[1].cursor, { time: row.created_at, id: row.id });

  for (const invalid of [{ tenantId: "x" }, { cursor: "x" }, { cursor: `${row.created_at}~x` }, { reads: "x" }, { other: "x" }, { operator: ["a"] }])
    await assert.rejects(controller.list(operatorRequest, invalid), BadRequestException, JSON.stringify(invalid));
  assert.equal(calls.length, 2, "an invalid filter never reaches storage");

  const csv = platformAuditCsv([row]);
  assert.match(csv, /'=operator/u);
  assert.match(csv, /\[REDACTED\]/u);
  assert.doesNotMatch(csv, /must-not-export/u);
});

test("tenant audit exact filters are server-side and JSON export reports redacted truncation", async () => {
  const calls = [];
  const row = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab", actor_type: "USER", actor_id: actorId, actor_display_name: "Auditor", action: "auth.denied", target_type: "authorization", target_id: "member-1", request_id: "request-1", created_at: "2026-08-01T00:00:00.000Z", outcome: "DENIED", previous_value: null, new_value: { token: "secret" } };
  const controller = new AuditController({ withTenant: async (_tenant, run) => run({ query: async (sql, values) => { calls.push({ sql, values }); return sql.includes("INSERT INTO audit_events") ? { rows: [] } : { rows: [row, { ...row, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }] }; } }) });
  const reply = { headers: new Map(), header(name, value) { this.headers.set(name, value); return this; }, send(value) { this.body = value; return this; } };
  await controller.export(request, reply, "2026-08-01", "2026-08-02", "1", undefined, { action: "auth.denied", outcome: "DENIED", targetType: "authorization", format: "json" });
  const query = calls.find(({ sql }) => sql.includes("FROM audit_events"));
  assert.match(query.sql, /a\.action=\$5/u);
  assert.match(query.sql, /a\.target_type=\$6/u);
  assert.match(query.sql, /a\.outcome=\$7/u);
  assert.deepEqual(query.values.slice(-3), ["auth.denied", "authorization", "DENIED"]);
  assert.equal(reply.headers.get("content-type"), "application/json; charset=utf-8");
  const body = JSON.parse(reply.body);
  assert.equal(body.truncated, true);
  assert.equal(body.items[0].new_value.token, "[REDACTED]");
});

test("platform audit forwards exact filters and supports audited JSON export", async () => {
  const calls = [];
  const row = { id: actorId, created_at: "2026-08-01T00:00:00.123456Z", operator_subject: "operator", operator_name: null, is_self: true, action: "auth.denied", target_type: "authorization", target_id: tenantId, tenant_id: tenantId, tenant_name: "Example", outcome: "DENIED", details: { password: "secret" }, request_id: "request" };
  const controller = new PlatformAuditController({ audit: async (filter) => { calls.push(filter); return { items: [row], next_cursor: null, truncated: false }; } });
  const operatorRequest = { id: "request", platformOperator: { subject: "operator" } };
  const page = await controller.list(operatorRequest, { action: "auth.denied", outcome: "DENIED", targetType: "authorization", targetId: tenantId });
  assert.equal(page.truncated, false);
  assert.equal(calls[0].action, "auth.denied");
  assert.equal(calls[0].outcome, "DENIED");
  const reply = { headers: new Map(), header(name, value) { this.headers.set(name, value); return this; }, send(value) { this.body = value; return this; } };
  await controller.export(operatorRequest, { format: "json", action: "auth.denied" }, reply);
  assert.equal(reply.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(JSON.parse(reply.body).items[0].details.password, "[REDACTED]");
});

test("historic privacy extension reasons stay out of audit lists and exports", async () => {
  const row = {
    id: actorId, actor_type: "USER", actor_id: actorId, action: "privacy.request_deadline_extended",
    target_type: "privacy_request", target_id: actorId, created_at: "2026-08-01T00:00:00Z",
    previous_value: { due_at: "2026-08-05T00:00:00Z" },
    new_value: { due_at: "2026-08-12T00:00:00Z", extension_days: 7, reason: "Private extension text" },
  };
  const controller = new AuditController({
    rows: async () => [row],
    withTenant: async (_, run) => run({ query: async () => ({ rows: [row] }) }),
  });
  const allowed = { due_at: row.new_value.due_at, extension_days: 7 };
  const [listed] = await controller.list(request);
  assert.deepEqual(listed.new_value, allowed);
  const reply = { header() { return this; }, send(body) { this.body = body; } };
  await controller.export(request, reply, "2026-08-01", "2026-08-02", "1", undefined, { format: "json" });
  assert.deepEqual(JSON.parse(reply.body).items[0].new_value, allowed);
  const csv = auditCsv([row]);
  assert.doesNotMatch(csv, /Private extension text/u);
  assert.match(csv, /extension_days/u);
  assert.equal(row.new_value.reason, "Private extension text");
  assert.match(auditCsv([{ ...row, action: "delivery.blocked", new_value: { reason: "LIMIT_REACHED" } }]), /LIMIT_REACHED/u);
});
