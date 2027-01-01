import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  isOwnedSecretReference,
  messagingSecretOwner,
} from "../packages/core/dist/secret-reference.js";
import {
  resolveWebChatBinding,
  webChatSigningKeyFor,
} from "../services/control-api/dist/web-chat-binding.js";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { WebhookSecretService } from "../services/control-api/dist/webhook-secret.service.js";
import {
  RateLimitService,
  RateLimitedException,
  RateLimitUnavailableException,
} from "../services/control-api/dist/rate-limit.js";
import {
  registerWebChatSessionHttp,
  WebChatSessionsController,
} from "../services/control-api/dist/web-chat-sessions.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const connectionId = "10000000-0000-4000-8000-000000000002";
const origin = "https://site.example.invalid";
const widgetId = "public-widget";
const url = `/v1/web-chat/widgets/${widgetId}/sessions`;
const key = "synthetic-visitor-hmac-key-32-bytes";
const revisionId = "10000000-0000-4000-8000-000000000004";
const version = "10000000-0000-4000-8000-000000000005";
const prefix = `secret://${tenantId}/connections/${connectionId}/web-chat/`;
const reference = prefix + version;
const scope = { tenantId, connectionId };
const owner = messagingSecretOwner({
  ...scope,
  revisionId,
  provider: "web-chat",
  secretReference: reference,
});
const hash = (v) => createHash("sha256").update(v).digest("hex");
const body = {
  requestId: "10000000-0000-4000-8000-000000000003",
  visitor: { name: "اسم", email: "visitor@example.invalid" },
};
const now = 1800000000;
const preflight = {
  origin,
  "access-control-request-method": "POST",
  "access-control-request-headers": "content-type",
};

function signed(scope = tenantId) {
  const proof = {
    visitorId: "visitor",
    issuedAt: now,
    expiresAt: now + 120,
    nonce: "n".repeat(32),
  };
  const audience = ["web-chat:visitor:v1", scope, connectionId, origin];
  const message = JSON.stringify([...audience, ...Object.values(proof)]);
  const signature = createHmac("sha256", key).update(message).digest("hex");
  return { ...body, proof: { ...proof, signature } };
}

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const versions = {
    routeId: "route",
    routeVersion: "2",
    connectionVersion: "3",
    revisionId,
  };
  const state = {
    route: {
      ...scope,
      ...versions,
      channelType: "WEB_CHAT",
      provider: "web-chat",
    },
    row: {
      ...versions,
      secretReference: reference,
      configuration: {
        allowedOrigins: [origin],
        allowAnonymous: true,
        sessionTtlSeconds: 600,
      },
    },
    lookups: [],
    reads: [],
    keys: [],
    claims: new Set(),
    sessions: [],
    audits: [],
    rates: [],
  };
  const database = {
    async resolveActiveMessagingWebhookRoute(...args) {
      state.lookups.push(args);
      return state.route;
    },
    async withTenant(tenant, run) {
      return run({
        query: async (sql, params) => {
          if (sql.includes("FROM messaging_connections")) {
            state.reads.push([tenant, ...params]);
            return { rows: state.row ? [{ ...state.row }] : [] };
          }
          if (sql.includes("INSERT INTO web_chat_nonce_claims")) {
            if (state.claims.has(params[1])) return { rowCount: 0 };
            state.claims.add(params[1]);
          } else if (sql.includes("INSERT INTO web_chat_sessions")) {
            state.sessions.push(params);
            return { rows: [{ id: "session" }] };
          } else if (sql.includes("INSERT INTO audit_events"))
            state.audits.push(params);
          else if (
            !sql.includes("pg_advisory_xact_lock_shared") &&
            !sql.includes("clock_timestamp()")
          )
            assert.fail(sql);
          return { rowCount: 1 };
        },
      });
    },
  };
  const secrets = {
    async resolveHmac(...args) {
      state.keys.push(args);
      state.onResolve?.();
      return key;
    },
  };
  const limits = {
    webChatPerMinute: 20,
    async spend(...args) {
      state.rates.push(args);
      if (state.rateError) throw state.rateError;
    },
  };
  class TestModule {}
  Module({
    controllers: [WebChatSessionsController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: WebhookSecretService, useValue: secrets },
      { provide: RateLimitService, useValue: limits },
    ],
  })(TestModule);
  const adapter = new FastifyAdapter();
  registerWebChatSessionHttp(adapter);
  const app = await NestFactory.create(TestModule, adapter, {
    logger: false,
    rawBody: true,
  });
  t.after(() => app.close());
  app.enableCors({
    origin: [origin, "https://portal.example.invalid"],
    credentials: true,
    methods: ["GET", "POST"],
  });
  await app.init();
  const post = { method: "POST", url, headers: { origin }, payload: body };
  const inject = (options) => app.inject({ ...post, ...options });
  const options = (headers = preflight, path = url) =>
    app.inject({ method: "OPTIONS", url: path, headers });
  return { state, inject, options, database, secrets };
}

function safe(response, status = 403) {
  assert.equal(response.statusCode, status);
  assert.equal(response.headers["access-control-allow-credentials"], undefined);
  assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(response.headers["cache-control"], "no-store");
  if (status >= 400)
    assert.deepEqual(response.json(), {
      statusCode: status,
      error: "Web chat unavailable",
    });
}

test("preflight uses only the bound origin and JSON POST, with portal CORS unchanged", async (t) => {
  const { state, options } = await fixture(t);
  const allowed = await options();
  safe(allowed, 204);
  assert.equal(allowed.headers["access-control-allow-origin"], origin);
  assert.equal(allowed.headers["access-control-allow-methods"], "POST");
  assert.equal(allowed.headers["access-control-allow-headers"], "Content-Type");
  for (const headers of [
    { ...preflight, origin: "https://portal.example.invalid" },
    { ...preflight, origin: origin + "/" },
    { ...preflight, origin: "null" },
    { ...preflight, origin: [origin, origin] },
    { ...preflight, "access-control-request-method": "GET" },
    {
      ...preflight,
      "access-control-request-headers": "content-type, authorization",
    },
  ]) {
    const denied = await options(headers);
    safe(denied);
    assert.equal(denied.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(state.keys.length + state.sessions.length, 0);
  const portal = await options(preflight, "/v1/inbox");
  assert.equal(portal.headers["access-control-allow-credentials"], "true");
});

test("anonymous exchange scopes the locator and stores contact separately from identity and audit", async (t) => {
  const { state, inject } = await fixture(t);
  const response = await inject();
  safe(response, 200);
  assert.equal(response.headers["access-control-allow-origin"], origin);
  const { token } = response.json();
  assert.match(token, /^[0-9a-f]{64}$/u);
  assert.deepEqual(response.json(), { token, expiresAt: now + 600 });
  assert.deepEqual(state.lookups, [["web-chat", hash(widgetId)]]);
  const lookup = [
    tenantId,
    connectionId,
    hash(widgetId),
    "web-chat",
    "WEB_CHAT",
  ];
  assert.deepEqual(state.reads, Array(2).fill([tenantId, ...lookup]));
  assert.deepEqual(state.rates, [
    ["web-chat:network:127.0.0.1", 20, 60, "strict"],
  ]);
  assert.deepEqual(state.keys, []);
  const [session] = state.sessions;
  assert.match(session[6], /^anonymous:[0-9a-f]{64}$/u);
  assert.deepEqual(session, [
    tenantId,
    connectionId,
    revisionId,
    hash(origin),
    hash(token),
    "3",
    session[6],
    now,
    now + 600,
    body.visitor.name,
    body.visitor.email,
  ]);
  assert.equal(state.audits[0][8], body.requestId);
  for (const value of [token, body.visitor.name, body.visitor.email])
    assert.ok(!JSON.stringify(state.audits).includes(value));
});

test("signed sessions use the exact connection secret and reject replay and foreign tenant proofs", async (t) => {
  const { state, inject } = await fixture(t);
  state.row.configuration.allowAnonymous = false;
  safe(await inject());
  safe(await inject({ payload: signed(connectionId) }));
  const payload = signed();
  safe(await inject({ payload }), 200);
  safe(await inject({ payload }));
  assert.equal(state.sessions.length, 1);
  assert.match(state.sessions[0][6], /^verified:[a-f0-9]{64}$/u);
  assert.equal(state.claims.size, 1);
  assert.deepEqual(state.keys, Array(3).fill([reference, owner]));
});

test("only the adapter alias can request the locked revision's primary credential", async (t) => {
  const { database, secrets, state } = await fixture(t);
  const publicBrand = { name: "الدعم", welcome: "Welcome" };
  state.row.configuration.publicBrand = publicBrand;
  const binding = await resolveWebChatBinding(database, widgetId, origin);
  assert.deepEqual(binding.configuration.publicBrand, publicBrand);
  assert.ok(isOwnedSecretReference(reference, binding.secretOwner));
  const alias = prefix + "visitor-hmac";
  const resolve = webChatSigningKeyFor(binding, secrets);
  for (const ref of [reference, alias + "/other", prefix + revisionId])
    assert.equal(await resolve(scope, ref), null);
  for (const mismatch of [
    { tenantId: connectionId },
    { connectionId: tenantId },
  ])
    assert.equal(await resolve({ ...scope, ...mismatch }, alias), null);
  for (const mismatch of [
    { revisionId: version },
    { secretOwner: { ...owner } },
    { secretOwner: messagingSecretOwner({ ...owner, provider: "other" }) },
  ]) {
    const wrong = webChatSigningKeyFor({ ...binding, ...mismatch }, secrets);
    assert.equal(await wrong(scope, alias), null);
  }
  assert.deepEqual(state.keys, []);
  assert.deepEqual(await resolve(scope, alias), Buffer.from(key));
  assert.deepEqual(state.keys, [[reference, owner]]);
});

test("deny mismatched routes and credentials before any key or session access", async (t) => {
  const { state, inject } = await fixture(t);
  const { route, row } = state;
  for (state.route of [
    null,
    { ...route, provider: "waha" },
    { ...route, channelType: "WHATSAPP" },
    { ...route, tenantId: connectionId },
    { ...route, connectionId: tenantId },
    { ...route, revisionId: version },
    { ...route, routeVersion: "3" },
    { ...route, routeId: "another" },
    { ...route, connectionVersion: "4" },
  ])
    safe(await inject({ payload: signed() }));
  state.route = route;
  for (const secretReference of [
    null,
    prefix + "visitor-hmac",
    prefix + "wrong",
    reference + "/other",
    reference.replace(tenantId, revisionId),
    reference.replace(connectionId, revisionId),
    reference.replace("web-chat", "other"),
  ]) {
    state.row = { ...row, secretReference };
    safe(await inject({ payload: signed() }));
    safe(await inject());
  }
  assert.equal(
    state.keys.length + state.claims.size + state.sessions.length,
    0,
  );
});

test("a disabled, invalid or changed binding cannot create a session", async (t) => {
  const { state, inject } = await fixture(t);
  const { row } = state;
  state.row = null;
  safe(await inject());
  for (const invalid of [
    { allowAll: true },
    { publicBrand: { name: "Support", private: "bad" } },
  ]) {
    state.row = { ...row, configuration: { ...row.configuration, ...invalid } };
    safe(await inject());
  }
  assert.equal(state.keys.length, 0);
  for (const change of [
    { routeVersion: "4" },
    { routeId: "other" },
    { connectionVersion: "5" },
    { revisionId: version },
    { secretReference: prefix + revisionId },
  ]) {
    state.row = row;
    state.onResolve = () => {
      state.row = { ...row, ...change };
    };
    safe(await inject({ payload: signed() }));
  }
  assert.equal(state.sessions.length + state.claims.size, 0);
});

test("reject ambient credentials, URL input, origin confusion, bad contact and parser leaks", async (t) => {
  const { state, inject } = await fixture(t);
  for (const headers of [
    {},
    { origin: "null" },
    { origin: [origin, origin] },
    { origin: "https://portal.example.invalid" },
    { origin, cookie: "session=abc" },
    { origin, authorization: "Bearer abc" },
    { origin, "x-wasalx-tenant-id": tenantId },
  ])
    safe(await inject({ headers }));
  safe(await inject({ url: url + "?proof=secret" }));
  for (const payload of [
    { ...body, tenantId },
    { ...body, proof: null },
    { ...body, requestId: "bad" },
    ...[
      { name: " " },
      { name: "a\n" },
      { name: "a".repeat(129) },
      { name: "a", email: "invalid" },
      { name: "a", visitorId: "abc" },
    ].map((visitor) => ({ ...body, visitor })),
  ])
    safe(await inject({ payload }));
  const headers = { origin, "content-type": "application/json" };
  safe(await inject({ headers, payload: "bad-private-proof" }), 400);
  safe(await inject({ headers, payload: "x".repeat(4097) }), 413);
  assert.equal(state.sessions.length + state.keys.length, 0);
});

test("network limits fail closed before lookup and preserve retry time", async (t) => {
  const { state, inject } = await fixture(t);
  for (state.rateError of [
    new RateLimitedException(12),
    new RateLimitUnavailableException(),
  ]) {
    const response = await inject();
    safe(response, state.rateError.getStatus());
    assert.equal(
      response.headers["retry-after"],
      String(state.rateError.retryAfterSeconds),
    );
  }
  assert.equal(state.lookups.length, 0);
});
