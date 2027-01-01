import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  RateLimitedException,
  RateLimitUnavailableException,
} from "../services/control-api/dist/rate-limit.js";
import { webChatRequest } from "../services/control-api/dist/web-chat-http.js";
import { webChatApp } from "./support/web-chat-http.fixture.mjs";

const tenantId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const origin = "https://site.example.invalid";
const token = "e".repeat(64);
const visitorAddress = "verified:" + "a".repeat(64);
const url = "/v1/web-chat/widgets/public-widget/messages";
const headers = { origin, authorization: "Bearer " + token };
const payload = { messageId: "local-id", text: "رسالة اختبار" };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const now = 1800000000;

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const state = {
    rates: [],
    lookups: [],
    sessions: [],
    admissions: [],
    evidence: [],
    session: { visitorAddress, issuedAt: now, expiresAt: now + 120 },
    row: {
      revisionId,
      connectionVersion: "3",
      routeId: "public-route",
      routeVersion: "2",
      secretReference: `secret://${tenantId}/connections/${connectionId}/web-chat/44444444-4444-4444-8444-444444444444`,
      configuration: { allowedOrigins: [origin], allowAnonymous: true },
    },
  };
  const database = {
    async resolveActiveMessagingWebhookRoute(...args) {
      state.lookups.push(args);
      return {
        ...state.row,
        tenantId,
        connectionId,
        provider: "web-chat",
        channelType: "WEB_CHAT",
      };
    },
    async withTenant(tenant, run) {
      assert.equal(tenant, tenantId);
      const before = state.evidence.length;
      const result = await run({
        async query(sql, params) {
          if (sql.includes("JOIN web_chat_sessions")) {
            state.admissions.push(params);
            return {
              rows: state.revoked
                ? []
                : [
                    {
                      tenantId,
                      connectionId,
                      revisionId,
                      provider: "web-chat",
                      channelType: "WEB_CHAT",
                      validUntil: new Date((now + 120) * 1000),
                    },
                  ],
            };
          }
          if (sql.includes("FROM web_chat_sessions")) {
            state.sessions.push(params);
            if (state.rotateAfterAuthentication)
              state.row = { ...state.row, routeVersion: "5" };
            return { rows: params[4] === hash(token) ? [state.session] : [] };
          }
          if (sql.includes("LEFT JOIN LATERAL")) {
            const row = state.row;
            if (state.rotate) state.row = { ...row, routeVersion: "4" };
            return { rows: [row] };
          }
          if (sql.includes("pg_try_advisory_xact_lock_shared"))
            return { rows: [{ admitted: true }] };
          if (sql.includes("FROM messaging_connections"))
            return { rows: [{ channel_type_id: "chat" }] };
          if (sql.includes("JOIN messaging_messages")) {
            state.evidence.push(params);
            return {
              rows: [
                {
                  id: "internal",
                  conversation_id: "conversation",
                  matches: state.redacted
                    ? params[16] !== false
                    : params[13] === payload.text,
                },
              ],
            };
          }
          assert.fail(sql);
        },
      });
      if (state.commitError && state.evidence.length > before)
        throw state.commitError;
      return result;
    },
  };
  const limits = {
    webChatPerMinute: 12,
    async spend(...args) {
      state.rates.push(args);
      if (state.rateError) throw state.rateError;
    },
  };
  const app = await webChatApp(database, limits);
  t.after(() => app.close());
  const send = (options = {}) =>
    app.inject({ method: "POST", url, headers, payload, ...options });
  const options = (extra = {}) =>
    app.inject({
      method: "OPTIONS",
      url,
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,AUTHORIZATION",
        ...extra,
      },
    });
  return { state, send, options, database, limits };
}

function check(response, status = 403) {
  assert.equal(response.statusCode, status);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["access-control-allow-credentials"], undefined);
  assert.equal(response.headers["set-cookie"], undefined);
  if (status >= 400)
    assert.deepEqual(response.json(), {
      statusCode: status,
      error: "Web chat unavailable",
    });
}

test("scoped preflight permits only bearer JSON POST on the current origin", async (t) => {
  const { state, options } = await fixture(t);
  const response = await options();
  check(response, 204);
  assert.equal(response.headers["access-control-allow-origin"], origin);
  assert.equal(response.headers["access-control-allow-methods"], "POST");
  assert.equal(
    response.headers["access-control-allow-headers"],
    "Authorization, Content-Type",
  );
  for (const extra of [
    { origin: "https://portal.example.invalid" },
    { authorization: headers.authorization },
    { "access-control-request-method": "GET" },
    { "access-control-request-headers": "Content-Type" },
    {
      "access-control-request-headers":
        "Authorization, Content-Type, Idempotency-Key",
    },
    {
      "access-control-request-headers": "Authorization, Content-Type, x-tenant",
    },
  ]) {
    const rejected = await options(extra);
    check(rejected);
    assert.equal(rejected.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(state.sessions.length, 0);
});

test("only explicit attachment requests allow the upload preflight and raw media", async (t) => {
  const { database, limits, state } = await fixture(t);
  const response = new Map();
  const request = (method, headers, mode) =>
    webChatRequest(
      database,
      limits,
      "public-widget",
      {
        method,
        headers,
        ip: "127.0.0.1",
        url: "/v1/web-chat/widgets/public-widget/attachments",
      },
      { header: (key, value) => response.set(key, value) },
      mode,
    );
  const preflight = {
    origin,
    "access-control-request-method": "POST",
    "access-control-request-headers":
      "Idempotency-Key,content-type, AUTHORIZATION",
  };
  const pdf = {
    ...headers,
    "content-type": "application/pdf",
    "idempotency-key": "upload-1",
  };
  await request("OPTIONS", preflight, "attachments");
  assert.equal(
    response.get("access-control-allow-headers"),
    "Authorization, Content-Type, Idempotency-Key",
  );
  assert.equal(response.get("access-control-allow-origin"), origin);
  const upload = await request("POST", pdf, "attachments");
  assert.equal(upload.binding.connectionId, connectionId);
  await assert.rejects(request("POST", pdf), { status: 403 });
  await assert.rejects(
    request(
      "OPTIONS",
      {
        ...preflight,
        "access-control-request-headers": "Authorization, Content-Type",
      },
      "attachments",
    ),
    { status: 403 },
  );
  for (const type of [
    "application/json",
    "application/unknown",
    "application/pdf; charset=utf-8",
  ])
    await assert.rejects(
      request("POST", { ...pdf, "content-type": type }, "attachments"),
      { status: 403 },
    );
  assert.deepEqual(
    state.rates,
    Array(2).fill(["web-chat:network:127.0.0.1", 12, 60, "strict"]),
  );
  assert.equal(state.lookups.length, 2);
  assert.equal(state.admissions.length, 0);
});

test("one session lookup and one admission give an exact replay ACK only after commit", async (t) => {
  const { state, send } = await fixture(t);
  const response = await send();
  check(response, 200);
  assert.deepEqual(response.json(), {
    accepted: true,
    messageId: payload.messageId,
  });
  assert.equal(response.headers["access-control-allow-origin"], origin);
  assert.deepEqual(state.lookups, [["web-chat", hash("public-widget")]]);
  const scope = [tenantId, connectionId, revisionId, hash(origin), hash(token)];
  assert.deepEqual(state.sessions, [[...scope, "3"]]);
  assert.deepEqual(state.admissions, [[...scope, visitorAddress, "3"]]);
  assert.equal(state.evidence.length, 1);
  const [values] = state.evidence;
  assert.match(values[2], /^[a-f0-9]{64}$/u);
  assert.match(values[3], /^[a-f0-9]{64}$/u);
  assert.deepEqual(values.slice(7, 12), [
    "INBOUND",
    "EXTERNAL_ID",
    visitorAddress,
    JSON.stringify([{ type: "EXTERNAL_ID", value: connectionId }]),
    "TEXT",
  ]);
  assert.equal(values[13], payload.text);
  assert.equal(values[15], true);
  check(await send({ payload: { ...payload, text: "different" } }));
  state.redacted = true;
  check(await send());
  state.redacted = false;
  state.commitError = new Error(token + payload.text);
  check(await send());
  assert.equal(state.evidence.length, 4);
});

test("ambient, expired, revoked, malformed and stale credentials never reach persistence", async (t) => {
  const { state, send } = await fixture(t);
  for (const change of [
    { origin },
    { authorization: headers.authorization },
    { ...headers, origin: "null" },
    { ...headers, origin: [origin, origin] },
    { ...headers, origin: "https://portal.example.invalid" },
    { ...headers, cookie: "a=b" },
    { ...headers, "x-wasalx-tenant-id": tenantId },
    { ...headers, authorization: "Bearer invalid" },
    { ...headers, authorization: "Bearer " + "f".repeat(64) },
  ])
    check(await send({ headers: change }));
  check(await send({ url: url + "?token=" + token }));
  const session = state.session;
  state.session = { ...session, issuedAt: now - 120, expiresAt: now };
  check(await send());
  state.session = session;
  state.rotate = true;
  check(await send());
  assert.equal(state.admissions.length, 0);
  state.rotate = false;
  state.rotateAfterAuthentication = true;
  check(await send());
  assert.equal(state.admissions.length, 0);
  state.rotateAfterAuthentication = false;
  state.revoked = true;
  check(await send());
  assert.equal(state.admissions.length, 1);
  assert.equal(state.evidence.length, 0);
});

test("reject invalid inputs, attachments and parser errors without reflecting private content", async (t) => {
  const { state, send } = await fixture(t);
  for (const input of [
    {},
    { ...payload, tenantId },
    { ...payload, text: "   " },
    { ...payload, text: "x".repeat(65_537) },
    { ...payload, mediaIds: ["ungranted"] },
    { messageId: "local", mediaIds: ["ungranted"] },
  ])
    check(await send({ payload: input }));
  const json = { ...headers, "content-type": "application/json" };
  check(await send({ headers: json, payload: "broken-" + token }), 400);
  check(await send({ headers: json, payload: "x".repeat(400_000) }), 413);
  assert.equal(state.admissions.length, 0);
});

test("strict network limits reject both methods before lookup even when the limiter is down", async (t) => {
  const { state, send, options } = await fixture(t);
  for (state.rateError of [
    new RateLimitedException(17),
    new RateLimitUnavailableException(),
  ]) {
    for (const request of [send, options]) {
      const response = await request();
      check(response, state.rateError.getStatus());
      assert.equal(
        response.headers["retry-after"],
        String(state.rateError.retryAfterSeconds),
      );
    }
  }
  assert.deepEqual(
    state.rates,
    Array(4).fill(["web-chat:network:127.0.0.1", 12, 60, "strict"]),
  );
  assert.equal(state.lookups.length, 0);
});
