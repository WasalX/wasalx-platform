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
import { SlackOAuthV2 } from "../services/connector-worker/dist/packages/connectors/src/slack/oauth.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { registerJsonBodyGuard } from "../services/control-api/dist/json-body-guard.js";
import { registerHttpObservability } from "../services/control-api/dist/http-observability.js";
import { StructuredLogger } from "../services/control-api/dist/structured-logger.js";
import {
  SlackOAuthController,
  registerSlackOAuthBoundary,
} from "../services/control-api/dist/slack-oauth.controller.js";
import {
  SlackOAuthService,
  SLACK_OAUTH,
} from "../services/control-api/dist/slack-oauth.service.js";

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
const target = { connectionId: randomUUID(), expectedVersion: 1 };
const identity = { appId: "ASYNTHETIC", botUserId: "UBOT", teamId: "TTEAM" };
const registration = {
  appId: identity.appId,
  clientId: "123.456",
  redirectUri:
    "https://portal.example/api/messaging/connections/slack/callback",
  clientSecretReference: "secret://platform/slack/ASYNTHETIC/client-secret",
};
const stage = { stageId: randomUUID(), version: 2 };
const claimId = randomUUID();
const accessToken = "xoxb-never_log_bot_token";
const code = "never_log_authorization_code";
const secret = "never_log_client_secret";
const invalid = /never_log|secret:\/\/|xoxb-|TTEAM|UBOT/u;

function fixture(options = {}) {
  const events = [],
    queries = [],
    retained = [],
    writes = [];
  let version = 1,
    stored,
    active = false;
  const client = {
    async query(sql, args) {
      queries.push({ sql, args });
      if (sql.includes("lock_current_operator_principal"))
        return { rows: [{ role: options.revoked ? null : actor.role }] };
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
      if (sql.includes("SELECT id FROM messaging_connections"))
        return { rowCount: args[5] === version ? 1 : 0 };
      if (sql.includes("UPDATE messaging_connections")) {
        events.push("reserve");
        return { rows: [{ version: String(++version) }] };
      }
      if (sql.includes("SELECT active_revision_id")) {
        const matches =
          args[0] === actor.tenantId &&
          args[1] === target.connectionId &&
          args[4] === version;
        return {
          rows: matches
            ? [{ active_revision_id: options.revision ?? null }]
            : [],
        };
      }
      if (sql.includes("UNION ALL")) return { rowCount: 0 };
      if (sql.includes("AS installation"))
        return { rows: [{ installation: identity }] };
      if (sql.includes("INSERT INTO messaging_oauth_attempts")) {
        events.push("issue");
        stored = args;
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE messaging_oauth_attempts")) {
        if (!stored || !args.every((value, i) => stored[i] === value))
          return { rows: [] };
        events.push("consume");
        const expires_at = stored[5];
        stored = undefined;
        return { rows: [{ expires_at }] };
      }
      if (sql.includes("transition_messaging_identity")) {
        events.push("claim");
        return { rows: [{ claimId, status: options.claim ?? "STARTED" }] };
      }
      return { rows: [] };
    },
  };
  const db = {
    async withTenant(tenantId, work) {
      assert.equal(active, false);
      active = true;
      try {
        const value = await work(client);
        if (options.failCommit && events.at(-1) === options.failCommit)
          throw new Error(accessToken);
        events.push("commit");
        return value;
      } finally {
        active = false;
      }
    },
  };
  const apps = {
    oauth(appId, deps) {
      assert.equal(appId, registration.appId);
      if (options.disabled) throw new Error(secret);
      const oauth = new SlackOAuthV2(
        { ...registration, ...options.app },
        {
          ...deps,
          resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
          async fetchImpl(url, init) {
            assert.equal(active, false);
            events.push(url.pathname);
            if (url.pathname === "/api/oauth.v2.access") {
              assert.deepEqual(Object.fromEntries(init.body), {
                code,
                redirect_uri: registration.redirectUri,
              });
              if (options.reject) throw new Error(code);
              return Response.json({
                ok: true,
                token_type: "bot",
                access_token: accessToken,
                scope: "chat:write",
                team: { id: identity.teamId },
                app_id: appId,
                bot_user_id: identity.botUserId,
              });
            }
            assert.equal(url.pathname, "/api/auth.test");
            assert.equal(init.headers.authorization, "Bearer " + accessToken);
            if (options.revoke) options.revoked = true;
            if (options.rotate) options.reloaded = true;
            return Response.json({
              ok: true,
              team_id: options.wrongTeam ? "TOTHER" : identity.teamId,
              user_id: identity.botUserId,
              bot_id: "BBOT",
            });
          },
        },
      );
      if (options.forged)
        return {
          start: oauth.start.bind(oauth),
          completeAndStage: async () => ({
            ...identity,
            stageId: stage.stageId,
          }),
        };
      return oauth;
    },
  };
  const lifecycle = {
    registration() {
      return {
        apps: options.reloaded ? { ...apps } : apps,
        appId: identity.appId,
      };
    },
    secrets: {
      async resolveHmac(reference, owner) {
        assert.equal(reference, registration.clientSecretReference);
        assert.deepEqual(owner, {
          kind: "exact",
          expectedReference: reference,
        });
        events.push("secret");
        return secret;
      },
    },
    async stageCredentials(principal, requestId, reservation, material, bind) {
      assert.deepEqual(principal, actor);
      assert.deepEqual(reservation, {
        ...target,
        provider: "slack",
        expectedVersion: 2,
      });
      events.push("stage");
      if (options.skipBind) return stage;
      await db.withTenant(actor.tenantId, (transaction) =>
        bind(transaction, stage),
      );
      events.push("write");
      writes.push(material);
      if (options.lost) throw new Error(accessToken);
      return options.receipt ?? stage;
    },
    async retain(transaction, binding) {
      assert.equal(active, true);
      assert.equal(transaction, client);
      events.push("retain");
      retained.push(binding);
      return options.retain ?? true;
    },
  };
  const service = new SlackOAuthService(db, lifecycle);
  async function start() {
    const result = await service.start(actor, "start", target);
    return new URL(result.authorizationUrl).searchParams.get("state");
  }
  const complete = (state, principal = actor, input = target) =>
    service.callback(principal, "callback", {
      ...input,
      callback: { state, code },
    });
  return {
    events,
    queries,
    retained,
    writes,
    db,
    lifecycle,
    service,
    start,
    complete,
  };
}

async function http(t, f, enabled = true) {
  class TestModule {}
  Module({
    controllers: [SlackOAuthController],
    providers: [
      SlackOAuthService,
      { provide: DatabaseService, useValue: f.db },
      ...(enabled ? [{ provide: SLACK_OAUTH, useValue: f.lifecycle }] : []),
    ],
  })(TestModule);
  const adapter = new FastifyAdapter();
  registerJsonBodyGuard(adapter);
  registerSlackOAuthBoundary(adapter);
  const app = await NestFactory.create(TestModule, adapter, {
    logger: new StructuredLogger(),
    rawBody: true,
  });
  t.after(() => app.close());
  registerHttpObservability(app);
  const reflector = new Reflector();
  const auth = {
    authenticate: async (role, tenantId) => ({ ...actor, role, tenantId }),
  };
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
  return async (operation, status, payload, headers = {}) => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/messaging/connections/slack/" + operation,
      payload,
      headers: {
        "content-type": "application/json",
        "x-wasalx-tenant-id": actor.tenantId,
        authorization: "Bearer tenant_admin",
        "x-request-id": code,
        tracestate: "test=" + code,
        ...headers,
      },
    });
    assert.equal(response.statusCode, status);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.doesNotMatch(inspect([response.headers, response.payload]), invalid);
    return response.json();
  };
}

test.beforeEach((t) =>
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 }),
);

test("Portal keeps v1 across both POSTs, while only committed v2 attempts reach Slack and staging", async (t) => {
  const f = fixture();
  const send = await http(t, f);
  const result = await send("start", 201, target);
  assert.deepEqual(Object.keys(result), ["authorizationUrl"]);
  const url = new URL(result.authorizationUrl);
  assert.equal(
    url.origin + url.pathname,
    "https://slack.com/oauth/v2/authorize",
  );
  const state = url.searchParams.get("state");
  assert.match(state, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    state,
    client_id: registration.clientId,
    redirect_uri: registration.redirectUri,
    scope: "chat:write",
  });
  assert.deepEqual(f.events, [
    "reserve",
    "commit",
    "commit",
    "issue",
    "commit",
  ]);
  const body = { ...target, callback: { state, code } };
  assert.deepEqual(await send("callback", 201, body), { status: "pending" });
  assert.deepEqual(f.events.slice(5), [
    "commit",
    "consume",
    "commit",
    "secret",
    "/api/oauth.v2.access",
    "/api/auth.test",
    "commit",
    "stage",
    "claim",
    "retain",
    "commit",
    "write",
  ]);
  assert.deepEqual(f.writes, [{ primary: { accessToken } }]);
  assert.deepEqual(f.retained, [
    {
      ...stage,
      ...identity,
      claimId,
      tenantId: actor.tenantId,
      actorId: actor.userId,
      connectionId: target.connectionId,
    },
  ]);
  const transition = f.queries.find(({ sql }) =>
    sql.includes("transition_messaging_identity"),
  );
  assert.deepEqual(transition.args, [
    actor.tenantId,
    target.connectionId,
    "2",
    null,
    "slack",
    createHash("sha256")
      .update(JSON.stringify(["slack", identity.appId, identity.teamId]))
      .digest("hex"),
    "BIND",
    null,
    null,
  ]);
  await send("callback", 409, body);
  await send("start", 409, target);
  assert.equal(f.events.filter((event) => event === "reserve").length, 1);
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(f.queries), invalid);
  assert.equal(JSON.stringify(f.queries).includes(state), false);
});

test("unmounted dependencies, auth, query, parser and strict callback failures disclose nothing", async (t) => {
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => {
    logs.push(String(line));
    return true;
  });
  const f = fixture();
  const disabled = await http(t, f, false);
  await disabled("start", 503, target);
  const send = await http(t, f);
  const state = "x".repeat(43);
  for (const op of ["start", "callback"]) {
    const body =
      op === "start" ? target : { ...target, callback: { state, code } };
    await send(op, 401, body, { authorization: "" });
    await send(op, 403, body, { authorization: "Bearer agent" });
    await send(op + "?code=" + code, 400, body);
    await send(op, 415, code, { "content-type": "text/plain" });
    await send(op, 413, { code: code.repeat(1000) });
    await send(op, 400, '{"code":"' + code);
    for (const extra of [
      { appId: identity.appId },
      { redirectUri: registration.redirectUri },
      { clientSecretReference: secret },
      { provider: "slack" },
      { tenantId: actor.tenantId },
      { actorId: actor.userId },
      { expectedVersion: 2 },
      { expectedVersion: "1" },
      { connectionId: "invalid" },
    ])
      await send(op, 400, { ...body, ...extra });
  }
  await send("callback", 400, target);
  for (const callback of [
    { state },
    { state, error: "unexpected" },
    { state, code, error: "access_denied" },
    { state, code, appId: identity.appId },
    { state: state.slice(1), code },
    { state, code: "" },
    { state, code: "a b" },
    { state, code: code.repeat(100) },
  ])
    await send("callback", 400, { ...target, callback });
  assert.deepEqual(f.queries, []);
  assert.match(logs.join(""), /http.request.failed/u);
  assert.doesNotMatch(logs.join(""), invalid);
});

const denied = (error) => {
  assert.doesNotMatch(inspect(error), invalid);
  return error.getStatus() === 409;
};

test("denial consumes once, even with valid-looking replay, without resolving secrets", async (t) => {
  const f = fixture();
  const send = await http(t, f);
  const state = await f.start();
  await send("callback", 409, {
    ...target,
    callback: { state, error: "access_denied" },
  });
  await assert.rejects(f.complete(state), denied);
  assert.deepEqual(
    f.events.filter((event) => event !== "commit"),
    ["reserve", "issue", "consume"],
  );
});

test("another actor, tenant, connection, registration or active revision cannot use the attempt", async () => {
  const options = {};
  const f = fixture(options);
  const state = await f.start();
  await assert.rejects(
    f.complete(state, { ...actor, userId: randomUUID() }),
    denied,
  );
  await assert.rejects(
    f.complete(state, { ...actor, tenantId: randomUUID() }),
    denied,
  );
  await assert.rejects(
    f.complete(state, actor, { ...target, connectionId: randomUUID() }),
    denied,
  );
  options.revision = randomUUID();
  await assert.rejects(f.complete(state), denied);
  options.revision = null;
  options.app = { clientId: "123.999" };
  await assert.rejects(f.complete(state), denied);
  assert.equal(f.events.includes("secret"), false);
  delete options.app;
  assert.deepEqual(await f.complete(state), { status: "pending" });
});

test("disabled apps and lost reservation or attempt commits fail closed", async () => {
  for (const options of [
    { disabled: true },
    { failCommit: "reserve" },
    { failCommit: "issue" },
  ]) {
    const f = fixture(options);
    await assert.rejects(f.start(), denied);
    if (options.disabled) assert.deepEqual(f.queries, []);
    if (options.failCommit === "reserve")
      assert.deepEqual(f.events, ["reserve"]);
  }
});

test("failed consumption, exchange, verification or reauthorization never reaches staging", async () => {
  for (const options of [
    { failCommit: "consume" },
    { reject: true },
    { wrongTeam: true },
    { revoke: true },
    { rotate: true },
    { forged: true },
  ]) {
    const f = fixture(options);
    await assert.rejects(f.complete(await f.start()), denied);
    if (options.failCommit) assert.equal(f.events.includes("secret"), false);
    if (options.revoke || options.rotate)
      assert.ok(f.events.includes("/api/auth.test"));
    assert.equal(f.events.includes("stage"), false);
  }
});

test("only a fresh, committed claim and matching retained stage can yield pending", async () => {
  for (const options of [
    { claim: "PENDING" },
    { claim: "CONFIRMED" },
    { retain: false },
    { failCommit: "retain" },
    { skipBind: true },
    { lost: true },
    { receipt: { ...stage, version: 3 } },
    { receipt: { ...stage, stageId: randomUUID() } },
  ]) {
    const f = fixture(options);
    const state = await f.start();
    await assert.rejects(f.complete(state), denied);
    await assert.rejects(f.complete(state), denied);
    assert.equal(f.events.filter((event) => event === "stage").length, 1);
    assert.equal(f.writes.length, options.receipt || options.lost ? 1 : 0);
  }
});
