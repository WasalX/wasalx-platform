import assert from "node:assert/strict";
import test from "node:test";
import { BadRequestException, ConflictException } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { GroupsController } from "../services/control-api/dist/groups.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const groupId = "12000000-0000-4000-8000-000000000001";
const connectionId = "11000000-0000-4000-8000-000000000001";
const ruleSetId = "13000000-0000-4000-8000-000000000001";
const request = {
  id: "request-1",
  principal: {
    subject: "subject-1",
    userId: "14000000-0000-4000-8000-000000000001",
    tenantId,
    email: "admin@example.test",
    displayName: "Admin",
    role: "tenant_admin",
  },
};
const readyCatalogs = { verifySelection: async () => [] };
const operation = (sql) => {
  if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
  if (sql.includes("FROM bot_flow_operations")) return { rows: [] };
  if (sql.includes("INSERT INTO bot_flow_operations")) return { rows: [] };
  return null;
};

test("group search is server-side, tenant scoped, bounded, and connection filtered", async () => {
  let statement;
  const controller=new GroupsController({rows:async(tenant,sql,values)=>{statement={tenant,sql,values};return[]}},readyCatalogs);
  assert.deepEqual(await controller.list(request,undefined,"50","  Example  ",connectionId),[]);
  assert.equal(statement.tenant,tenantId);
  assert.match(statement.sql,/g\.tenant_id = \$1[\s\S]*position\(lower\(\$4\)[\s\S]*g\.connection_id=\$5/u);
  assert.deepEqual(statement.values,[tenantId,null,50,"Example",connectionId]);
  await assert.rejects(()=>controller.list(request,undefined,"50","x".repeat(161)),BadRequestException);
  await assert.rejects(()=>controller.list(request,undefined,"50","Example","invalid"),BadRequestException);
});

test("summary projection returns every authorized group as id and enabled without readiness work", async () => {
  let calls = 0;
  let statement;
  const summaryRows = [
    { id: "group-enabled-1", enabled: true },
    { id: "group-disabled", enabled: false },
    { id: "group-enabled-2", enabled: true },
  ];
  const controller = new GroupsController({
    rows: async (tenant, sql, values) => {
      calls += 1;
      statement = { tenant, sql, values };
      return summaryRows;
    },
  }, readyCatalogs);

  const result = await controller.list(request, undefined, "200", undefined, undefined, "summary");

  assert.deepEqual(result, summaryRows, "summary mode must retain all rows, including every enabled group");
  assert.equal(calls, 1, "summary mode must skip the full-list activation-readiness query");
  assert.equal(statement.tenant, tenantId, "summary mode remains tenant scoped");
  assert.equal(statement.values.length, 4, "summary mode without search must bind exactly four values");
  assert.deepEqual(statement.values, [tenantId, null, 200, null]);
  assert.match(statement.sql, /SELECT g\.id,[\s\S]*COALESCE\(b\.state = 'ACTIVE', false\) AS enabled/u);
  assert.match(statement.sql, /g\.tenant_id = \$1/u);
  assert.match(statement.sql, /LIMIT \$3/u);
  assert.match(statement.sql, /g\.connection_id=\$4/u);
  assert.doesNotMatch(statement.sql, /\$5/u, "summary mode without search must use dense parameters through $4 only");
  assert.doesNotMatch(statement.sql, /activation_ready/u);
  assert.doesNotMatch(statement.sql, /LEFT JOIN rule_sets/u, "summary mode without search should not join rule sets");
  assert.deepEqual(Object.keys(result[0]).sort(), ["enabled", "id"]);

  const summaryCalls = calls;
  await controller.list(request, undefined, "200", "Example", undefined, "summary");
  assert.equal(statement.values.length, 5, "summary mode with search must bind exactly five values");
  assert.deepEqual(statement.values, [tenantId, null, 200, null, "Example"]);
  assert.match(statement.sql, /LEFT JOIN rule_sets/u, "summary mode with search must join rule sets");
  assert.match(statement.sql, /\$5::text/u, "summary search must use the dense fifth parameter");
  assert.match(statement.sql, /g\.connection_id=\$4/u);

  const fullRows = summaryRows.map((row) => ({
    ...row,
    display_name: "A representative group name",
    provider_display_name: "A provider group name",
    external_group_id: "12025550123@g.us",
    connection_id: connectionId,
    connection_name: "Primary connection",
    rule_set_name: "Reference rules",
    participant_count: 100,
    last_synced_at: "2026-12-29T00:00:00.000Z",
    binding_revision: 12,
    activation_ready: true,
  }));
  assert.ok(
    Buffer.byteLength(JSON.stringify(result)) < Buffer.byteLength(JSON.stringify(fullRows)),
    "summary response bytes must be smaller than a normal group-list payload",
  );

  let fullCalls = 0;
  const fullController = new GroupsController({
    rows: async (_tenant, sql) => {
      fullCalls += 1;
      return sql.includes("WITH cursor AS") ? fullRows : summaryRows.map((row) => ({ group_id: row.id }));
    },
  }, readyCatalogs);
  await fullController.list(request, undefined, "200");
  assert.equal(fullCalls, 2, "normal lists retain the readiness query");
  assert.ok(summaryCalls < fullCalls, "summary mode query-count proxy must improve over the normal list");

  await assert.rejects(
    () => controller.list(request, undefined, "200", undefined, undefined, "unsupported"),
    (error) => error instanceof BadRequestException && /projection is invalid/u.test(error.message),
  );
  await controller.list(request, undefined, "200", undefined, undefined, "full");
  await assert.rejects(
    () => controller.list(request, undefined, "200", undefined, undefined, ""),
    (error) => error instanceof BadRequestException && /projection is invalid/u.test(error.message),
  );
  await assert.rejects(
    () => controller.list(request, undefined, "200", undefined, undefined, ["summary", "full"]),
    (error) => error instanceof BadRequestException && /projection is invalid/u.test(error.message),
  );
  await assert.rejects(
    () => controller.list(request, undefined, ["200", "100"]),
    BadRequestException,
  );
});

test("concurrent activation constraint becomes an actionable conflict without hiding other database errors", async () => {
  const error = Object.assign(new Error("private database detail"), { code: "23505", constraint: "group_designated_binding_unique" });
  const controller = new GroupsController({ withTenant: async () => { throw error; } }, readyCatalogs);
  const actionable = result => result instanceof ConflictException && result.getResponse().code === "GROUP_BOT_ALREADY_DESIGNATED"
    && !JSON.stringify(result.getResponse()).includes("private database detail");
  const binding = { ruleSetId, zammadGroupId: "2", acknowledgementTemplate: "Cases {{tickets}}", agentPrefix: "Support", expectedRevision: 0 };
  await assert.rejects(() => controller.toggle(request, groupId, "race", { enabled: true, expectedRevision: 1 }), actionable);
  await assert.rejects(() => controller.bind(request, groupId, "bind-race", binding), actionable);
  error.constraint = "unrelated_constraint";
  await assert.rejects(() => controller.toggle(request, groupId, "other", { enabled: true, expectedRevision: 1 }), result => result === error);
  await assert.rejects(() => controller.bind(request, groupId, "bind-other", binding), result => result === error);
});

test("after-hours settings identify an invalid group row", async () => {
  const controller = new GroupsController({
    withTenant: async () => assert.fail("Invalid group settings must never reach the database"),
  }, readyCatalogs);
  const binding = { ruleSetId, zammadGroupId: "2", acknowledgementTemplate: "Received", agentPrefix: "Support", expectedRevision: 0 };
  for (const afterHours of [
    { afterHoursZammadGroupId: "3" },
    { businessHoursMode: "ZAMMAD_CALENDAR", businessHoursCalendarId: "5", afterHoursZammadGroupId: "group-name" },
    { businessHoursMode: "ZAMMAD_CALENDAR", businessHoursCalendarId: "5", afterHoursAcknowledgementTemplate: "bad\u0000value" },
  ]) {
    await assert.rejects(
      () => controller.bind(request, groupId, "invalid-after-hours", { ...binding, ...afterHours }),
      (error) => error instanceof BadRequestException && error.message.includes(groupId),
    );
  }
});

test("group activation fails closed when any runtime dependency is not ready", async () => {
  const client = {
    async query(sql) {
      const receipt = operation(sql); if (receipt) return receipt;
      if (sql.includes("FOR UPDATE OF c,g")) return { rows: [{ id: groupId }] };
      if (sql.includes("FOR UPDATE OF b")) return { rows: [{ id: "binding-1", state: "DRAFT", revision: 1 }] };
      if (sql.includes("enabled_rule_count")) {
        assert.match(sql, /rule_stats AS MATERIALIZED/);
        return {
          rows: [{
            binding_id: "binding-1",
            connection_state: "DEGRADED",
            zammad_state: "WORKING",
            rule_set_state: "ACTIVE",
            enabled_rule_count: "1",
            working_session_count: "0",
            pending_operation_count: "0",
            webhook_route_state: "ACTIVE",
            provider: "WAHA",
            sync_state: "ACTIVE",
            last_synced_at: new Date().toISOString(),
            waha_worker_ready_count: "1",
            zammad_group_id: "2",
            assignment_mode: "zammad_auto",
            fixed_owner_id: null,
            sla_policy_id: null,
            business_hours_mode: "ALWAYS",
            business_hours_calendar_id: null,
          }],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const database = { withTenant: async (_tenant, operation) => operation(client) };
  const controller = new GroupsController(database, readyCatalogs);
  await assert.rejects(
    () => controller.toggle(request, groupId, "activate-degraded", { enabled: true, expectedRevision: 1 }),
    (error) => error instanceof BadRequestException && error.getResponse()?.code === "CONNECTION_NOT_WORKING",
  );
});

test("group activation succeeds only after connection, session, Zammad, and rules are ready", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      const receipt = operation(sql); if (receipt) return receipt;
      if (sql.includes("FOR UPDATE OF c,g")) return { rows: [{ id: groupId }] };
      if (sql.includes("FOR UPDATE OF b")) return { rows: [{ id: "binding-1", state: "DRAFT", revision: 1 }] };
      if (sql.includes("enabled_rule_count")) {
        return {
          rows: [{
            binding_id: "binding-1",
            connection_state: "WORKING",
            zammad_state: "WORKING",
            rule_set_state: "ACTIVE",
            enabled_rule_count: "1",
            working_session_count: "1",
            pending_operation_count: "0",
            webhook_route_state: "ACTIVE",
            provider: "WAHA",
            sync_state: "ACTIVE",
            last_synced_at: new Date().toISOString(),
            waha_worker_ready_count: "1",
            zammad_group_id: "2",
            assignment_mode: "zammad_auto",
            fixed_owner_id: null,
            sla_policy_id: null,
            business_hours_mode: "ALWAYS",
            business_hours_calendar_id: null,
          }],
        };
      }
      if (sql.includes("UPDATE group_bindings")) {
        calls.push("activated");
        return { rows: [{ id: "binding-1", state: "ACTIVE", revision: 2 }] };
      }
      if (sql.includes("app.record_group_binding_version")) return { rows: [{}] };
      if (sql.includes("INSERT INTO audit_events")) {
        calls.push("audited");
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const database = { withTenant: async (_tenant, operation) => operation(client) };
  const controller = new GroupsController(database, readyCatalogs);
  assert.deepEqual(await controller.toggle(request, groupId, "activate-ready", { enabled: true, expectedRevision: 1 }), { id: "binding-1", state: "ACTIVE", revision: 2, duplicate: false });
  assert.deepEqual(calls, ["activated", "audited"]);
});

test("group activation rejects a second designated bot before changing the binding", async () => {
  const client = {
    async query(sql) {
      const receipt = operation(sql); if (receipt) return receipt;
      if (sql.includes("FOR UPDATE OF c,g")) return { rows: [{ id: groupId }] };
      if (sql.includes("FOR UPDATE OF b")) return { rows: [{ id: "binding-1", state: "DRAFT", revision: 1 }] };
      if (sql.includes("enabled_rule_count")) return { rows: [{
        binding_id: "binding-1", connection_state: "WORKING", zammad_state: "WORKING",
        rule_set_state: "ACTIVE", enabled_rule_count: "1", working_session_count: "1",
        pending_operation_count: "0", webhook_route_state: "ACTIVE", provider: "WAHA",
        sync_state: "ACTIVE", last_synced_at: new Date().toISOString(), waha_worker_ready_count: "1",
        designated_binding_conflicts: "1", zammad_group_id: "2", assignment_mode: "zammad_auto",
        fixed_owner_id: null, sla_policy_id: null, business_hours_mode: "ALWAYS", business_hours_calendar_id: null,
      }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const controller = new GroupsController({ withTenant: async (_tenant, run) => run(client) }, readyCatalogs);
  await assert.rejects(
    () => controller.toggle(request, groupId, "activate-second-bot", { enabled: true, expectedRevision: 1 }),
    (error) => error instanceof BadRequestException && error.getResponse()?.code === "GROUP_BOT_ALREADY_DESIGNATED",
  );
});

test("group activation fails closed when the selected Zammad routing target is stale", async () => {
  const client = {
    async query(sql) {
      const receipt = operation(sql); if (receipt) return receipt;
      if (sql.includes("FOR UPDATE OF c,g")) return { rows: [{ id: groupId }] };
      if (sql.includes("FOR UPDATE OF b")) return { rows: [{ id: "binding-1", state: "DRAFT", revision: 1 }] };
      if (sql.includes("enabled_rule_count")) return { rows: [{
        binding_id: "binding-1", connection_state: "WORKING", zammad_state: "WORKING",
        rule_set_state: "ACTIVE", enabled_rule_count: "1", working_session_count: "1",
        pending_operation_count: "0", webhook_route_state: "ACTIVE", provider: "WAHA",
        sync_state: "ACTIVE", last_synced_at: new Date().toISOString(), waha_worker_ready_count: "1",
        zammad_group_id: "2", assignment_mode: "fixed_owner", fixed_owner_id: "19",
        sla_policy_id: null, business_hours_mode: "ALWAYS", business_hours_calendar_id: null,
      }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const catalogs = { verifySelection: async () => ["the selected fixed owner is not assigned to the selected Zammad group"] };
  const controller = new GroupsController({ withTenant: async (_tenant, operation) => operation(client) }, catalogs);
  await assert.rejects(
    () => controller.toggle(request, groupId, "activate-stale", { enabled: true, expectedRevision: 1 }),
    (error) => {
      assert.ok(error instanceof BadRequestException);
      assert.deepEqual(error.getResponse(), {
        statusCode: 400,
        code: "ZAMMAD_ROUTING_NOT_READY",
        message: `Group ${groupId}: the selected fixed owner is not assigned to the selected Zammad group`,
      });
      return true;
    },
  );
});

test("binding configuration validates enums, identifiers, and fixed-owner semantics before database access", async () => {
  const controller = new GroupsController({
    withTenant: async () => {
      throw new Error("Database must not be called for invalid input");
    },
  }, readyCatalogs);
  const validBase = {
    ruleSetId,
    zammadGroupId: "2",
    acknowledgementTemplate: "Cases {{tickets}}",
    agentPrefix: "Support",
  };
  await assert.rejects(
    () => controller.bind(request, groupId, "bind-fixed", { ...validBase, assignmentMode: "fixed_owner" }),
    (error) => error instanceof BadRequestException && /fixed owner is required/i.test(error.message),
  );
  await assert.rejects(
    () => controller.bind(request, groupId, "bind-priority", { ...validBase, defaultPriority: "critical" }),
    (error) => error instanceof BadRequestException && /priority is invalid/i.test(error.message),
  );
  await assert.rejects(
    () => controller.bind(request, groupId, "bind-state", { ...validBase, state: "WORKING" }),
    (error) => error instanceof BadRequestException && /state is invalid/i.test(error.message),
  );
  await assert.rejects(
    () => controller.bind(request, groupId, "bind-placement", { ...validBase, agentIdentityPlacement: "SIDE" }),
    (error) => error instanceof BadRequestException && /identity placement is invalid/i.test(error.message),
  );
});

test("group binding writes after-hours fields with revision and workflow guards", async () => {
  const previous = {
    id: "binding-1", revision: "2",
    acknowledgement_template: "Received", agent_prefix: "Support", agent_identity_placement: "HEADER",
    after_hours_zammad_group_id: "3", after_hours_acknowledgement_template: "Original",
  };
  const binding = {
    ruleSetId, zammadGroupId: "2", acknowledgementTemplate: "Received", agentPrefix: "Support",
    businessHoursMode: "ZAMMAD_CALENDAR", businessHoursCalendarId: "5", expectedRevision: 2,
  };
  const saves = [];
  let mode = "LEGACY";
  let row = previous;
  const client = { async query(sql, values) {
    const receipt = operation(sql); if (receipt) return receipt;
    if (sql.includes("FOR UPDATE OF c,g")) return { rows: [{ wasalx_name: null }] };
    if (sql.includes("FOR UPDATE OF b")) return { rows: row ? [{ ...row }] : [] };
    if (sql.includes("FROM ticket_event_bindings")) {
      assert.deepEqual(values, [tenantId, groupId, "reference_received"]);
      return { rows: mode === "LEGACY" ? [] : [{ mode, flow_version_id: mode === "CUSTOM" ? "workflow" : null }] };
    }
    if (sql.includes("INSERT INTO group_bindings")) {
      assert.match(sql, /after_hours_zammad_group_id, after_hours_acknowledgement_template/u);
      assert.match(sql, /SELECT [^\n]*\$18, \$19/u);
      saves.push(values.slice(17));
      return { rows: [{ id: previous.id, state: "DRAFT", revision: 3 }] };
    }
    if (/record_group_binding_version|UPDATE whatsapp_groups|INSERT INTO audit_events/u.test(sql)) return { rows: [] };
    assert.fail("Unexpected SQL: " + sql);
  } };
  const controller = new GroupsController({ withTenant: async (_tenant, run) => run(client) }, readyCatalogs);
  const changes = { afterHoursZammadGroupId: "6", afterHoursAcknowledgementTemplate: "Changed" };
  for (const [name, fields] of [
    ["kept", {}],
    ["cleared", { afterHoursZammadGroupId: null, afterHoursAcknowledgementTemplate: null }],
    ["always", { businessHoursMode: "ALWAYS", businessHoursCalendarId: null }],
    ["updated", changes],
  ]) {
    await controller.bind(request, groupId, `after-hours-${name}`, { ...binding, ...fields });
  }
  assert.deepEqual(saves, [["3", "Original"], [null, null], [null, null], ["6", "Changed"]]);

  for (const workflow of ["CUSTOM", "OFF"]) {
    mode = workflow;
    await assert.rejects(
      () => controller.bind(request, groupId, `managed-${workflow}`, { ...binding, ...changes }),
      (error) => error instanceof ConflictException && /managed by ticket workflows/u.test(error.message),
    );
  }
  row = null;
  await assert.rejects(
    () => controller.bind(request, groupId, "managed-new-binding", { ...binding, expectedRevision: 0, ...changes }),
    (error) => error instanceof ConflictException && /managed by ticket workflows/u.test(error.message),
  );
  assert.equal(saves.length, 4);
});

test("binding configuration stores the tenant alias separately from the provider display name", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      const receipt = operation(sql); if (receipt) return receipt;
      if (sql.includes("FOR UPDATE OF c,g")) return { rows: [{ wasalx_name: null }] };
      if (sql.includes("FOR UPDATE OF b")) return { rows: [] };
      if (sql.includes("INSERT INTO group_bindings")) return { rows: [{ id: "binding-1", state: "DRAFT", revision: 1 }] };
      if (sql.includes("app.record_group_binding_version")) return { rows: [{}] };
      if (sql.includes("UPDATE whatsapp_groups")) {
        calls.push({ type: "alias", values });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO audit_events")) {
        calls.push({ type: "audit" });
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const database = { withTenant: async (_tenant, operation) => operation(client) };
  const controller = new GroupsController(database, readyCatalogs);
  assert.deepEqual(
    await controller.bind(request, groupId, "bind-alias", {
      displayName: "Riyadh · Evening dispatch",
      ruleSetId,
      zammadGroupId: "2",
      acknowledgementTemplate: "Cases {{tickets}}",
      agentPrefix: "Dispatch",
      agentIdentityPlacement: "FOOTER",
      state: "DRAFT",
      expectedRevision: 0,
    }),
    { id: "binding-1", state: "DRAFT", revision: 1, duplicate: false },
  );
  assert.deepEqual(calls, [
    { type: "alias", values: ["Riyadh · Evening dispatch", tenantId, groupId] },
    { type: "audit" },
  ]);
});
