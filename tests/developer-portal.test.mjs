import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { apiKeyState, isDeveloperRoute } from "../lib/developer-contract.ts";
import {
  fixtureDeveloperRequest,
  resetFixtureDeveloper,
} from "../lib/fixture-developer.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import {
  API_KEY_SCOPES,
  API_OPERATIONS,
  WEBHOOK_EVENT_TYPES,
} from "../packages/core/src/developer-api.ts";

const proxyUrl = new URL(
  "../app/api/v1/%5B...path%5D/route.ts",
  import.meta.url,
).href;
const id = "85000000-0000-4000-8000-000000000001";

test("the portal passes on only the developer requests it knows", () => {
  for (const [method, path] of [
    ["GET", "api-keys"],
    ["POST", "webhooks"],
    ["POST", `api-keys/${id}/rotate`],
    ["DELETE", `api-keys/${id}`],
    ["PATCH", `webhooks/${id}`],
    ["GET", `webhooks/${id}/deliveries`],
    ["POST", `webhooks/${id}/deliveries/${id}/resend`],
    ["POST", `webhooks/${id}/deliveries/replay`],
    ["POST", `webhooks/${id}/circuit/reset`],
  ])
    assert.equal(isDeveloperRoute(method, path), true, `${method} ${path}`);
  for (const [method, path] of [
    ["GET", ""],
    ["GET", "audit"],
    ["PATCH", `api-keys/${id}`],
    ["DELETE", "webhooks"],
    ["GET", `webhooks/${id}/secret`],
    ["GET", `webhooks/${id}/deliveries/../../audit`],
    ["POST", "webhooks/../tenants"],
    ["PUT", "webhooks"],
  ])
    assert.equal(isDeveloperRoute(method, path), false, `${method} ${path}`);
});

test("the public address forwards the API key and nothing else of the visitor", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "@wasalx/observability" &&
        context.parentURL === proxyUrl
      )
        return {
          url: "data:text/javascript,export const traceCarrierHeadersFrom=()=>({})",
          shortCircuit: true,
        };
      if (
        specifier.endsWith("/portal-session") &&
        context.parentURL === proxyUrl
      )
        return {
          url: "data:text/javascript,export const portalPublicOrigin=()=>'https://portal.example.com'",
          shortCircuit: true,
        };
      if (specifier.startsWith(".")) {
        const file = new URL(`${specifier}.ts`, context.parentURL);
        if (file.protocol === "file:" && existsSync(fileURLToPath(file)))
          return nextResolve(file.href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  const environment = { ...process.env };
  const originalFetch = globalThis.fetch;
  t.after(() => {
    hooks.deregister();
    globalThis.fetch = originalFetch;
    process.env = environment;
  });
  process.env.PORTAL_DATA_BACKEND = "control-plane";
  process.env.CONTROL_API_URL = "http://control.example/";
  const calls = [];
  let answer = () => Response.json({ data: [], next_cursor: null });
  globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      headers: new Headers(init.headers),
      redirect: init.redirect,
    });
    return answer();
  };
  const { GET } = await import(proxyUrl);
  const get = (path, headers = {}) =>
    GET(new Request(`https://portal.example.com/api/v1/${path}`, { headers }), {
      params: Promise.resolve({ path: path.split("?")[0].split("/") }),
    });

  const listed = await get("cases?limit=5", {
    authorization: "Bearer synthetic",
    cookie: "session=synthetic",
    "x-wasalx-tenant-id": id,
    "x-forwarded-for": "203.0.113.9",
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.equal(calls[0].url, "http://control.example/api/v1/cases?limit=5");
  assert.equal(calls[0].redirect, "error");
  assert.deepEqual([...calls[0].headers.keys()].sort(), [
    "accept",
    "authorization",
  ]);
  assert.equal(calls[0].headers.get("authorization"), "Bearer synthetic");

  answer = () =>
    Response.json(
      { statusCode: 429, message: "Too many" },
      { status: 429, headers: { "retry-after": "7", "set-cookie": "a=b" } },
    );
  const limited = await get("groups");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "7");
  assert.equal(limited.headers.get("set-cookie"), null);

  answer = () => {
    throw new Error("connect http://control.example refused");
  };
  const failed = await get("groups");
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /control\.example/u);

  calls.length = 0;
  for (const path of ["developer/api-keys", "cases/../../v1/session", "nope"])
    assert.equal((await get(path)).status, 404);
  const document = await (await get("openapi.json")).json();
  assert.deepEqual(document.servers, [{ url: "https://portal.example.com" }]);
  assert.equal(calls.length, 0);
});

test("the preview shows a key and a signing secret once and keeps neither in its lists", () => {
  resetFixtureDeveloper();
  const { key } = fixtureDeveloperRequest(
    "POST",
    "api-keys",
    {},
    { name: "Test", scopes: ["case:read"], expiresInDays: 30 },
  );
  const hook = fixtureDeveloperRequest(
    "POST",
    "webhooks",
    {},
    {
      url: "https://hooks.example.com/a",
      description: "",
      eventTypes: ["case.created"],
    },
  );
  assert.match(key, /^wsx_/u);
  assert.match(hook.signing_secret, /^whsec_/u);
  const lists = JSON.stringify(
    ["api-keys", "webhooks"].map((path) =>
      fixtureDeveloperRequest("GET", path, {}, {}),
    ),
  );
  assert.ok(!lists.includes(key) && !lists.includes(hook.signing_secret));
  assert.throws(
    () =>
      fixtureDeveloperRequest(
        "PATCH",
        `webhooks/${hook.id}`,
        {},
        {
          url: hook.url,
          eventTypes: ["case.created"],
          state: "PAUSED",
          expectedVersion: 9,
        },
      ),
    { status: 409, code: "VERSION_CONFLICT" },
  );
  resetFixtureDeveloper();
});

test("rotated keys can be revoked until the earlier of expiry and grace", () => {
  resetFixtureDeveloper();
  const keys = () => fixtureDeveloperRequest("GET", "api-keys", {}, {}).items;
  const [old] = keys();
  const path = `api-keys/${old.id}`;
  const next = fixtureDeveloperRequest("POST", `${path}/rotate`, {}, {});
  const now = Date.parse(next.created_at);
  assert.equal(next.rotated_from, old.id);
  assert.equal(next.overlap_seconds, 3600);
  assert.equal(apiKeyState(old, now), "overlap");
  assert.equal(apiKeyState(old, Date.parse(old.overlap_expires_at)), "revoked");
  assert.equal(
    apiKeyState({ ...old, expires_at: next.created_at }, now),
    "expired",
  );
  assert.equal(
    apiKeyState(
      { ...old, overlap_expires_at: null, expires_at: next.created_at },
      now,
    ),
    "revoked",
  );
  assert.throws(
    () => fixtureDeveloperRequest("POST", `${path}/rotate`, {}, {}),
    {
      code: "API_KEY_NOT_ACTIVE",
    },
  );
  fixtureDeveloperRequest("DELETE", path, {}, {});
  assert.equal(apiKeyState(old, now), "revoked");
  assert.equal(
    apiKeyState(
      keys().find((key) => key.id === next.id),
      now,
    ),
    "active",
  );
  assert.ok(!JSON.stringify(keys()).includes(next.key));
  resetFixtureDeveloper();
});

test("every permission, event, request and delivery error has a name in both languages", () => {
  const keys = [
    "copyFailed", "circuit.OPEN", "circuit.CLOSED", "circuit.HALF_OPEN", "circuit.reset",
    "circuit.failureThreshold", "circuit.circuitCooldownSeconds", "log.state.DEAD_LETTER", "log.replay",
    ...API_KEY_SCOPES.map((scope) => `scope.${scope.split(":")[0]}`),
    ...WEBHOOK_EVENT_TYPES.map((type) => `event.${type}`),
    ...API_OPERATIONS.map((operation) => `api.operation.${operation.id}`),
    ...[
      "SIGNING_UNAVAILABLE",
      "REDIRECT_NOT_FOLLOWED",
      "HTTP_ERROR",
      "RESPONSE_TOO_LARGE",
      "TIMED_OUT",
      "ADDRESS_NOT_PUBLIC",
      "CONNECTION_FAILED",
    ].map((code) => `log.error.${code}`),
  ];
  for (const locale of ["en", "ar"])
    for (const key of keys)
      assert.ok(getMessages(locale)[`developer.${key}`], `${locale} ${key}`);
});

test("preview holds queued events behind an open circuit and replays only selected dead letters", t => {
  resetFixtureDeveloper();
  t.after(resetFixtureDeveloper);
  const request = (method, path, body = {}, query = {}) => fixtureDeveloperRequest(method, `webhooks/${id}/${path}`, query, body);
  const dead = () => request("GET", "deliveries", {}, { state: "DEAD_LETTER" }).items;
  const [row] = dead();
  assert.equal(dead().length, 1);
  assert.equal(row.dead_letter_reason, "TIMED_OUT");
  assert.throws(() => request("POST", "deliveries/replay"), { code: "WEBHOOK_CIRCUIT_OPEN" });
  const hook = request("POST", "circuit/reset");
  assert.equal(hook.circuit_state, "CLOSED");
  assert.equal(hook.dlq_count, 1);
  assert.equal(hook.last_duration_ms, 10000);
  assert.throws(() => request("POST", "deliveries/replay", { limit: 0 }), { status: 400 });
  assert.equal(request("POST", "deliveries/replay", { deliveryIds: [id] }).replayed, 0);
  assert.deepEqual(request("POST", "deliveries/replay", { limit: 1 }), { replayed: 1, ids: [row.id] });
  assert.equal(dead().length, 0);
  assert.equal(hook.dlq_count, 0);
  assert.equal(row.state, "PENDING");
  assert.equal(row.dead_lettered_at, null);
  assert.equal(row.dead_letter_reason, null);
});
