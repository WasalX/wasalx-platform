import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { after, beforeEach } from "node:test";
import ts from "typescript";

const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "next/headers" || id === "./portal-session-store.ts") {
      const body =
        id === "next/headers"
          ? "export const cookies=async()=>({get:()=>({value:'bridge'})})"
          : "export const loadStoredPortalSession=async id=>globalThis.sessions[id]";
      return { url: "data:text/javascript," + body, shortCircuit: true };
    }
    if (
      id.startsWith(".") &&
      (!/\.[a-z]+$/u.test(id) ||
        ["./web-chat-brand.js", "./sms.js", "./messaging-contract.js"].includes(
          id,
        ))
    )
      return next(id.replace(/\.js$/u, "") + ".ts", context);
    return next(id, context);
  },
  load(url, context, next) {
    if (!url.endsWith("/lib/control-plane-data.ts")) return next(url, context);
    const source = ts.transpileModule(String(next(url, context).source), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    return { source, format: "module", shortCircuit: true };
  },
});
after(() => hooks.deregister());

const { GET } =
  await import("../app/api/messaging/connections/web-chat/route.ts");
const { POST } =
  await import("../app/api/messaging/connections/web-chat/activate/route.ts");
const { parseSetup, enableChat, readSetup } =
  await import("../app/channels/web-chat-client.ts");
const { installModule } = await import("../app/channels/web-chat-contract.ts");
const origin = "https://portal.example.test";
const hosts = {
  widgetOrigin: "https://widget.example.test",
  apiOrigin: "https://chat-api.example.test",
  recoveryScope: JSON.stringify(["workspace", "admin"]),
};
const admin = {
  userId: "admin",
  tenantId: "workspace",
  csrfToken: "synthetic",
  accessToken: "synthetic",
  role: "tenant_admin",
};
const headers = {
  origin,
  cookie: "wasalx_session=request",
  "x-wasalx-csrf": admin.csrfToken,
  "content-type": "application/json",
};
const path = "/api/messaging/connections/web-chat";
const body = {
  connectionId: "30000000-0000-4000-8000-000000000003",
  expectedVersion: 1,
  allowedOrigins: ["https://shop.example.test"],
  publicBrand: { name: "متجر" },
  allowAnonymous: true,
};
const receipt = {
  connectionId: body.connectionId,
  version: 3,
  widgetId: "Widget_1",
};
let upstream, calls;
beforeEach((t) => {
  const env = {
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_COOKIE_SECURE: "false",
    PORTAL_PUBLIC_ORIGIN: origin,
    CONTROL_API_URL: "https://control.example.test",
    WEB_CHAT_WIDGET_ORIGIN: hosts.widgetOrigin,
    WEB_CHAT_API_ORIGIN: hosts.apiOrigin,
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, env);
  globalThis.sessions = { request: admin, bridge: admin };
  const storage = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k),
    },
  });
  calls = [];
  upstream = () => Response.json(receipt, { status: 201 });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return upstream(url, init);
  });
  t.after(() => {
    delete globalThis.sessions;
    delete globalThis.sessionStorage;
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
});
async function post(status, patch = {}, extra = {}) {
  const result = await POST(
    new Request(origin + path + "/activate", {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify({ ...body, ...patch }),
    }),
  );
  assert.equal(result.status, status);
  assert.equal(result.headers.get("cache-control"), "no-store");
  return result.json();
}
test("authenticated activation binds the current workspace and exposes only public fields", async () => {
  const response = await GET(new Request(origin + path, { headers }));
  assert.deepEqual(await response.json(), hosts);
  assert.deepEqual(await post(201), receipt);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(
    url,
    process.env.CONTROL_API_URL + "/v1/messaging/connections/web-chat/activate",
  );
  assert.equal(init.headers.get("x-wasalx-tenant-id"), admin.tenantId);
  assert.equal(init.redirect, "error");
  assert.deepEqual(JSON.parse(init.body), { ...body, sessionTtlSeconds: 1800 });
});
test("invalid setup, unavailable deployment and unauthorized callers make no activation request", async () => {
  for (const site of [
    "*",
    "https://*.example.test",
    "https://shop.example.test/",
    "http://shop.example.test",
    "https://user@shop.example.test",
    hosts.widgetOrigin,
    hosts.apiOrigin,
  ])
    await post(400, { allowedOrigins: [site] });
  for (const patch of [
    { allowAnonymous: false },
    { publicBrand: undefined },
    { publicBrand: { name: "", private: "no" } },
    { secret: "no" },
    { sessionTtlSeconds: 0 },
    { expectedVersion: 0 },
  ])
    await post(400, patch);
  await post(403, {}, { "x-wasalx-csrf": "wrong" });
  await post(403, {}, { origin: hosts.widgetOrigin });
  globalThis.sessions.request = { ...admin, role: "agent" };
  await post(403);
  globalThis.sessions.request = admin;
  globalThis.sessions.bridge = { ...admin, tenantId: "other" };
  await post(403);
  globalThis.sessions.bridge = admin;
  for (const value of [
    "",
    origin,
    hosts.apiOrigin,
    "https://widget.example.test/path",
  ]) {
    process.env.WEB_CHAT_WIDGET_ORIGIN = value;
    await post(503);
  }
  assert.equal(calls.length, 0);
});
test("only exact 201 receipts pass and upstream errors preserve the MFA code alone", async () => {
  for (const patch of [
    { version: 1 },
    { connectionId: "other" },
    { widgetId: "</script>" },
    { secret: "redacted" },
  ]) {
    upstream = () => Response.json({ ...receipt, ...patch }, { status: 201 });
    assert.deepEqual(await post(502), { code: "SERVICE_UNAVAILABLE" });
  }
  upstream = () => Response.json(receipt);
  await post(502);
  upstream = () =>
    Response.json(
      { code: "REAUTHENTICATION_REQUIRED", message: "redacted" },
      { status: 403 },
    );
  assert.deepEqual(await post(403), { code: "REAUTHENTICATION_REQUIRED" });
});
function setup() {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    name: "Internal",
    brand: body.publicBrand.name,
    origins: body.allowedOrigins[0],
    anonymous: "on",
  }))
    form.set(key, value);
  const parsed = parseSetup(form, hosts);
  assert.equal(parsed.success, true);
  return parsed;
}
const access = {
  workspaceKey: "current",
  provider: "webchat",
  revision: "v1",
  authorized: true,
};
const stage = { connectionId: body.connectionId, version: 1 };
const props = {
  workspaceKey: "current",
  access,
  mutationHeaders: headers,
  onStage: async () => stage,
};
test("require current server access and a confirmed stage before activation", async () => {
  const controller = new AbortController();
  const run = (change) =>
    enableChat(setup(), { ...props, ...change }, "scope", controller.signal);
  for (const patch of [
    { authorized: false },
    { provider: "other" },
    { workspaceKey: "other" },
    { revision: "" },
  ])
    await assert.rejects(run({ access: { ...access, ...patch } }));
  const lost = async () => {
    throw new TypeError("lost");
  };
  const stale = async () => {
    controller.abort();
    return stage;
  };
  await assert.rejects(run({ onStage: lost }));
  await assert.rejects(
    run({ onStage: async () => ({ ...stage, version: 0 }) }),
  );
  await assert.rejects(run({ onStage: stale }));
  assert.equal(calls.length, 0);
});
test("handoff keeps internal names private and never restages after lost activation", async () => {
  for (const lost of [true, false]) {
    calls = [];
    const names = [];
    const onStage = async (input) => {
      names.push(input);
      return stage;
    };
    const key = String(lost);
    const { signal } = new AbortController();
    const run = () => enableChat(setup(), { ...props, onStage }, key, signal);
    upstream = () => {
      if (lost) throw new TypeError("lost");
      return Response.json(receipt, { status: 201 });
    };
    if (lost) await assert.rejects(run());
    else assert.equal(await run(), receipt.widgetId);
    await assert.rejects(run());
    assert.deepEqual(names, [{ provider: "web-chat", name: "Internal" }]);
    assert.deepEqual(
      readSetup(key),
      lost ? "pending" : { widgetId: receipt.widgetId },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, path + "/activate");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      ...body,
      sessionTtlSeconds: 1800,
    });
  }
});
test("the website module escapes HTML delimiters and emits only public installation data", () => {
  const code = installModule(hosts, '"</script>&', "ar");
  assert.doesNotMatch(code, /[<>&]/u);
  assert.match(code, /mountWebsiteChat/u);
  assert.match(code, /locale: "ar"/u);
});
