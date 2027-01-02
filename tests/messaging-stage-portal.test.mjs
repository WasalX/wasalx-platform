import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test, { after, beforeEach } from "node:test";
import ts from "typescript";

// Exercise both HTTP boundaries with the real auth, bridge and browser client.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers")
      return {
        url: "data:text/javascript,export const cookies = async () => ({ get: () => ({ value: 'bridge' }) })",
        shortCircuit: true,
      };
    if (specifier === "./portal-session-store.ts")
      return {
        url: "data:text/javascript,export const loadStoredPortalSession = async id => globalThis.stageSessions[id]",
        shortCircuit: true,
      };
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.includes("/packages/core/src/")
    )
      return next(specifier.replace(/\.js$/u, ".ts"), context);
    if (specifier.startsWith(".") && !/\.[a-z]+$/u.test(specifier))
      return next(specifier + ".ts", context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith("/lib/control-plane-data.ts")) return next(url, context);
    const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    return { format: "module", source, shortCircuit: true };
  },
});
after(() => hooks.deregister());
const { POST } =
  await import("../app/api/messaging/connections/stage/route.ts");
const { POST: recoverPost } =
  await import("../app/api/messaging/connections/stage/recover/route.ts");
const { stageMessagingConnection, recoverMessagingConnectionStage } =
  await import("../app/channels/messaging-stage-client.ts");
const origin = "https://portal.example.test";
const base = "https://control.example.test";
const path = "/api/messaging/connections/stage";
const recoverPath = path + "/recover";
const admin = {
  tenantId: "workspace",
  userId: "operator",
  role: "tenant_admin",
  csrfToken: "fixture",
  accessToken: "synthetic",
};
const input = { provider: "slack", name: "Synthetic setup" };
const attempt = {
  ...input,
  operationId: "a0000000-0000-4000-8000-000000000001",
};
const receipt = {
  connectionId: "30000000-0000-4000-8000-000000000003",
  version: 1,
};
const mutationHeaders = { "x-wasalx-csrf": admin.csrfToken };
let calls, upstream;
beforeEach((t) => {
  const env = {
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_COOKIE_SECURE: "false",
    PORTAL_PUBLIC_ORIGIN: origin,
    CONTROL_API_URL: base,
  };
  const previous = new Map(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  globalThis.stageSessions = { request: admin, bridge: admin };
  calls = [];
  upstream = () => Response.json(receipt, { status: 201 });
  t.mock.method(globalThis, "fetch", async (endpoint, init) => {
    if (endpoint === path || endpoint === recoverPath) {
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      const handler = endpoint === path ? POST : recoverPost;
      return handler(
        new Request(origin + endpoint, {
          ...init,
          headers: {
            origin,
            cookie: "wasalx_session=request",
            ...init.headers,
          },
        }),
      );
    }
    calls.push({ endpoint, init });
    return upstream();
  });
  t.after(() => {
    delete globalThis.stageSessions;
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
});

async function invoke(
  status,
  value = input,
  headers = {},
  suffix = "",
  handler = POST,
) {
  const response = await handler(
    new Request(origin + (handler === POST ? path : recoverPath) + suffix, {
      method: "POST",
      headers: {
        origin,
        cookie: "wasalx_session=request",
        "content-type": "application/json",
        ...mutationHeaders,
        ...headers,
      },
      body: typeof value === "string" ? value : JSON.stringify(value),
    }),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.status, status);
  return response.json();
}

test("the client stages standard and custom setups with the authenticated session only", async () => {
  for (const body of [
    input,
    { ...input, provider: "custom_http", channelType: "SMS" },
  ]) {
    assert.deepEqual(
      await stageMessagingConnection(body, {
        ...mutationHeaders,
        authorization: "untrusted",
        "x-wasalx-tenant-id": "other",
      }),
      receipt,
    );
    assert.equal(calls.length, 1);
    const { endpoint, init } = calls.pop();
    assert.equal(endpoint, base + "/v1/messaging/connections/stage");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.deepEqual(JSON.parse(init.body), body);
    assert.equal(init.headers.get("authorization"), "Bearer synthetic");
    assert.equal(init.headers.get("x-wasalx-tenant-id"), admin.tenantId);
    assert.equal(init.headers.get("cookie"), null);
    assert.equal(init.headers.get("x-wasalx-csrf"), null);
  }
  assert.deepEqual(await invoke(201), receipt);
});

test("missing authorization, CSRF, changed workspace or operator and invalid bodies never reach control", async () => {
  await invoke(401, input, { cookie: "" });
  for (const headers of [
    { origin: base },
    { "x-wasalx-csrf": "" },
    { "content-type": "text/plain" },
  ])
    await invoke(403, input, headers);
  const sessions = globalThis.stageSessions;
  for (const role of ["agent", "auditor", "supervisor"]) {
    sessions.request = { ...admin, role };
    await invoke(403);
  }
  sessions.request = admin;
  for (const change of [{ tenantId: "other" }, { userId: "other" }]) {
    sessions.bridge = { ...admin, ...change };
    await invoke(403);
  }
  sessions.bridge = admin;
  await invoke(400, input, {}, "?tenantId=other");
  for (const body of [
    "{",
    null,
    [],
    {},
    ...[
      { provider: "custom_http" },
      { channelType: "CHAT" },
      { provider: "waha" },
      { tenantId: "other" },
      { actorId: "spoof" },
      { secretReference: "secret://foreign" },
      { providerAdapterId: "foreign" },
      { permissions: [] },
      { version: 1 },
      { extra: true },
    ].map((change) => ({ ...input, ...change })),
  ])
    await invoke(400, body);
  process.env.PORTAL_DATA_BACKEND = "fixture";
  await invoke(503, input, {
    "oai-authenticated-user-id": "operator",
    "oai-authenticated-user-email": "operator@example.test",
  });
  assert.deepEqual(calls, []);
});

test("only the exact receipt or a safe failure code crosses the Portal", async () => {
  for (const patch of [
    { tenantId: "other" },
    { secretReference: "private" },
    { version: 0 },
    { version: "1" },
    { connectionId: "invalid" },
  ]) {
    upstream = () => Response.json({ ...receipt, ...patch }, { status: 201 });
    assert.deepEqual(await invoke(502), { code: "SERVICE_UNAVAILABLE" });
  }
  upstream = () =>
    Response.json({ message: "private", code: "private" }, { status: 409 });
  assert.deepEqual(await invoke(409), { code: "CONFLICT" });
  upstream = () =>
    Response.json(
      { message: "private", code: "REAUTHENTICATION_REQUIRED" },
      { status: 403 },
    );
  await assert.rejects(stageMessagingConnection(input, mutationHeaders), {
    code: "REAUTHENTICATION_REQUIRED",
  });
});

test("a lost stage response never leads to another allocation", async () => {
  upstream = () => {
    throw new Error("synthetic transport failure");
  };
  await assert.rejects(stageMessagingConnection(input, mutationHeaders), {
    code: "SERVICE_UNAVAILABLE",
  });
  assert.equal(calls.length, 1);
});

test("a valid receipt without upstream 201 is a safe failure after one POST", async () => {
  for (const status of [200, 202]) {
    upstream = () => Response.json(receipt, { status });
    assert.deepEqual(await invoke(502), { code: "SERVICE_UNAVAILABLE" });
    assert.equal(calls.length, 1);
    assert.equal(calls.pop().init.method, "POST");
  }
});

test("the client falls back to HTTP status for an oversized error", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { code: "REAUTHENTICATION_REQUIRED", message: "x".repeat(512 * 1024) },
      { status: 403 },
    ),
  );
  await assert.rejects(stageMessagingConnection(input, mutationHeaders), {
    code: "FORBIDDEN",
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("the client falls back to HTTP status for malformed error bodies", async (t) => {
  for (const value of [null, [], { code: ["FORBIDDEN"] }, "unexpected"]) {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      Response.json(value, { status: 409 }),
    );
    await assert.rejects(stageMessagingConnection(input, mutationHeaders), {
      code: "CONFLICT",
    });
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("explicit recovery after a lost response posts the original attempt once, without staging again", async () => {
  upstream = () => {
    throw new Error("response lost");
  };
  await assert.rejects(stageMessagingConnection(attempt, mutationHeaders), {
    code: "SERVICE_UNAVAILABLE",
  });
  assert.equal(calls.length, 1);
  upstream = () => Response.json(receipt);
  assert.deepEqual(
    await recoverMessagingConnectionStage(attempt, mutationHeaders),
    receipt,
  );
  assert.deepEqual(
    calls.map(({ endpoint }) => endpoint),
    [
      base + "/v1/messaging/connections/stage",
      base + "/v1/messaging/connections/stage/recover",
    ],
  );
  for (const { init } of calls) {
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), attempt);
    assert.equal(init.headers.get("authorization"), "Bearer synthetic");
    assert.equal(init.headers.get("x-wasalx-tenant-id"), admin.tenantId);
    assert.equal(init.cache, "no-store");
  }
});

test("recovery rejects spoofing, missing attempt IDs and changed sessions before forwarding", async () => {
  await assert.rejects(
    recoverMessagingConnectionStage(input, mutationHeaders),
    { status: 400 },
  );
  for (const value of [
    input,
    { ...attempt, operationId: "invalid" },
    { ...attempt, operationId: attempt.operationId.toUpperCase() },
    { ...attempt, tenantId: "other" },
    { ...attempt, membershipId: "other" },
    { ...attempt, actorId: "other" },
    { ...attempt, connectionId: receipt.connectionId },
    { ...attempt, secretReference: "secret://private" },
  ])
    await invoke(400, value, {}, "", recoverPost);
  await invoke(400, attempt, {}, "?actor=other", recoverPost);
  await invoke(403, attempt, { "x-wasalx-csrf": "" }, "", recoverPost);
  globalThis.stageSessions.bridge = { ...admin, userId: "changed" };
  await invoke(403, attempt, {}, "", recoverPost);
  assert.deepEqual(calls, []);
});

test("ambiguous, reserved or malformed recovery results never trigger allocation or leak detail", async () => {
  for (const [status, data, code] of [
    [201, receipt, "SERVICE_UNAVAILABLE"],
    [200, { ...receipt, version: 2 }, "SERVICE_UNAVAILABLE"],
    [
      200,
      { ...receipt, secretReference: "secret://private" },
      "SERVICE_UNAVAILABLE",
    ],
    [409, { ...receipt, message: "private" }, "CONFLICT"],
    [403, { code: "REAUTHENTICATION_REQUIRED" }, "REAUTHENTICATION_REQUIRED"],
  ]) {
    upstream = () => Response.json(data, { status });
    await assert.rejects(
      recoverMessagingConnectionStage(attempt, mutationHeaders),
      { code },
    );
    assert.equal(calls.length, 1);
    assert.equal(
      calls.pop().endpoint,
      base + "/v1/messaging/connections/stage/recover",
    );
  }
});

for (const [send, endpoint, status] of [
  [stageMessagingConnection, path, 201],
  [recoverMessagingConnectionStage, recoverPath, 200],
]) {
  test(`${endpoint} treats unreadable success as unknown without replaying`, async (t) => {
    const headers = { "content-type": "application/json" };
    const ok = (body) => new Response(body, { status, headers });
    for (const response of [
      ok(null),
      ok(""),
      ok("null"),
      ok(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("private"));
          },
        }),
      ),
      ok('{"connectionId":"private'),
      ok("x".repeat(512 * 1024)),
      new Response("not JSON", { status }),
      Response.json(receipt, { status: status === 200 ? 201 : 200 }),
      new Response(null, { status: 400, headers }),
    ]) {
      const fetch = t.mock.method(globalThis, "fetch", async () => response);
      await assert.rejects(
        send(attempt, mutationHeaders),
        response.ok
          ? { status: 502, message: "Invalid messaging receipt" }
          : { code: "VALIDATION_ERROR" },
      );
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(fetch.mock.calls[0].arguments[0], endpoint);
      fetch.mock.restore();
    }
  });
}
