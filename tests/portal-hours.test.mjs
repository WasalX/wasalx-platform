import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PortalWorkspaceController } from "../services/control-api/dist/portal-workspace.controller.js";
import { ZammadRoutingCatalogService } from "../services/control-api/dist/zammad-routing-catalog.service.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const instanceId = "11000000-0000-4000-8000-000000000001";
const operationId = "12000000-0000-4000-8000-000000000001";
const actor = {
  instance_id: instanceId,
  native_user_id: "12",
  revision: 4,
  base_url: "https://case.example.test",
  service_secret_reference: "synthetic-secret",
  privacy_secret_reference: "synthetic-privacy",
};
const setupWrites = [
  "HOURS_CREATE",
  "HOURS_SAVE",
  "HOURS_DELETE",
  "TARGET_CREATE",
  "TARGET_SAVE",
  "TARGET_DELETE",
  "TARGET_ALERTS_SAVE",
];
const principal = (role, age = 0) => ({
  tenantId,
  userId: "30000000-0000-4000-8000-000000000003",
  email: "owner@example.invalid",
  subject: "staff-subject",
  role,
  authenticatedAt: Math.floor(Date.now() / 1000) - age,
  authenticationMethods: ["mfa"],
});

function controller(t, { used = false, usage = [] } = {}) {
  const bindings = [];
  const instance = new PortalWorkspaceController(
    {
      rows: async (tenant, sql, values) => {
        assert.equal(tenant, tenantId);
        if (!sql.includes("group_bindings")) return [actor];
        assert.match(sql, /tenant_id=\$1/u);
        assert.equal(values[0], tenantId);
        bindings.push({ sql, values });
        return sql.includes("EXISTS") ? [{ used }] : usage;
      },
      withTenant: async (tenant, block) => {
        assert.equal(tenant, tenantId);
        return block({
          query: async () => ({ rows: [{ privileged_reauth_minutes: 15 }] }),
        });
      },
    },
    {
      resolveCredentials: async () => ({
        apiToken: "synthetic-token",
        jwtSecret: "synthetic-signing-secret",
      }),
    },
  );
  const previous = [process.env.OIDC_ISSUER, process.env.OIDC_AUDIENCE];
  process.env.OIDC_ISSUER = "https://identity.example.test";
  process.env.OIDC_AUDIENCE = "wasalx-api";
  t.after(() => {
    for (const [index, name] of ["OIDC_ISSUER", "OIDC_AUDIENCE"].entries())
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
  });
  return { instance, bindings };
}

test("working hours and reply targets are changed only by a role with settings:write", async (t) => {
  const { instance, bindings } = controller(t);
  const native = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("denied setup write reached Zammad"),
  );
  for (const operation of setupWrites)
    for (const role of ["tenant_admin", "supervisor", "agent", "auditor"])
      await assert.rejects(
        () =>
          instance.execute(
            { principal: principal(role) },
            { operation, input: { operation_id: operationId } },
          ),
        (error) => error.getStatus() === 403,
        `${role} ${operation}`,
      );
  for (const operation of ["HOURS_LIST", "TARGET_LIST", "TARGET_ALERTS_SHOW"])
    await assert.rejects(
      () =>
        instance.execute(
          { principal: principal("agent") },
          { operation, input: {} },
        ),
      (error) => error.getStatus() === 403,
    );
  assert.equal(native.mock.callCount(), 0);
  assert.deepEqual(bindings, []);
});

test("setup writes need a recent privileged sign-in and keep the native reauthentication answer", async (t) => {
  const { instance } = controller(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return Response.json(
      { code: "REAUTHENTICATION_REQUIRED" },
      { status: 403 },
    );
  });
  for (const operation of setupWrites) {
    const request = { operation, input: { operation_id: operationId } };
    const before = calls;
    await assert.rejects(
      () =>
        instance.execute(
          { principal: principal("tenant_owner", 3600) },
          request,
        ),
      (error) => error.getStatus() === 403,
    );
    assert.equal(calls, before, operation);
    await assert.rejects(
      () => instance.execute({ principal: principal("tenant_owner") }, request),
      (error) =>
        error.getStatus() === 403 &&
        error.getResponse().code === "REAUTHENTICATION_REQUIRED",
    );
    assert.equal(calls, before + 1, operation);
  }
});

test("a lost setup or availability write stays unknown and is not retried", async (t) => {
  for (const [role, operation] of [
    ["tenant_owner", "HOURS_CREATE"],
    ["tenant_owner", "TARGET_SAVE"],
    ["tenant_owner", "TARGET_ALERTS_SAVE"],
    ["agent", "AVAILABILITY_SAVE"],
  ]) {
    const { instance } = controller(t);
    let calls = 0;
    const mock = t.mock.method(globalThis, "fetch", async () => {
      calls += 1;
      throw new Error("socket lost after commit");
    });
    await assert.rejects(
      () =>
        instance.execute(
          { principal: principal(role) },
          { operation, input: { operation_id: operationId } },
        ),
      (error) => error.getResponse().code === "WORKSPACE_OUTCOME_UNKNOWN",
    );
    assert.equal(calls, 1);
    mock.mock.restore();
  }
});

test("an agent reads and changes only the signed-in person's availability", async (t) => {
  const { instance, bindings } = controller(t);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return Response.json({
      available: false,
      since: "2026-12-24T09:00:00.000000Z",
    });
  });
  const request = { principal: principal("agent", 3600) };
  await instance.execute(request, {
    operation: "AVAILABILITY_SHOW",
    input: {},
  });
  await instance.execute(request, {
    operation: "AVAILABILITY_SAVE",
    input: { operation_id: operationId, available: false },
  });
  assert.deepEqual(
    sent.map((envelope) => envelope.actor.native_user_id),
    ["12", "12"],
  );
  assert.deepEqual(bindings, []);
  await assert.rejects(
    () =>
      instance.execute(
        { principal: principal("auditor") },
        {
          operation: "AVAILABILITY_SAVE",
          input: { operation_id: operationId },
        },
      ),
    (error) => error.getStatus() === 403,
  );
});

test("hours and targets used by a WhatsApp group cannot be deleted", async (t) => {
  const native = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ state: "APPLIED" }),
  );
  for (const [operation, key, column] of [
    ["HOURS_DELETE", "hours_id", "business_hours_calendar_id"],
    ["TARGET_DELETE", "target_id", "sla_policy_id"],
  ]) {
    const action = {
      operation,
      input: { operation_id: operationId, expected_version: "v", [key]: "7" },
    };
    const request = { principal: principal("tenant_owner") };
    const used = controller(t, { used: true });
    const before = native.mock.callCount();
    await assert.rejects(
      () => used.instance.execute(request, action),
      (error) =>
        error.getStatus() === 409 &&
        error.getResponse().code === "SETUP_IN_USE",
    );
    assert.equal(native.mock.callCount(), before);
    assert.ok(used.bindings[0].sql.includes(`${column}=$2`));
    assert.deepEqual(used.bindings[0].values, [tenantId, "7"]);
    const free = controller(t);
    assert.deepEqual(await free.instance.execute(request, action), {
      state: "APPLIED",
    });
  }
});

test("lists add WhatsApp group use and report who can manage by workspace role", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      items: [{ id: "1", used_by: 2 }, { id: "2" }],
      next_cursor: null,
      can_manage: true,
    }),
  );
  for (const [role, manage] of [
    ["tenant_owner", true],
    ["tenant_admin", false],
    ["supervisor", false],
  ])
    for (const operation of ["HOURS_LIST", "TARGET_LIST"]) {
      const { instance, bindings } = controller(t, {
        usage: [{ id: "1", used: 3 }],
      });
      const result = await instance.execute(
        { principal: principal(role) },
        { operation, input: {} },
      );
      assert.equal(result.can_manage, manage, `${role} ${operation}`);
      assert.deepEqual(result.items, [
        { id: "1", used_by: 5 },
        { id: "2", used_by: 0 },
      ]);
      assert.deepEqual(bindings[0].values, [tenantId, ["1", "2"]]);
    }
});

test("only an owner is offered to change who gets reply target alerts", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ warn_minutes: 10, version: "1", can_manage: true }),
  );
  for (const [role, manage] of [
    ["tenant_owner", true],
    ["tenant_admin", false],
    ["supervisor", false],
  ])
    assert.deepEqual(
      await controller(t).instance.execute(
        { principal: principal(role) },
        { operation: "TARGET_ALERTS_SHOW", input: {} },
      ),
      { warn_minutes: 10, version: "1", can_manage: manage },
      role,
    );
});

test("the routing catalog still reads edited hours and targets", async (t) => {
  const routes = {
    "/api/v1/users/me": { id: 1, group_ids: { 1: ["full"] } },
    "/api/v1/groups": [{ id: 1, name: "Support", active: true }],
    "/api/v1/users": [],
    // The add-on returns native columns; Zammad SLAs and calendars have no active column.
    "/api/v1/wasalx/service/catalog": {
      slas: [{ id: 3, name: "Fast", calendar_id: 2 }],
      calendars: [
        {
          id: 2,
          name: "Riyadh",
          timezone: "Asia/Riyadh",
          business_hours: {
            mon: {
              active: true,
              timeframes: [
                ["09:00", "12:00"],
                ["13:00", "23:59"],
              ],
            },
            fri: { active: false, timeframes: [] },
          },
          public_holidays: {
            "2026-09-23": { active: true, summary: "National day" },
          },
        },
      ],
    },
  };
  t.mock.method(globalThis, "fetch", async (url) =>
    Response.json(routes[new URL(url).pathname]),
  );
  const catalog = await new ZammadRoutingCatalogService(
    {
      rows: async () => [
        { ...actor, id: instanceId, tenant_id: tenantId, state: "WORKING" },
      ],
    },
    { resolveApiToken: async () => "synthetic-token" },
  ).get(tenantId);
  assert.deepEqual(catalog.slas, [
    { id: "3", name: "Fast", active: true, calendarId: "2" },
  ]);
  assert.deepEqual(catalog.calendars, [
    { id: "2", name: "Riyadh", active: true, timezone: "Asia/Riyadh" },
  ]);
});

test("the shared contract names every operation the control API admits", () => {
  const contract = readFileSync(
    new URL("../lib/hours-contract.ts", import.meta.url),
    "utf8",
  );
  for (const operation of [
    ...setupWrites,
    "HOURS_LIST",
    "TARGET_LIST",
    "TARGET_ALERTS_SHOW",
    "AVAILABILITY_SHOW",
    "AVAILABILITY_SAVE",
  ])
    assert.match(contract, new RegExp(`\\b${operation}: \\{`, "u"));
});
