import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  base,
  mockProviderPortal,
  origin,
} from "./helpers/provider-portal.mjs";

const { POST } = await import("../app/api/custom-providers/test-ping/route.ts");
const url = "https://provider.example.test";
const admin = {
  tenantId: "workspace",
  userId: "operator",
  role: "tenant_admin",
  csrfToken: "fixture",
  accessToken: "synthetic",
};
const valid = { code: "REACHABLE", status: 503, latencyMs: 86 };
let upstream, calls;
beforeEach((t) => {
  upstream = () => Response.json(valid);
  calls = mockProviderPortal(t, admin, () => upstream());
});

async function invoke(status, body = { url }, headers = {}) {
  const response = await POST(
    new Request(origin + "/api/custom-providers/test-ping", {
      method: "POST",
      headers: {
        origin,
        cookie: "wasalx_session=request",
        "content-type": "application/json",
        "x-wasalx-csrf": admin.csrfToken,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.status, status);
  const payload = await response.json();
  if (status !== 200)
    assert.deepEqual(payload, { error: "Provider check failed." });
  return payload;
}

test("checks session, origin, content type, CSRF, write access and workspace before forwarding", async () => {
  await invoke(401, undefined, { cookie: "" });
  for (const headers of [
    { origin: base },
    { "x-wasalx-csrf": "" },
    { "content-type": "text/plain" },
    { "x-wasalx-shell-tenant-id": "other" },
  ])
    await invoke(
      "x-wasalx-shell-tenant-id" in headers ? 401 : 403,
      undefined,
      headers,
    );
  const sessions = globalThis.providerSessions;
  for (const role of ["agent", "auditor", "supervisor"]) {
    sessions.request = { ...admin, role };
    await invoke(403);
  }
  sessions.request = admin;
  for (const change of [{ tenantId: "other" }, { userId: "other" }]) {
    sessions.bridge = { ...admin, ...change };
    await invoke(403);
  }
  process.env.PORTAL_DATA_BACKEND = "fixture";
  await invoke(503, undefined, {
    "oai-authenticated-user-id": "operator",
    "oai-authenticated-user-email": "operator@example.test",
  });
  assert.deepEqual(calls, []);
});

test("malformed, oversized, credential-bearing and extra inputs never leave the portal", async () => {
  for (const value of [
    null,
    [],
    {},
    "{",
    " ".repeat(16_385) + JSON.stringify({ url }),
    { url: 4 },
    { url: "" },
    { url: url.padEnd(2049, "/") },
    { url: "http://provider.example.test" },
    { url: "https://user:pass@provider.example.test" },
    { url: "https://@provider.example.test" },
    { url: "https://{{host}}.example.test" },
    { url: url + "#invalid" },
    { url: url + "?api%5Fkey=test" },
    { url: url + "/secret://credential" },
    { url, secretReference: "secret://credential" },
    { url, headers: {} },
    { url, sample: {} },
    { url, tenantId: "other" },
    { url, method: "GET" },
    { url, auth: {} },
  ])
    await invoke(400, value);
  assert.deepEqual(calls, []);
});

test("sends only the origin over the authenticated control transport and accepts only consistent results", async () => {
  for (const [code, status] of [
    ["REACHABLE", 204],
    ["REACHABLE", 401],
    ["REACHABLE", 503],
    ["REDIRECT_BLOCKED", 302],
    ...[
      "INVALID_URL",
      "PRIVATE_ADDRESS",
      "DNS_FAILED",
      "TIMEOUT",
      "CONNECTION_FAILED",
    ].map((code) => [code, null]),
  ]) {
    const result = { code, status, latencyMs: 0 };
    upstream = () => Response.json(result);
    assert.deepEqual(
      await invoke(
        200,
        { url: url + "/send/{{id}}?region=sample" },
        { authorization: "untrusted", "x-wasalx-tenant-id": "other" },
      ),
      result,
    );
    assert.equal(calls.length, 1);
    const { endpoint, init } = calls.pop();
    assert.equal(endpoint, base + "/v1/custom-providers/test-ping");
    assert.deepEqual(JSON.parse(init.body), { url });
    assert.equal(init.method, "POST");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.get("authorization"), "Bearer synthetic");
    assert.equal(init.headers.get("x-wasalx-tenant-id"), admin.tenantId);
    assert.equal(init.headers.get("x-wasalx-csrf"), null);
    assert.equal(init.headers.get("cookie"), null);
  }
});

test("rejects unexpected payloads and never echoes upstream details or transport errors", async () => {
  for (const patch of [
    { status: null },
    { status: 302 },
    { status: 600 },
    { status: 401.5 },
    { status: "200" },
    { code: "TIMEOUT" },
    { code: "REDIRECT_BLOCKED" },
    { code: "unexpected" },
    { latencyMs: -1 },
    { latencyMs: 1.5 },
    { latencyMs: null },
    { message: "private" },
  ]) {
    upstream = () => Response.json({ ...valid, ...patch });
    await invoke(502);
  }
  for (const status of [400, 401, 403, 429, 503]) {
    upstream = () =>
      Response.json({ message: "private", code: "private" }, { status });
    await invoke(status);
  }
  upstream = () => {
    throw new Error("private");
  };
  await invoke(503);
});
