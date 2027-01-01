import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import {
  Module,
  ValidationPipe,
} from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  NestFactory,
  Reflector,
} from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { stageTelegramBot } from "../services/connector-worker/dist/packages/connectors/src/telegram/setup.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { registerJsonBodyGuard } from "../services/control-api/dist/json-body-guard.js";
import { registerHttpObservability } from "../services/control-api/dist/http-observability.js";
import { StructuredLogger } from "../services/control-api/dist/structured-logger.js";
import { SecretProvisioningService } from "../services/control-api/dist/secret-provisioning.service.js";
import {
  TelegramStageController,
  TELEGRAM_STAGE,
  registerTelegramStageBoundary,
} from "../services/control-api/dist/telegram-stage.controller.js";

const now = 1_800_000_000;
const actor = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  subject: "synthetic",
  role: "tenant_admin",
  email: "operator@example.invalid",
  authenticatedAt: now,
  authenticationMethods: ["mfa"],
};
const botId = "7198324301";
const botToken = botId + ":never_log_this_token";
const connectionId = randomUUID(),
  stageId = randomUUID(),
  claimId = randomUUID(),
  credentialId = randomUUID();
const body = { connectionId, expectedVersion: 1, botToken };
const url = "/v1/messaging/connections/telegram/stage";
const deadline = new Date((now + 300) * 1000);

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const events = [],
    queries = [],
    bindings = [],
    writes = [];
  const options = { status: "STARTED", authorized: true, retain: true };
  const client = {
    async query(sql, args) {
      queries.push({ sql, args });
      if (sql.includes("lock_current_operator_principal"))
        return { rows: [{ role: options.authorized ? actor.role : null }] };
      if (sql.includes("FROM tenant_memberships"))
        return { rows: [{ id: "membership" }] };
      if (sql.includes("privileged_reauth_minutes"))
        return { rows: [{ privileged_reauth_minutes: 5 }] };
      if (sql.includes("FOR SHARE OF t,a"))
        return {
          rows: [
            {
              channel_id: "channel",
              channel_version: "1",
              adapter_id: "adapter",
              adapter_version: "1",
            },
          ],
        };
      if (sql.includes("UPDATE messaging_connections")) {
        events.push("reserve");
        return { rows: [{ version: "2" }] };
      }
      if (sql.includes("INSERT INTO messaging_credential_stages")) {
        events.push("insert");
        return { rows: [{ id: stageId }] };
      }
      if (sql.includes("transition_messaging_identity")) {
        events.push("bind");
        return { rows: [{ claimId, status: options.status }] };
      }
      if (sql.includes("FROM messaging_credential_stages"))
        return {
          rows: [
            {
              tenant_id: actor.tenantId,
              connection_id: connectionId,
              provider: "telegram",
              fields: ["primary"],
              credential_ids: [credentialId],
              write_before: deadline,
            },
          ],
        };
      if (sql.includes("UPDATE messaging_credential_stages"))
        events.push(args[1]);
      return { rowCount: 1, rows: [] };
    },
  };
  const db = {
    async withTenant(tenant, work) {
      assert.equal(tenant, actor.tenantId);
      const result = await work(client);
      if (options.failCommit && bindings.length) throw new Error(botToken);
      events.push("commit");
      return result;
    },
  };
  const before = process.env;
  process.env = {
    ...before,
    SECRET_SIDECAR_URL: "https://sidecar.invalid",
    SECRET_SIDECAR_WRITE_TOKEN: "synthetic-write",
  };
  const writer = new SecretProvisioningService();
  process.env = before;
  t.after(() => writer.onModuleDestroy());
  t.mock.method(globalThis, "fetch", async (endpoint, init) => {
    events.push("write");
    writes.push({
      url: String(endpoint),
      method: init.method,
      ...JSON.parse(init.body),
    });
    if (options.lost) throw new Error(init.body);
    return new Response(null, { status: 204 });
  });
  const lifecycle = {
    writer,
    async retain(transaction, binding) {
      assert.equal(transaction, client);
      assert.ok(Object.isFrozen(binding));
      events.push("retain");
      bindings.push(binding);
      return options.retain;
    },
    stageTelegramBot(deps, scope, token) {
      return stageTelegramBot(
        {
          ...deps,
          resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
          async fetchImpl(endpoint) {
            events.push(endpoint.pathname.split("/").at(-1));
            assert.equal(
              String(endpoint),
              "https://api.telegram.org/bot" + botToken + "/getMe",
            );
            if (options.revoke) options.authorized = false;
            return Response.json({
              ok: true,
              result: {
                id: Number(botId),
                is_bot: !options.invalid,
                first_name: "never_log_profile",
              },
            });
          },
        },
        scope,
        token,
      );
    },
  };
  const request = {
    id: randomUUID(),
    principal: actor,
    url,
    query: {},
    params: {},
  };
  const controller = new TelegramStageController(db, lifecycle);
  return {
    options,
    events,
    queries,
    bindings,
    writes,
    db,
    lifecycle,
    request,
    controller,
  };
}

async function http(t, f, enabled = true) {
  class TestModule {}
  Module({
    controllers: [TelegramStageController],
    providers: [
      { provide: DatabaseService, useValue: f.db },
      ...(enabled ? [{ provide: TELEGRAM_STAGE, useValue: f.lifecycle }] : []),
    ],
  })(TestModule);
  const adapter = new FastifyAdapter();
  registerJsonBodyGuard(adapter);
  registerTelegramStageBoundary(adapter);
  const app = await NestFactory.create(TestModule, adapter, {
    logger: new StructuredLogger(),
    rawBody: true,
  });
  t.after(() => app.close());
  registerHttpObservability(app);
  const reflector = new Reflector();
  const auth = { authenticate: async (role) => ({ ...actor, role }) };
  app.useGlobalGuards(
    new AuthGuard(auth, reflector),
    new PermissionGuard(reflector),
  );
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.init();
  return async (status, payload = body, overrides = {}, path = url) => {
    const response = await app.inject({
      method: "POST",
      url: path,
      payload,
      headers: {
        "content-type": "application/json",
        "x-wasalx-tenant-id": actor.tenantId,
        authorization: "Bearer tenant_admin",
        "x-request-id": botToken,
        tracestate: "test=" + botToken,
        ...overrides,
      },
    });
    assert.equal(response.statusCode, status);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.doesNotMatch(
      inspect([response.headers, response.payload]),
      /never_log|secret:\/\/|7198324301/u,
    );
    return response.json();
  };
}

test("unconfigured lifecycle rejects even an authenticated writer before reservation", async (t) => {
  const f = fixture(t);
  const send = await http(t, f, false);
  await send(503);
  assert.deepEqual(f.queries, []);
});

test("HTTP boundary denies unauthorized roles, malformed bodies and caller-supplied authority", async (t) => {
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => {
    logs.push(String(line));
    return true;
  });
  const f = fixture(t);
  const send = await http(t, f);
  await send(401, body, { authorization: "" });
  await send(403, body, { authorization: "Bearer agent" });
  await send(415, botToken, { "content-type": "text/plain" });
  await send(400, body, {}, url + "?token=" + botToken);
  await send(413, { ...body, botToken: botToken.repeat(2000) });
  await send(400, '{"botToken":"' + botToken);
  assert.match(logs.join(""), /http.request.failed/u);
  assert.doesNotMatch(logs.join(""), /never_log|secret:\/\/|7198324301/u);
  for (const override of [
    { expectedVersion: "1" },
    { expectedVersion: 0 },
    { connectionId: "invalid" },
    { botToken: "bad" },
    { botToken: botToken + "\n" },
    { botToken: botToken.repeat(200) },
    ...[
      "provider",
      "botId",
      "tenantId",
      "actorId",
      "stageId",
      "claimId",
      "secretReference",
      "hmacKey",
      "webhookOrigin",
      "credentials",
      "name",
    ].map((key) => ({ [key]: botToken })),
  ])
    await send(400, { ...body, ...override });
  assert.deepEqual(f.queries, []);
});

test("verified getMe commits the recovery binding before one real sidecar client dispatch", async (t) => {
  const f = fixture(t);
  const send = await http(t, f);
  assert.deepEqual(await send(201), { status: "pending" });
  assert.deepEqual(f.events, [
    "reserve",
    "commit",
    "getMe",
    "insert",
    "bind",
    "retain",
    "commit",
    "write",
    "READY",
    "commit",
  ]);
  assert.deepEqual(f.bindings, [
    {
      tenantId: actor.tenantId,
      actorId: actor.userId,
      connectionId,
      stageId,
      claimId,
      version: 2,
      botId,
    },
  ]);
  assert.deepEqual(
    f.queries.find((q) => q.sql.includes("transition_messaging_identity")).args,
    [
      actor.tenantId,
      connectionId,
      "2",
      null,
      "telegram",
      createHash("sha256")
        .update(JSON.stringify(["telegram", botId]))
        .digest("hex"),
      "BIND",
      null,
      null,
    ],
  );
  const key = f.writes[0].value.hmacKey;
  assert.match(key, /^[a-zA-Z0-9_-]{43}$/u);
  assert.deepEqual(f.writes, [
    {
      url: "https://sidecar.invalid/v1/store-staged",
      method: "POST",
      reference:
        "secret://" +
        actor.tenantId +
        "/connections/" +
        connectionId +
        "/telegram/" +
        credentialId,
      value: { accessToken: botToken, hmacKey: key },
      writeBefore: deadline.toISOString(),
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(f.queries),
    /never_log|secret:\/\/|7198324301/u,
  );
  assert.ok(!JSON.stringify(f.queries).includes(key));
});

const denied = (error) =>
  error.getStatus?.() === 409 &&
  !/never_log|secret:\/\/|7198324301/u.test(inspect(error));
for (const [label, option, last] of [
  ["invalid identity", { invalid: true }, "getMe"],
  ["revoked during getMe", { revoke: true }, "getMe"],
  ["pending claim", { status: "PENDING" }, "bind"],
  ["confirmed claim", { status: "CONFIRMED" }, "bind"],
  ["recovery refused", { retain: false }, "retain"],
  ["commit uncertain", { failCommit: true }, "retain"],
  ["lost sidecar response", { lost: true }, "write"],
])
  test(label + " stops without replay or disclosure", async (t) => {
    const f = fixture(t);
    Object.assign(f.options, option);
    await assert.rejects(f.controller.stage(f.request, body), denied);
    assert.equal(f.events.at(-1), last);
    assert.equal(f.writes.length, option.lost ? 1 : 0);
  });

test("authority lost after the claim commits prevents dispatch and leaves cleanup in charge", async (t) => {
  const f = fixture(t);
  const retain = f.lifecycle.retain;
  f.lifecycle.retain = async (...args) => {
    const result = await retain(...args);
    f.options.authorized = false;
    return result;
  };
  await assert.rejects(f.controller.stage(f.request, body), denied);
  assert.deepEqual(f.events, [
    "reserve",
    "commit",
    "getMe",
    "insert",
    "bind",
    "retain",
    "commit",
  ]);
  assert.deepEqual(f.writes, []);
});

test("rejects scope substitution and late callbacks even from a faulty adapter", async (t) => {
  const f = fixture(t);
  let late;
  f.lifecycle.stageTelegramBot = async (deps, scope) => {
    const material = {
      primary: { accessToken: botToken, hmacKey: "a".repeat(43) },
    };
    late = () => deps.stageCredentials({ ...scope, botId }, material);
    return deps.stageCredentials(
      { ...scope, botId, tenantId: randomUUID() },
      material,
    );
  };
  await assert.rejects(f.controller.stage(f.request, body), denied);
  await assert.rejects(late(), denied);
  assert.deepEqual(f.events, ["reserve", "commit"]);
});
