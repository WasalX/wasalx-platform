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
  provider as fixture,
  tenant,
} from "./helpers/custom-http-lifecycle.mjs";

const revisionId = "00000000-0000-4000-8000-00000000000a";
const other = "00000000-0000-4000-8000-00000000000b";
const userId = "00000000-0000-4000-8000-00000000000c";
const admin = "tenant_admin";
const path = `/v1/custom-providers/${connection}/`;
function provider() {
  const config = fixture();
  const prefix = `secret://${tenant}/connections/${connection}/custom_http/`;
  config.definition.auth.token = prefix + revisionId;
  config.webhookSecretRef = prefix + other;
  return config;
}

const create = {
  expectedVersion: 1,
  expectedDefinitionNo: "0",
  configuration: provider(),
};
const draft = { ...create, expectedDefinitionNo: "1" };
const publish = { expectedVersion: 1, expectedDefinitionNo: "1", revisionId };
const commands = { create, draft, publish };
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
        subject: "synthetic-subject",
        email: "synthetic@example.invalid",
        role: ["no-mfa", "expired"].includes(token) ? admin : token,
        authenticatedAt: now / 1000 - (token === "expired" ? 601 : 0),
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
  for (const action of ["activate", "pause", "rollback", "rotate", "delete"]) {
    assert.equal((await send(action, publish)).statusCode, 404, action);
  }
});

function writes(options) {
  return {
    withTenant(id, run) {
      options.scopes?.push(id);
      assert.equal(id, tenant);
      let role;
      return run({
        async query(sql, args) {
          if (sql.includes("app.lock_current_operator_principal")) {
            assert.deepEqual(args.slice(0, 3), [
              userId,
              "synthetic-subject",
              "synthetic@example.invalid",
            ]);
            role = args[3];
            assert.ok([admin, "tenant_owner"].includes(role));
            return { rows: [{ role: options.revoked ? "agent" : role }] };
          }
          if (sql.includes("FROM tenant_memberships")) {
            assert.deepEqual(args, [tenant, userId, role]);
            return { rows: options.inactive ? [] : [{ id: other }] };
          }
          if (sql.includes("privileged_reauth_minutes")) {
            assert.deepEqual(args, [tenant]);
            return { rows: [{ privileged_reauth_minutes: 10 }] };
          }
          if (sql.includes("set_config('app.actor_id'")) {
            assert.equal(args[0], userId);
            assert.ok(args[1]);
            return { rows: [] };
          }
          return options.query(sql, args);
        },
      });
    },
  };
}

test("all writes recheck the current actor, membership and recent MFA in the tenant transaction", async (t) => {
  const scopes = [];
  const options = { scopes };
  const send = await api(t, writes(options));
  for (const [route, payload] of Object.entries(commands)) {
    for (const role of ["no-mfa", "expired"]) {
      const result = await send(route, payload, { role });
      assert.equal(result.statusCode, 403, route);
      assert.equal(result.json().code, "REAUTHENTICATION_REQUIRED");
    }
    for (const key of ["revoked", "inactive"]) {
      options[key] = true;
      assert.equal((await send(route, payload)).statusCode, 403, route);
      options[key] = false;
    }
  }
  assert.deepEqual(
    scopes,
    Array(4 * Object.keys(commands).length).fill(tenant),
  );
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
    undefined,
    0,
    -1,
    1.1,
    "1",
    null,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.equal(
      (await send("draft", { ...draft, expectedVersion })).statusCode,
      400,
    );
  for (const [route, payload] of Object.entries(commands)) {
    for (const expectedDefinitionNo of [
      undefined,
      null,
      0,
      1,
      true,
      ["1"],
      "",
      "-1",
      "+1",
      "00",
      "01",
      "1.0",
      "1e1",
      " 1",
      "1\n",
      "9223372036854775808",
      route === "create" ? "1" : "0",
    ])
      assert.equal(
        (await send(route, { ...payload, expectedDefinitionNo })).statusCode,
        400,
        route,
      );
  }
  for (const id of [revisionId.toUpperCase(), "sentinel", null, [revisionId]])
    assert.equal(
      (await send("publish", { ...publish, revisionId: id })).statusCode,
      400,
    );
  for (const configuration of [
    undefined,
    null,
    [],
    { ...provider(), schemaVersion: 1 },
    { ...provider(), webhookSecretRef: "sentinel" },
    { ...provider(), definition: { ...provider().definition, sentinel: true } },
  ])
    assert.equal(
      (await send("create", { ...create, configuration })).statusCode,
      400,
    );
  assert.equal((await send("draft", '{"sentinel":')).statusCode, 400);
  assert.equal(
    (await send("draft", { ...draft, sentinel: "أ".repeat(33_000) }))
      .statusCode,
    413,
  );
});

function definitions() {
  const audits = [];
  const inserts = [];
  const publications = [];
  const parent = {
    state: "PROVISIONING",
    version: "1",
    channel_key: "CHAT",
    active_revision_id: null,
  };
  const rows = [];
  const database = writes({
    async query(sql, args) {
      assert.equal(args[0], tenant);
      if (sql.includes("INSERT INTO audit_events")) {
        audits.push(args);
        return { rowCount: 1 };
      }
      assert.equal(args[1], connection);
      if (sql.includes("FROM messaging_connections c"))
        return { rows: [{ ...parent }] };
      if (sql.includes("FROM custom_http_definition_revisions"))
        return { rows: structuredClone(rows) };
      if (sql.includes("INSERT INTO custom_http_definition_revisions")) {
        inserts.push(args);
        return {
          rows: [
            {
              id: revisionId,
              revision_no: (
                BigInt(rows[0]?.revision_no ?? "0") + 1n
              ).toString(),
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE custom_http_definition_revisions")) {
        publications.push(args);
        return { rows: structuredClone(rows), rowCount: 1 };
      }
      assert.fail("unexpected query outside definition storage");
    },
  });
  return { database, parent, rows, audits, inserts, publications };
}

test("only distinct, connection-owned lowercase UUIDv4 selectors can be saved", async (t) => {
  const { database, inserts, audits } = definitions();
  const send = await api(t, database);
  const { webhookSecretRef, definition } = provider();
  const { token } = definition.auth;
  for (const reference of [
    "sentinel",
    token,
    webhookSecretRef.replace(tenant, other),
    webhookSecretRef.replace(connection, other),
    webhookSecretRef.replace(tenant, tenant.toUpperCase()),
    webhookSecretRef.replace(other, other.toUpperCase()),
    webhookSecretRef.replace(other, other.replace("-4000-", "-1000-")),
    webhookSecretRef + "/sentinel",
    `secret://tenants/${tenant}/custom-http/${connection}/webhook/${other}`,
  ]) {
    const configuration = { definition, webhookSecretRef: reference };
    assert.equal(
      (
        await send(
          "create",
          { ...create, configuration },
          { tenantId: tenant.toUpperCase() },
        )
      ).statusCode,
      400,
    );
  }
  for (const change of [
    (d) => (d.auth.token = "sentinel"),
    (d) => (d.auth.token = token.replace(connection, other)),
    (d) => (d.auth.key = token.replace(revisionId, userId)),
    (d) => (d.outbound.headers = { Authorization: "Bearer sentinel" }),
    (d) => (d.outbound.body = { nested: { apiKey: "sentinel" } }),
  ]) {
    const configuration = provider();
    change(configuration.definition);
    assert.equal(
      (await send("create", { ...create, configuration })).statusCode,
      400,
    );
  }
  assert.deepEqual(inserts, []);
  assert.deepEqual(audits, []);
});

test("creating, drafting and publishing return only definition metadata and leave delivery unchanged", async (t) => {
  const { database, rows, parent, audits, inserts, publications } =
    definitions();
  const send = await api(t, database);
  const first = await send("create", create, {
    role: "tenant_owner",
    tenantId: tenant.toUpperCase(),
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["cache-control"], "no-store");
  const receipt = {
    connectionId: connection,
    version: 1,
    state: "PROVISIONING",
    activeRevisionId: null,
    revisionId,
    revisionNo: "1",
    published: false,
  };
  assert.deepEqual(first.json(), receipt);
  assert.equal(inserts.length, 1);
  assert.ok(
    inserts[0].some(
      (value) =>
        value?.webhookSecretRef === create.configuration.webhookSecretRef,
    ),
  );
  assert.deepEqual(audits[0].slice(0, 5), [
    tenant,
    userId,
    "custom_http.create",
    "messaging_connection",
    connection,
  ]);
  assert.deepEqual(audits[0][6], receipt);
  assert.ok(audits[0][7]);

  const previous = "9007199254740992";
  const next = "9007199254740993";
  parent.state = "WORKING";
  parent.active_revision_id = userId;
  rows.push({
    id: other,
    revision_no: previous,
    published: true,
    configuration: { schemaVersion: 1, ...provider() },
  });
  const second = await send("draft", {
    ...draft,
    expectedDefinitionNo: previous,
  });
  const latest = {
    ...receipt,
    state: parent.state,
    activeRevisionId: parent.active_revision_id,
    revisionNo: next,
  };
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json(), latest);
  assert.equal(inserts.length, 2);

  Object.assign(rows[0], {
    id: revisionId,
    revision_no: next,
    published: false,
  });
  const published = await send("publish", {
    ...publish,
    expectedDefinitionNo: next,
  });
  assert.equal(published.statusCode, 200);
  assert.deepEqual(published.json(), { ...latest, published: true });
  assert.equal(publications.length, 1);
  assert.deepEqual(
    audits.map((entry) => entry[2]),
    ["custom_http.create", "custom_http.draft", "custom_http.publish"],
  );
  assert.deepEqual(
    audits.map((entry) => entry[6]),
    [first.json(), second.json(), published.json()],
  );
  assert.doesNotMatch(JSON.stringify(audits), privateData);
});

test("stale parent, stale definition, superseded and already published drafts conflict before any write", async (t) => {
  const { database, rows, audits, inserts, publications } = definitions();
  const send = await api(t, database);
  assert.equal(
    (await send("create", { ...create, expectedVersion: 2 })).statusCode,
    409,
  );
  assert.equal((await send("draft", draft)).statusCode, 409);
  rows.push({
    id: revisionId,
    revision_no: "1",
    published: false,
    configuration: { schemaVersion: 1, ...provider() },
  });
  for (const [action, payload] of [
    ["create", create],
    ["draft", { ...draft, expectedVersion: 2 }],
    ["draft", { ...draft, expectedDefinitionNo: "2" }],
    ["publish", { ...publish, expectedDefinitionNo: "2" }],
    ["publish", { ...publish, revisionId: other }],
  ])
    assert.equal((await send(action, payload)).statusCode, 409, action);
  rows[0].published = true;
  assert.equal((await send("publish", publish)).statusCode, 409);
  assert.deepEqual([inserts, publications, audits], [[], [], []]);
});

test("an empty staged connection exposes its version and needs no route or reservation", async (t) => {
  const row = {
    state: "PROVISIONING",
    version: "1",
    active_revision_id: null,
    revision_id: null,
    revision_no: null,
    published: null,
  };
  const send = await api(t, {
    async rows(id, sql, args) {
      assert.equal(id, tenant);
      assert.deepEqual(args, [tenant, connection, null, 26]);
      assert.match(sql, /LEFT JOIN LATERAL/);
      assert.doesNotMatch(
        sql,
        /messaging_webhook_routes|messaging_connection_revisions|secret_reference/,
      );
      return [row];
    },
  });
  const response = await send("revisions", undefined, {
    tenantId: tenant.toUpperCase(),
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    connectionId: connection,
    version: 1,
    state: "PROVISIONING",
    activeRevisionId: null,
    revisions: [],
    nextBefore: null,
  });
  row.version = "9007199254740993";
  assert.equal((await send("revisions")).statusCode, 409);
});

test("revision history reads one tenant-bound page, preserves bigint cursors and omits private fields", async (t) => {
  const calls = [];
  const base = {
    version: "7",
    state: "WORKING",
    active_revision_id: other,
    configuration: provider(),
    secret_reference: provider().definition.auth.token,
  };
  const send = await api(t, {
    async rows(id, sql, args) {
      calls.push([id, ...args]);
      assert.match(sql, /c\.tenant_id=\$1 AND c\.id=\$2/);
      assert.match(sql, /tenant_id=c\.tenant_id AND connection_id=c\.id/);
      assert.match(sql, /a\.provider_key='custom_http'/);
      assert.match(sql, /FROM custom_http_definition_revisions/);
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
        published: true,
      };
      if (args[2] === "2") return [{ ...base, revision_id: null }];
      if (args[2]) return [older];
      return [
        {
          ...base,
          revision_id: revisionId,
          revision_no: "9007199254740993",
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
        published: false,
      },
    ],
    nextBefore: "9007199254740993",
  });
  const last = await send("revisions?before=" + first.json().nextBefore);
  assert.deepEqual(last.json(), {
    ...summary,
    revisions: [{ revisionId: other, revisionNo: "2", published: true }],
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
