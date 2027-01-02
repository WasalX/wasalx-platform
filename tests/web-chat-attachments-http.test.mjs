import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import {
  RateLimitedException,
  RateLimitService,
} from "../services/control-api/dist/rate-limit.js";
import { TenantDrainService } from "../services/control-api/dist/tenant-drain.service.js";
import {
  registerWebChatAttachmentHttp,
  WebChatAttachmentsController,
} from "../services/control-api/dist/web-chat-attachments.controller.js";

const now = 1800000000;
const tenant = "11111111-1111-4111-8111-111111111111";
const connection = "22222222-2222-4222-8222-222222222222";
const id = "33333333-3333-4333-8333-333333333333";
const revisionId = "44444444-4444-4444-8444-444444444444";
const reference = `secret://${tenant}/connections/${connection}/web-chat/55555555-5555-4555-8555-555555555555`;
const origin = "https://site.example.invalid";
const url = "/v1/web-chat/widgets/widget/attachments";
const token = "a".repeat(64);
const visitorAddress = "verified:" + "b".repeat(64);
const payload = Buffer.from("%PDF-synthetic");
const headers = {
  origin,
  authorization: "Bearer " + token,
  "content-type": "application/pdf",
  "idempotency-key": "upload_1",
};
const hash = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const state = {
    commits: [],
    rates: [],
    sends: [],
    reads: 0,
    active: 0,
    tenantId: tenant,
    lookups: [],
    binding: {
      routeId: "public-route",
      routeVersion: "2",
      connectionVersion: "3",
      revisionId,
      secretReference: reference,
      configuration: { allowedOrigins: [origin], allowAnonymous: false },
    },
    session: { visitorAddress, issuedAt: now, expiresAt: now + 120 },
  };
  const database = {
    async resolveActiveMessagingWebhookRoute(provider, route) {
      if (provider !== "web-chat" || route !== hash("widget")) return null;
      return {
        ...state.binding,
        tenantId: state.tenantId,
        connectionId: connection,
        provider,
        channelType: "WEB_CHAT",
      };
    },
    async withTenant(tenantId, run) {
      assert.equal(tenantId, state.tenantId);
      state.active++;
      const events = [];
      try {
        const result = await run({
          getTransactionStatus: () => "T",
          async query(sql, values) {
            if (sql.includes("LEFT JOIN LATERAL")) {
              events.push("binding");
              assert.deepEqual(values.slice(0, 3), [
                tenantId,
                connection,
                hash("widget"),
              ]);
              return { rows: [state.binding] };
            }
            if (sql.includes("FROM web_chat_sessions")) {
              events.push("visitor");
              state.lookups.push([tenantId, ...values]);
              const expected = [
                tenant,
                connection,
                revisionId,
                hash(origin),
                hash(token),
                "3",
              ];
              return {
                rows:
                  isDeepStrictEqual(values, expected) && state.session
                    ? [state.session]
                    : [],
              };
            }
            if (sql.includes("pg_advisory_xact_lock_shared")) return {};
            if (sql.includes("media_days")) return { rows: [{ days: 1 }] };
            if (sql.includes("INSERT INTO web_chat_uploads")) {
              events.push("reserve");
              state.reservation = values;
              return { rows: state.replay ? [] : [{ id }] };
            }
            if (sql.includes("AS ready"))
              return { rows: [{ id, ready: state.ready }] };
            if (sql.includes("INSERT INTO audit_events")) return {};
            if (sql.startsWith("SELECT 1 WHERE")) return { rowCount: 1 };
            if (sql.includes("JOIN media_objects")) {
              events.push("resolve");
              assert.deepEqual(values.slice(0, 4), [
                tenant,
                connection,
                visitorAddress,
                [id],
              ]);
              return {
                rows: state.clean
                  ? [
                      {
                        id,
                        mimeType: "application/pdf",
                        byteSize: payload.length,
                        expiresAt: new Date((now + 120) * 1000),
                      },
                    ]
                  : [],
              };
            }
            assert.fail(sql);
          },
        });
        if (events.includes(state.failCommit))
          throw new Error("sensitive database detail");
        state.commits.push(events);
        state.afterCommit?.(events);
        return result;
      } finally {
        state.active--;
      }
    },
  };
  const limits = {
    webChatPerMinute: 12,
    async spend(...args) {
      state.rates.push(args);
      if (state.limited) throw new RateLimitedException(17);
    },
  };
  const drain = {
    async issueWebChatUploadToken(...args) {
      state.tokenRequest = { args, active: state.active };
      return "synthetic";
    },
  };
  const previous = process.env.CONNECTOR_WORKER_INTERNAL_URL;
  process.env.CONNECTOR_WORKER_INTERNAL_URL = "https://worker.example.invalid";
  t.after(() => {
    if (previous === undefined)
      delete process.env.CONNECTOR_WORKER_INTERNAL_URL;
    else process.env.CONNECTOR_WORKER_INTERNAL_URL = previous;
  });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    state.sends.push({
      active: state.active,
      bytes: Buffer.from(init.body),
      lastCommit: state.commits.at(-1),
    });
    await state.duringScan?.();
    state.clean = !state.missing;
    return new Response(null, { status: state.scanStatus ?? 204 });
  });
  class TestModule {}
  Module({
    controllers: [WebChatAttachmentsController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: RateLimitService, useValue: limits },
      { provide: TenantDrainService, useValue: drain },
    ],
  })(TestModule);
  const adapter = new FastifyAdapter();
  registerWebChatAttachmentHttp(adapter);
  adapter
    .getInstance()
    .addHook("preParsing", async (_request, _reply, stream) => {
      const iterate = stream[Symbol.asyncIterator].bind(stream);
      stream[Symbol.asyncIterator] = () => {
        state.reads++;
        return iterate();
      };
      return stream;
    });
  const app = await NestFactory.create(TestModule, adapter, {
    logger: false,
    rawBody: true,
  });
  app.enableCors({
    origin: [origin, "https://other.example.invalid"],
    credentials: true,
  });
  await app.init();
  t.after(() => app.close());
  const send = (extra = {}, options = {}) =>
    app.inject({
      method: "POST",
      url,
      headers: { ...headers, ...extra },
      payload,
      ...options,
    });
  const preflight = (extra = {}) =>
    app.inject({
      method: "OPTIONS",
      url,
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "Idempotency-Key, content-type,AUTHORIZATION",
        ...extra,
      },
    });
  return { state, send, preflight };
}

function check(response, status = 403) {
  assert.equal(response.statusCode, status, response.body);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["access-control-allow-credentials"], undefined);
  if (status >= 400)
    assert.deepEqual(response.json(), {
      statusCode: status,
      error: "Web chat unavailable",
    });
  if (status === 200) assert.deepEqual(response.json(), { id });
}

test("preflight allows only the scoped raw POST and network throttling precedes buffering", async (t) => {
  const { state, send, preflight } = await fixture(t);
  const ok = await preflight();
  check(ok, 204);
  assert.equal(ok.headers["access-control-allow-origin"], origin);
  assert.equal(ok.headers["access-control-allow-methods"], "POST");
  assert.equal(
    ok.headers["access-control-allow-headers"],
    "Authorization, Content-Type, Idempotency-Key",
  );
  for (const extra of [
    { "access-control-request-method": "GET" },
    { "access-control-request-headers": "Authorization, Content-Type" },
    {
      "access-control-request-headers":
        "Authorization, Content-Type, Idempotency-Key, X-Tenant",
    },
    { origin: "https://other.example.invalid" },
    { authorization: headers.authorization },
  ]) {
    const response = await preflight(extra);
    check(response);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }
  state.limited = true;
  const denied = await send();
  check(denied, 429);
  assert.equal(denied.headers["retry-after"], "17");
  assert.deepEqual(state.rates.at(-1), [
    "web-chat:network:127.0.0.1",
    12,
    60,
    "strict",
  ]);
  assert.equal(state.reads, 0);
});

test("ambiguous, oversized, encoded and unauthenticated requests never read the upload", async (t) => {
  const { state, send } = await fixture(t);
  for (const [name, value] of Object.entries({
    ...headers,
    "content-length": String(payload.length),
  }))
    check(await send({ [name]: [value, value] }), 400);
  for (const mime of [
    "application/json",
    "application/pdf; charset=utf-8",
    "image/png, image/jpeg",
    "text/plain",
    "toString",
  ])
    check(await send({ "content-type": mime }), 415);
  for (const length of ["0", "-1", "01", "1.5", "1e2"])
    check(await send({ "content-length": length }));
  check(
    await send({ "content-type": "image/png", "content-length": "15000001" }),
    413,
  );
  check(await send({ "transfer-encoding": "chunked" }), 400);
  check(await send({ "content-encoding": "gzip" }), 400);
  for (const key of ["", "a,b", "op/key", "x".repeat(129)])
    check(await send({ "idempotency-key": key }));
  for (const extra of [
    { authorization: "Bearer invalid" },
    { authorization: "Bearer " + "c".repeat(64) },
    { origin: "https://other.example.invalid" },
    { cookie: "session=synthetic" },
    { "x-wasalx-tenant-id": tenant },
  ])
    check(await send(extra));
  check(await send({}, { url: url + "?x=1" }));
  check(await send({}, { url: url.replace("widget/", "other/") }));
  state.session.expiresAt = now;
  check(await send());
  assert.equal(state.reads, 0);
  assert.equal(state.sends.length, 0);
});

test("reserve and clean grant each lock the visitor and commit on opposite sides of the worker call", async (t) => {
  const { state, send } = await fixture(t);
  const response = await send();
  check(response, 200);
  assert.equal(response.headers["access-control-allow-origin"], origin);
  assert.deepEqual(state.commits, [
    ["binding"],
    ["binding", "visitor"],
    ["binding", "visitor", "reserve"],
    ["binding", "visitor", "resolve"],
  ]);
  assert.equal(state.reads, 1);
  assert.deepEqual(state.reservation.slice(0, 7), [
    tenant,
    connection,
    visitorAddress,
    hash("upload_1"),
    hash(payload),
    "application/pdf",
    payload.length,
  ]);
  assert.deepEqual(state.tokenRequest, {
    args: [tenant, id, payload.length],
    active: 0,
  });
  assert.deepEqual(state.sends, [
    {
      active: 0,
      bytes: payload,
      lastCommit: ["binding", "visitor", "reserve"],
    },
  ]);
});

test("mislabeled bytes return 422 without ending a valid visitor session", async (t) => {
  const { state, send } = await fixture(t);
  const mislabeled = { "content-type": "image/jpeg" };
  const response = await send(mislabeled);
  check(response, 422);
  assert.equal(response.headers["access-control-allow-origin"], origin);
  assert.equal(state.reservation, undefined);
  assert.equal(state.sends.length, 0);
  check(await send(), 200);
  state.session = null;
  check(await send(mislabeled), 403);
  assert.equal(state.reads, 2);
  assert.equal(state.sends.length, 1);
});

test("incomplete or overlong bytes and rollback cannot reach the worker", async (t) => {
  const { state, send } = await fixture(t);
  check(await send({ "content-length": String(payload.length + 1) }), 400);
  check(await send({ "content-length": "1" }), 413);
  assert.equal(state.reservation, undefined);
  state.failCommit = "reserve";
  check(await send());
  assert.equal(state.sends.length, 0);
});

test("a failed scan retries the reservation and ready replay still needs a fresh committed grant", async (t) => {
  const { state, send } = await fixture(t);
  state.scanStatus = 503;
  check(await send(), 503);
  state.scanStatus = 204;
  state.replay = true;
  state.ready = false;
  check(await send(), 200);
  state.ready = true;
  check(await send(), 200);
  assert.deepEqual(state.commits.at(-1), ["binding", "visitor", "resolve"]);
  state.afterCommit = (events) => {
    if (events.includes("reserve")) state.session = null;
  };
  check(await send());
  assert.equal(state.sends.length, 2);
});

test("a valid bearer from a different tenant fails before admission on a reassigned widget", async (t) => {
  const { state, send } = await fixture(t);
  state.tenantId = "66666666-6666-4666-8666-666666666666";
  state.binding.secretReference = reference.replace(tenant, state.tenantId);
  check(await send());
  assert.deepEqual(state.lookups, [
    [
      state.tenantId,
      state.tenantId,
      connection,
      revisionId,
      hash(origin),
      hash(token),
      "3",
    ],
  ]);
  assert.equal(state.reads, 0);
  assert.equal(state.reservation, undefined);
  assert.equal(state.sends.length, 0);
});

test("a visitor switch before reservation is denied without sending bytes", async (t) => {
  const { state, send } = await fixture(t);
  state.afterCommit = (events) => {
    if (events.includes("visitor"))
      state.session.visitorAddress = "verified:" + "d".repeat(64);
  };
  check(await send());
  assert.equal(state.reservation, undefined);
  assert.equal(state.sends.length, 0);
});

test("expiry, revocation, route rotation, reassignment and failed grant commit during scanning suppress the id", async (t) => {
  const { state, send } = await fixture(t);
  const binding = { ...state.binding };
  const session = { ...state.session };
  for (const change of [
    () => {
      state.session = null;
    },
    () => {
      state.session.expiresAt = now;
    },
    () => {
      state.session.visitorAddress = "verified:" + "a".repeat(64);
    },
    () => {
      state.binding.routeVersion = "4";
    },
    () => {
      state.binding.routeId = "replacement";
    },
    () => {
      state.binding.secretReference = reference.replace(
        "55555555-",
        "66666666-",
      );
    },
    () => {
      state.binding.revisionId = "other";
    },
    () => {
      state.binding.connectionVersion = "5";
    },
    () => {
      state.missing = true;
    },
    () => {
      state.failCommit = "resolve";
    },
  ]) {
    Object.assign(state, {
      binding: { ...binding },
      session: { ...session },
      missing: false,
      duringScan: change,
    });
    const before = state.sends.length;
    check(await send());
    assert.equal(state.sends.length, before + 1);
  }
});

test("an in-flight scan bounds tenant buffering, then releases the slot", async (t) => {
  const { state, send } = await fixture(t);
  const scanning = Promise.withResolvers();
  const release = Promise.withResolvers();
  state.duringScan = () => {
    scanning.resolve();
    return release.promise;
  };
  const upload = send();
  await Promise.race([
    scanning.promise,
    upload.then(() => assert.fail("scan never started")),
  ]);
  try {
    check(await send(), 429);
    assert.equal(state.reads, 1);
  } finally {
    release.resolve();
  }
  check(await upload, 200);
  check(await send(), 200);
});
