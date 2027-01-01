import assert from "node:assert/strict";
import test from "node:test";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  NestFactory,
  Reflector,
} from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { CustomProviderLifecycleController } from "../services/control-api/dist/custom-provider-lifecycle.controller.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { registerJsonBodyGuard } from "../services/control-api/dist/json-body-guard.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import {
  connection,
  expectedCapabilities,
  provider,
  reference,
  tenant,
} from "./helpers/custom-http-lifecycle.mjs";

const revisionId = "00000000-0000-4000-8000-00000000000a";
const other = "00000000-0000-4000-8000-00000000000b";
const userId = "00000000-0000-4000-8000-00000000000c";
const admin = "tenant_admin";
const path = `/v1/custom-providers/${connection}/`;
const draft = { expectedVersion: 1, configuration: provider() };
const revision = { expectedVersion: 1, revisionId };
const rotate = {
  expectedVersion: 1,
  field: "token",
  reference: reference("token"),
};
const commands = {
  create: draft,
  draft,
  publish: revision,
  activate: revision,
  rollback: revision,
  pause: { expectedVersion: 1 },
  rotate,
};
const privateData =
  /secret:\/\/|sentinel|example\.invalid|webhookSecretRef|"configuration"|ZodError|unrecognized_keys/iu;

async function api(t, database = {}) {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  class TestModule {}
  Module({
    controllers: [CustomProviderLifecycleController],
    providers: [{ provide: DatabaseService, useValue: database }],
  })(TestModule);
  const adapter = new FastifyAdapter();
  registerJsonBodyGuard(adapter);
  const app = await NestFactory.create(TestModule, adapter, {
    logger: false,
    rawBody: true,
  });
  t.after(() => app.close());
  const reflector = new Reflector();
  const auth = {
    async authenticate(token, tenantId) {
      return {
        tenantId,
        userId,
        role: token === "no-mfa" ? admin : token,
        authenticatedAt: now / 1000,
        authenticationMethods: token === "no-mfa" ? [] : ["mfa"],
      };
    },
  };
  app.useGlobalGuards(
    new AuthGuard(auth, reflector),
    new PermissionGuard(reflector),
  );
  await app.init();
  return async (
    route,
    payload,
    { role = admin, tenantId = tenant, base = path } = {},
  ) => {
    const response = await app.inject({
      method: payload === undefined ? "GET" : "POST",
      url: base + route,
      headers: {
        "x-wasalx-tenant-id": tenantId,
        ...(role && { authorization: `Bearer ${role}` }),
        ...(payload !== undefined && { "content-type": "application/json" }),
      },
      payload,
    });
    assert.doesNotMatch(response.body, privateData);
    return response;
  };
}

test("every provider route requires authenticated connection writers and remains separate from ping", async (t) => {
  const send = await api(t);
  for (const [route, body] of Object.entries({
    ...commands,
    revisions: undefined,
  })) {
    for (const role of ["", "agent", "supervisor", "auditor"]) {
      const result = await send(route, body, { role });
      assert.equal(result.statusCode, role ? 403 : 401, route);
    }
  }
  assert.equal(
    (await send("test-ping", {}, { base: "/v1/custom-providers/" })).statusCode,
    404,
  );
  assert.equal((await send("delete", {})).statusCode, 404);
});

test("all commands reach privileged authentication inside the principal's tenant transaction", async (t) => {
  const scopes = [];
  const send = await api(t, {
    async withTenant(id, run) {
      scopes.push(id);
      return run({
        async query(sql, args) {
          assert.match(
            sql,
            /SELECT privileged_reauth_minutes FROM tenant_settings/,
          );
          assert.deepEqual(args, [tenant]);
          return { rows: [{ privileged_reauth_minutes: 10 }] };
        },
      });
    },
  });
  for (const [route, payload] of Object.entries(commands)) {
    const result = await send(route, payload, { role: "no-mfa" });
    assert.equal(result.statusCode, 403, route);
    assert.equal(result.json().code, "REAUTHENTICATION_REQUIRED");
  }
  assert.deepEqual(
    scopes,
    Object.keys(commands).map(() => tenant),
  );
});

test("credential ownership uses one tenant spelling even for uppercase UUID headers", async (t) => {
  const scopes = [];
  const send = await api(t, {
    withTenant(id, run) {
      scopes.push(id);
      return run({
        query: async () => ({ rows: [{ privileged_reauth_minutes: 10 }] }),
      });
    },
  });
  const options = { role: "no-mfa", tenantId: other.toUpperCase() };
  const canonical = reference("webhook").replace(tenant, other);
  const body = { ...rotate, field: "webhook", reference: canonical };
  assert.equal((await send("rotate", body, options)).statusCode, 403);
  assert.equal(
    (
      await send(
        "rotate",
        { ...body, reference: canonical.replace(other, other.toUpperCase()) },
        options,
      )
    ).statusCode,
    400,
  );
  assert.deepEqual(scopes, [other]);
});

test("strict action inputs reject malformed keys, IDs, versions, bindings and oversized bodies before writes", async (t) => {
  const send = await api(t);
  for (const [route, body] of Object.entries(commands)) {
    for (const extra of [
      { tenantId: other },
      { connectionId: other },
      { action: "pause" },
      { sentinel: true },
    ])
      assert.equal(
        (await send(route, { ...body, ...extra })).statusCode,
        400,
        route,
      );
    assert.equal((await send(route + "?tenantId=other", body)).statusCode, 400);
    assert.equal(
      (await send(route, body, { base: "/v1/custom-providers/sentinel/" }))
        .statusCode,
      400,
    );
  }
  for (const expectedVersion of [
    0,
    -1,
    1.1,
    "1",
    null,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.equal((await send("pause", { expectedVersion })).statusCode, 400);
  for (const route of ["publish", "activate", "rollback"]) {
    for (const id of [revisionId.toUpperCase(), "sentinel", null, [revisionId]])
      assert.equal(
        (await send(route, { ...revision, revisionId: id })).statusCode,
        400,
      );
  }
  for (const configuration of [
    null,
    [],
    { ...provider(), schemaVersion: 1 },
    { ...provider(), webhookSecretRef: "sentinel" },
    { ...provider(), definition: { ...provider().definition, sentinel: true } },
  ])
    assert.equal(
      (await send("create", { ...draft, configuration })).statusCode,
      400,
    );
  for (const extra of [
    { field: "sentinel" },
    { field: "webhook" },
    { reference: "sentinel" },
    { reference: reference("token").replace(tenant, other) },
    { reference: reference("token").replace(connection, other) },
    { reference: reference("token").replace("token", "secret") },
  ])
    assert.equal(
      (await send("rotate", { ...rotate, ...extra })).statusCode,
      400,
    );
  assert.equal((await send("draft", '{"sentinel":')).statusCode, 400);
  assert.equal(
    (await send("draft", { ...draft, sentinel: "أ".repeat(33_000) }))
      .statusCode,
    413,
  );
});

test("create returns and audits only a scoped receipt, with stale versions and foreign bindings rejected", async (t) => {
  const audits = [];
  const send = await api(t, {
    async withTenant(id, run) {
      assert.equal(id, tenant);
      return run({
        async query(sql, args) {
          if (sql.includes("privileged_reauth_minutes"))
            return { rows: [{ privileged_reauth_minutes: 10 }] };
          assert.equal(args[0], tenant);
          if (sql.includes("INSERT INTO audit_events")) {
            audits.push(args);
            return { rowCount: 1 };
          }
          assert.equal(args[1], connection);
          if (sql.includes("FROM messaging_connections c"))
            return {
              rows: [
                {
                  state: "PROVISIONING",
                  version: "1",
                  channel_key: "CHAT",
                  active_revision_id: null,
                },
              ],
            };
          if (sql.includes("FROM messaging_connection_revisions"))
            return { rows: [] };
          if (sql.includes("INSERT INTO messaging_connection_revisions")) {
            assert.equal(args[3].webhookSecretRef, reference("webhook"));
            return { rows: [{ id: revisionId }], rowCount: 1 };
          }
          if (sql.includes("UPDATE messaging_connections"))
            return { rows: [{ version: "2" }], rowCount: 1 };
          assert.fail("unexpected query");
        },
      });
    },
  });
  const created = await send("create", draft, { role: "tenant_owner" });
  assert.equal(created.statusCode, 200);
  assert.equal(created.headers["cache-control"], "no-store");
  const receipt = {
    connectionId: connection,
    revisionId,
    activeRevisionId: null,
    version: 2,
    state: "PROVISIONING",
  };
  assert.deepEqual(created.json(), receipt);
  assert.equal(
    (await send("create", { ...draft, expectedVersion: 2 })).statusCode,
    409,
  );
  assert.equal((await send("draft", draft)).statusCode, 409);
  const foreign = provider();
  foreign.webhookSecretRef = reference("webhook").replace(tenant, other);
  assert.equal(
    (await send("create", { ...draft, configuration: foreign })).statusCode,
    400,
  );
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].slice(0, 5), [
    tenant,
    userId,
    "custom_http.create",
    "messaging_connection",
    connection,
  ]);
  assert.deepEqual(audits[0][6], receipt);
  assert.ok(audits[0][7]);
  assert.doesNotMatch(JSON.stringify(audits), privateData);
});

test("each write dispatches its own lifecycle transition and returns the new connection version", async (t) => {
  const active = "00000000-0000-4000-8000-00000000000d";
  const newId = "00000000-0000-4000-8000-00000000000e";
  const nextRef = reference("token").replace(/3$/, "4");
  const revisionRow = (id, state, published) => ({
    id,
    state,
    published,
    revision_no: id === active ? "2" : "1",
    capability_snapshot: expectedCapabilities(true),
    configuration: { schemaVersion: 1, ...provider() },
  });
  const live = revisionRow(active, "ACTIVE", true);
  const retired = revisionRow(revisionId, "RETIRED", true);
  const audits = [];
  const inserts = [];
  let rows;
  const send = await api(t, {
    async withTenant(id, run) {
      assert.equal(id, tenant);
      return run({
        async query(sql, args) {
          if (sql.includes("privileged_reauth_minutes"))
            return { rows: [{ privileged_reauth_minutes: 10 }] };
          if (sql.includes("FROM messaging_connections c"))
            return {
              rows: [
                {
                  state: "WORKING",
                  version: "1",
                  channel_key: "CHAT",
                  active_revision_id: active,
                },
              ],
            };
          if (sql.includes("FROM messaging_connection_revisions"))
            return { rows: structuredClone(rows) };
          if (sql.includes("INSERT INTO messaging_connection_revisions")) {
            inserts.push(args[3]);
            return { rows: [{ id: newId }], rowCount: 1 };
          }
          if (sql.includes("UPDATE messaging_connections"))
            return { rows: [{ version: "2" }], rowCount: 1 };
          if (sql.includes("INSERT INTO audit_events")) audits.push(args);
          else
            assert.match(
              sql,
              /UPDATE messaging_(connection_revisions|webhook_routes)/,
            );
          return { rowCount: 1 };
        },
      });
    },
  });
  for (const [action, prior, resultId, resultActive] of [
    ["draft", [live], newId, active],
    [
      "publish",
      [revisionRow(revisionId, "DRAFT", false), live],
      revisionId,
      active,
    ],
    [
      "activate",
      [revisionRow(revisionId, "DRAFT", true), live],
      revisionId,
      revisionId,
    ],
    ["pause", [live], active, active],
    ["rollback", [live, retired], newId, newId],
    ["rotate", [live], newId, newId],
  ]) {
    rows = prior;
    const payload =
      action === "rotate"
        ? { ...rotate, reference: nextRef }
        : commands[action];
    const response = await send(action, payload);
    assert.equal(response.statusCode, 200, action);
    assert.deepEqual(response.json(), {
      connectionId: connection,
      version: 2,
      state: action === "pause" ? "PAUSED" : "WORKING",
      revisionId: resultId,
      activeRevisionId: resultActive,
    });
    assert.equal(audits.at(-1)[2], "custom_http." + action);
    assert.deepEqual(audits.at(-1)[6], response.json());
  }
  assert.equal(inserts.at(-1).definition.auth.token, nextRef);
  assert.doesNotMatch(JSON.stringify(audits), privateData);
});

test("revision history reads one tenant-bound page, preserves bigint cursors and omits private fields", async (t) => {
  const calls = [];
  const base = {
    version: "7",
    state: "WORKING",
    active_revision_id: other,
    configuration: provider(),
    secret_reference: reference("token"),
  };
  const send = await api(t, {
    async rows(id, sql, args) {
      calls.push([id, ...args]);
      assert.match(sql, /c\.tenant_id=\$1 AND c\.id=\$2/);
      assert.match(sql, /tenant_id=c\.tenant_id AND connection_id=c\.id/);
      assert.match(sql, /a\.provider_key='custom_http'/);
      assert.match(sql, /revision_no<\$3/);
      assert.match(sql, /ORDER BY revision_no DESC LIMIT \$4/);
      assert.doesNotMatch(
        sql,
        /configuration|secret_reference|capability_snapshot|SELECT \*/i,
      );
      if (id !== tenant) return [];
      const older = {
        ...base,
        revision_id: other,
        revision_no: "2",
        revision_state: "ACTIVE",
        published: true,
      };
      if (args[2] === "2") return [{ ...base, revision_id: null }];
      if (args[2]) return [older];
      return [
        {
          ...base,
          revision_id: revisionId,
          revision_no: "9007199254740993",
          revision_state: "DRAFT",
          published: false,
        },
        older,
      ];
    },
  });
  const summary = {
    connectionId: connection,
    version: 7,
    state: "WORKING",
    activeRevisionId: other,
  };
  const first = await send("revisions?limit=1");
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["cache-control"], "no-store");
  assert.deepEqual(first.json(), {
    ...summary,
    revisions: [
      {
        revisionId,
        revisionNo: "9007199254740993",
        state: "DRAFT",
        published: false,
      },
    ],
    nextBefore: "9007199254740993",
  });
  const last = await send("revisions?before=" + first.json().nextBefore);
  assert.deepEqual(last.json(), {
    ...summary,
    revisions: [
      { revisionId: other, revisionNo: "2", state: "ACTIVE", published: true },
    ],
    nextBefore: null,
  });
  const empty = await send("revisions?before=2&limit=100");
  assert.deepEqual(empty.json(), {
    ...summary,
    revisions: [],
    nextBefore: null,
  });
  assert.equal(
    (await send("revisions", undefined, { tenantId: other })).statusCode,
    404,
  );
  for (const query of [
    "limit=0",
    "limit=101",
    "limit=1.1",
    "limit=1&limit=2",
    "before=0",
    "before=01",
    "before=9223372036854775808",
    "before=1&before=2",
    "tenantId=sentinel",
  ])
    assert.equal((await send("revisions?" + query)).statusCode, 400);
  assert.deepEqual(calls, [
    [tenant, tenant, connection, null, 2],
    [tenant, tenant, connection, "9007199254740993", 26],
    [tenant, tenant, connection, "2", 101],
    [other, other, connection, null, 26],
  ]);
});
