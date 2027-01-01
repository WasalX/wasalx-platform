import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import {
  RateLimitService,
  RateLimitedException,
} from "../services/control-api/dist/rate-limit.js";
import { WebChatEventsController } from "../services/control-api/dist/web-chat-events.controller.js";

const now = 1_800_000_000;
const origin = "https://widget.example.invalid";
const url = "/v1/web-chat/widgets/widget/events";
const token = "a".repeat(64);
const authorization = "Bearer " + token;
const cursor = "20000000-0000-4000-8000-000000000001";
const hash = (v) => createHash("sha256").update(v).digest("hex");

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const state = {
    binding: {
      routeId: "route",
      routeVersion: "1",
      connectionVersion: "2",
      revisionId: "revision",
      configuration: { allowedOrigins: [origin], allowAnonymous: false },
    },
    session: {
      visitorAddress: "verified:" + hash("visitor"),
      issuedAt: now,
      expiresAt: now + 60,
    },
    reads: [],
    locks: 0,
    spends: [],
    tx: 0,
  };
  const database = {
    async resolveMessagingWebhookRoute(provider, digest) {
      assert.equal(provider, "web-chat");
      assert.equal(digest, hash("widget"));

      return {
        provider: "WEB-CHAT",
        tenant_id: "tenant",
        connection_id: "connection",
        legacy_connection_id: null,
      };
    },
    async withTenant(tenant, operation) {
      assert.equal(tenant, "tenant");
      assert.equal(state.tx++, 0);
      try {
        return await operation({
          async query(sql, args) {
            if (sql.includes("pg_try_advisory_xact_lock_shared"))
              return { rowCount: Number(!state.busy) };
            if (sql.includes("FROM messaging_connections")) {
              state.locks++;
              return {
                rows: [{ ...state.binding, ...state.onLock?.(state.locks) }],
              };
            }
            if (sql.includes("WITH live")) {
              state.reads.push(args);
              state.session = null; // the next poll must recheck revocation
              return { rows: state.rows ?? [] };
            }
            if (sql.includes("FROM web_chat_sessions")) {
              assert.deepEqual(args.slice(0, 4), [
                "tenant",
                "connection",
                "revision",
                hash(origin),
              ]);
              return {
                rows:
                  args[4] === hash(token) && state.session
                    ? [state.session]
                    : [],
              };
            }
            assert.fail(sql);
          },
        });
      } finally {
        state.tx--;
      }
    },
  };
  const limits = {
    webChatPerMinute: 10,
    async spend(...args) {
      state.spends.push(args);
      if (state.rateError) throw state.rateError;
    },
  };
  class TestModule {}
  Module({
    controllers: [WebChatEventsController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: RateLimitService, useValue: limits },
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter(), {
    logger: false,
  });
  t.after(() => app.close());
  app.enableCors({
    origin: [origin, "https://portal.example.invalid"],
    credentials: true,
  });
  await app.init();
  const inject = (headers, options = {}) =>
    app.inject({ method: "GET", url, headers, ...options });
  return { state, inject };
}

test("event preflight permits only the exact widget origin and bearer/cursor headers", async (t) => {
  const { state, inject } = await fixture(t);
  const headers = {
    origin,
    "access-control-request-method": "GET",
    "access-control-request-headers": "Last-Event-ID, authorization",
  };
  const preflight = (overrides) =>
    inject({ ...headers, ...overrides }, { method: "OPTIONS" });
  const result = await preflight();
  assert.equal(result.statusCode, 204);
  assert.equal(result.headers["access-control-allow-origin"], origin);
  assert.equal(result.headers["access-control-allow-credentials"], undefined);
  assert.equal(result.headers["access-control-allow-methods"], "GET");
  assert.equal(
    result.headers["access-control-allow-headers"],
    "Authorization, Last-Event-ID",
  );
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(state.spends[0][3], "strict");
  for (const override of [
    { origin: "https://portal.example.invalid" },
    { origin: origin + "/" },
    { authorization },
    { "access-control-request-method": "POST" },
    { "access-control-request-headers": "authorization,cookie" },
  ]) {
    const rejected = await preflight(override);
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.headers["access-control-allow-origin"], undefined);
  }
});

test("missing or foreign credentials, paused access and stale cursors never open a stream", async (t) => {
  const { state, inject } = await fixture(t);
  const headers = { origin, authorization };
  for (const [values, options] of [
    [{ origin }],
    [{ authorization }],
    [{ ...headers, authorization: "Bearer " + "b".repeat(64) }],
    [{ ...headers, origin: "https://portal.example.invalid" }],
    [{ ...headers, cookie: "session=fake" }],
    [{ ...headers, "x-wasalx-tenant-id": "tenant" }],
    [{ ...headers, "last-event-id": "bogus" }],
    [headers, { url: url + "?token=" + token }],
    [headers, { method: "HEAD" }],
  ]) {
    const rejected = await inject(values, options);
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.headers["cache-control"], "no-store");
    assert.ok(!rejected.body.includes(token));
  }
  state.busy = true;
  assert.equal((await inject(headers)).statusCode, 403);
  state.busy = false;
  assert.deepEqual(state.reads, []);
  assert.equal(
    (await inject({ ...headers, "last-event-id": cursor })).statusCode,
    403,
  );
  assert.equal(state.reads[0][7], cursor);
  state.rateError = new RateLimitedException(10);
  assert.equal((await inject(headers)).statusCode, 429);
});

test("route and connection rotation during admission deny the first page", async (t) => {
  const { state, inject } = await fixture(t);
  for (const field of [
    "routeId",
    "routeVersion",
    "connectionVersion",
    "revisionId",
  ]) {
    state.onLock = (count) => (count % 2 === 0 ? { [field]: "changed" } : {});
    assert.equal((await inject({ origin, authorization })).statusCode, 403);
  }
  assert.equal(state.locks, 8);
  assert.deepEqual(state.reads, []);
});

test("authenticated GET streams a bounded page then closes on revocation", async (t) => {
  const { state, inject } = await fixture(t);
  state.rows = Array.from({ length: 8 }, (_, i) => ({
    id: cursor.slice(0, -1) + (i + 2),
    text: "مرحبا " + i,
    deadline: new Date((now + 60) * 1000),
  }));
  const result = await inject({
    origin,
    authorization,
    "last-event-id": cursor,
  });
  assert.equal(result.statusCode, 200);
  assert.match(result.headers["content-type"], /^text\/event-stream/u);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(result.headers["x-accel-buffering"], "no");
  assert.equal(result.headers["access-control-allow-origin"], origin);
  assert.equal(result.headers["access-control-allow-credentials"], undefined);
  assert.equal(
    result.body,
    state.rows
      .map(
        ({ id, text }) =>
          `id: ${id}\ndata: ${JSON.stringify({ type: "reply", id, text })}\n\n`,
      )
      .join(""),
  );
  assert.equal(state.reads.length, 1);
  assert.equal(state.locks, 3);
  assert.deepEqual(state.reads[0].slice(0, 5), [
    "tenant",
    "connection",
    "revision",
    hash(token),
    "verified:" + hash("visitor"),
  ]);
  assert.equal(state.reads[0][7], cursor);
  assert.equal(state.tx, 0);
});
