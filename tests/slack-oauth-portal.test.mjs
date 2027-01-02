import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test, { after, beforeEach } from "node:test";
import ts from "typescript";
import { sealPortalValue, unsealPortalValue } from "../lib/portal-session.ts";

// Real request authorization, cookie crypto and control bridge. Only the
// session store and outbound HTTP are synthetic. No ambient second login.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers")
      return {
        url: "data:text/javascript,export function cookies(){throw Error('unexpected session read')}",
        shortCircuit: true,
      };
    if (specifier === "./portal-session-store.ts")
      return {
        url: "data:text/javascript,export const loadStoredPortalSession = id => globalThis.slackSessions.get(id)",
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
  await import("../app/api/messaging/connections/slack/start/route.ts");
const { GET } =
  await import("../app/api/messaging/connections/slack/callback/route.ts");
const { slackReturn } = await import("../lib/slack-oauth.server.ts");

const origin = "https://portal.example.test";
const control = "https://control.example.test";
const path = "/messaging/connections/slack/";
const portal = origin + "/api" + path;
const login = "L".repeat(43);
const sessionCookie = "__Host-wasalx_session=" + login;
const session = {
  tenantId: "workspace",
  userId: "operator",
  subject: "subject",
  role: "tenant_admin",
  csrfToken: "csrf",
  accessToken: "synthetic",
  oidcBinding: {
    issuer: "https://issuer.example.test",
    clientId: "portal",
    sid: "signed-in",
  },
};
const target = {
  connectionId: "30000000-0000-4000-8000-000000000003",
  expectedVersion: 3,
};
const state = "S".repeat(43);
const endpoint = "https://slack.com/oauth/v2/authorize";
function authorization(selected = state) {
  return (
    endpoint +
    "?" +
    new URLSearchParams({
      client_id: "101.202",
      redirect_uri: portal + "callback",
      scope: "chat:write,channels:history",
      state: selected,
    })
  );
}
const created = (data) => Response.json(data, { status: 201 });
let calls, upstream;
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const env = {
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_COOKIE_SECURE: "true",
    PORTAL_PUBLIC_ORIGIN: origin,
    CONTROL_API_URL: control,
    PORTAL_SESSION_SECRET: "synthetic".repeat(5),
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  globalThis.slackSessions = new Map([[login, session]]);
  calls = [];
  upstream = () => created({ authorizationUrl: authorization() });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return upstream();
  });
  t.after(() => {
    delete globalThis.slackSessions;
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
});

function safety(response) {
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
}
async function start(
  status = 303,
  body = target,
  headers = {},
  url = portal + "start",
) {
  const response = await POST(
    new Request(url, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin,
        "content-type": "application/json",
        "x-wasalx-csrf": session.csrfToken,
        authorization: "untrusted",
        "x-wasalx-tenant-id": "untrusted",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  safety(response);
  assert.equal(response.status, status);
  if (status !== 303) {
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("set-cookie"), null);
    const result = await response.json();
    assert.deepEqual(Object.keys(result), ["code"]);
    assert.match(
      result.code,
      /^(VALIDATION_ERROR|UNAUTHENTICATED|FORBIDDEN|CONFLICT|SERVICE_UNAVAILABLE|REAUTHENTICATION_REQUIRED)$/u,
    );
    return result.code;
  }
  assert.equal(await response.text(), "");
  return response.headers;
}
const pair = (header) => header.split(";")[0];
async function finish(
  cookie,
  query = "state=" + state + "&code=synthetic-code",
  url = portal + "callback",
  method = "GET",
) {
  const response = await GET(
    new Request(url + "?" + query, { method, headers: { cookie } }),
  );
  safety(response);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/app?view=connections");
  assert.equal(await response.text(), "");
  return response.headers.getSetCookie();
}
function checkPost(operation, body, token = session.accessToken) {
  assert.equal(calls.length, 1);
  const { url, init } = calls.pop();
  assert.equal(url, control + "/v1" + path + operation);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.headers.get("authorization"), "Bearer " + token);
  assert.equal(init.headers.get("x-wasalx-tenant-id"), session.tenantId);
  for (const name of ["cookie", "referer", "x-wasalx-csrf"])
    assert.equal(init.headers.get(name), null);
  assert.deepEqual(JSON.parse(init.body), body);
}

test("the same login can return after token refresh, including a Slack denial", async () => {
  const headers = await start();
  assert.equal(headers.get("location"), authorization());
  checkPost("start", target);
  const cookie = headers.get("set-cookie");
  const hash = createHash("sha256").update(state).digest("base64url");
  const name = "__Host-wasalx_slack_oauth_" + hash;
  assert.ok(cookie.startsWith(name + "="));
  assert.match(
    cookie,
    /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/u,
  );
  const data = await unsealPortalValue(pair(cookie).split("=")[1]);
  assert.deepEqual(data.target, target);
  assert.equal(data.state, hash);
  for (const raw of [
    state,
    login,
    session.userId,
    session.tenantId,
    session.accessToken,
    session.oidcBinding.sid,
  ])
    assert.ok(!JSON.stringify(data).includes(raw));
  globalThis.slackSessions.set(login, { ...session, accessToken: "refreshed" });
  for (const callback of [
    { state, code: "synthetic-code" },
    { state, error: "access_denied" },
  ]) {
    upstream = () =>
      callback.error
        ? Response.json({ message: "private" }, { status: 400 })
        : created({ status: "pending" });
    const cleared = await finish(
      sessionCookie + "; " + pair(cookie),
      new URLSearchParams(callback),
    );
    assert.deepEqual(cleared, [
      name + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
    ]);
    checkPost("callback", { ...target, callback }, "refreshed");
  }
});

const id = JSON.stringify(target.connectionId);
for (const [name, body] of [
  [
    "conflicting versions",
    `{"connectionId":${id},"expectedVersion":2,"expectedVersion":3}`,
  ],
  [
    "escaped connection ID alias",
    `{"connectionId":"40000000-0000-4000-8000-000000000004","connection\\u0049d":${id},"expectedVersion":3}`,
  ],
  [
    "identical versions",
    `{"expected\\u0056ersion":3,"connectionId":${id},"expectedVersion":3}`,
  ],
]) {
  test(`start rejects ${name} before contacting Control`, async () => {
    assert.equal(await start(400, body), "VALIDATION_ERROR");
    assert.deepEqual(calls, []);
  });
}

test("start accepts reordered and singly escaped target keys", async () => {
  for (const body of [
    `{ "expectedVersion" : 3, "connectionId" : ${id} }`,
    `{"connection\\u0049d":${id},"expected\\u0056ersion":3}`,
  ]) {
    const headers = await start(303, body);
    assert.equal(headers.get("location"), authorization());
    assert.ok(headers.has("set-cookie"));
    checkPost("start", target);
  }
});

test("start requires exact target, secure origin, CSRF, current workspace and write permission", async () => {
  for (const patch of [
    { connectionId: "invalid" },
    { expectedVersion: 0 },
    { expectedVersion: "3" },
    { expectedVersion: 1.1 },
    { expectedVersion: Number.MAX_SAFE_INTEGER },
    { tenantId: "other" },
    { actorId: "other" },
    { provider: "slack" },
    { redirectUri: origin },
    { clientSecret: "private" },
    { state },
  ])
    await start(400, { ...target, ...patch });
  for (const body of [null, [], "{", " ".repeat(1024) + JSON.stringify(target)])
    await start(400, body);
  await start(400, target, {}, portal + "start?next=elsewhere");
  for (const patch of [
    { origin: control },
    { "x-wasalx-csrf": "" },
    { "content-type": "text/plain" },
  ])
    await start(403, target, patch);
  await start(401, target, { "x-wasalx-shell-tenant-id": "different" });
  await start(401, target, { cookie: "" });
  await start(401, target, { cookie: sessionCookie + "; " + sessionCookie });
  await start(403, target, {}, control + "/api" + path + "start");
  globalThis.slackSessions.set(login, { ...session, role: "agent" });
  await start(403);
  process.env.PORTAL_DATA_BACKEND = "fixture";
  await start(503);
  process.env.PORTAL_COOKIE_SECURE = "false";
  await start(403);
  assert.deepEqual(calls, []);
});

test("only a strict 201 and the pinned Slack app navigation shape can set a cookie", async () => {
  const valid = authorization();
  for (const authorizationUrl of [
    valid.replace("https:", "http:"),
    valid.replace("slack.com", "slack.com.example.test"),
    valid.replace("slack.com", "user@slack.com"),
    valid.replace("authorize", "extra/../authorize"),
    valid.replace("authorize", "other"),
    valid + "#",
    valid + "#fragment",
    valid.replace("portal.example.test", "other.example.test"),
    valid.replace("callback", "other"),
    valid.replace(state, "short"),
    valid.replace("scope=", "next="),
    valid + "&state=" + state,
    valid + "&redirect_uri=" + portal + "callback",
    valid + "&client_secret=private",
    valid + "&team=T123&team=T234",
  ]) {
    upstream = () => created({ authorizationUrl });
    await start(502);
    checkPost("start", target);
  }
  for (upstream of [
    () => created({ authorizationUrl: valid, secret: "private" }),
    () => Response.json({ authorizationUrl: valid }),
    () => {
      throw new Error("private");
    },
  ]) {
    await start(502);
    checkPost("start", target);
  }
  upstream = () =>
    Response.json(
      { message: "private", code: "REAUTHENTICATION_REQUIRED" },
      { status: 403 },
    );
  assert.equal(await start(403), "REAUTHENTICATION_REQUIRED");
  checkPost("start", target);
});

test("changed login, issuer, actor, permissions, workspace or return origin cannot complete", async () => {
  const cookie = pair((await start()).get("set-cookie"));
  checkPost("start", target);
  const jar = sessionCookie + "; " + cookie;
  const other = "K".repeat(43);
  globalThis.slackSessions.set(other, session);
  await finish(jar.replace(login, other));
  await finish(jar + "; " + sessionCookie);
  await finish(jar, undefined, control + "/api" + path + "callback");
  await finish(jar, undefined, portal + "other");
  await finish(jar, undefined, undefined, "HEAD");
  for (const patch of [
    { role: "agent" },
    { userId: "different" },
    { tenantId: "different" },
    { subject: "different" },
    { oidcBinding: undefined },
    ...["issuer", "clientId", "sid"].map((key) => ({
      oidcBinding: { ...session.oidcBinding, [key]: "different" },
    })),
  ]) {
    globalThis.slackSessions.set(login, { ...session, ...patch });
    assert.equal((await finish(jar)).length, 1);
  }
  assert.deepEqual(calls, []);
});

test("ambiguous callbacks cannot select a cookie or forward attacker parameters", async () => {
  const cookie = pair((await start()).get("set-cookie"));
  checkPost("start", target);
  const jar = sessionCookie + "; " + cookie;
  for (const query of [
    "code=x",
    "state=bad",
    "state=" + state + "&state=" + state + "&code=x",
  ])
    assert.deepEqual(await finish(jar, query), []);
  for (const tail of [
    "code=a&code=b",
    "code=x&error=access_denied",
    "code=",
    "code=%00",
    "error=access_denied&error=access_denied",
    "error=untrusted",
    "next=elsewhere",
    "code=x&tenantId=other",
    "code=" + "x".repeat(2049),
  ])
    assert.equal((await finish(jar, "state=" + state + "&" + tail)).length, 1);
  assert.deepEqual(await finish(jar + "; " + cookie), []);
  assert.deepEqual(await finish(sessionCookie), []);
  assert.deepEqual(calls, []);
});

test("only canonical, unexpired, purpose-bound seals carrying the selected digest are admitted", async (t) => {
  const cookie = pair((await start()).get("set-cookie"));
  checkPost("start", target);
  const [name, value] = cookie.split("=");
  const data = await unsealPortalValue(value);
  const prefix = sessionCookie + "; " + name + "=";
  for (const patch of [
    { purpose: "other" },
    { state: "Q".repeat(43) },
    { createdAt: Date.now() + 1 },
    { target: { ...target, expectedVersion: 0 } },
  ])
    await finish(prefix + (await sealPortalValue({ ...data, ...patch })));
  await finish(prefix + value + "=");
  await finish(prefix + value.slice(1));
  t.mock.timers.tick(600_000);
  await finish(prefix + value);
  assert.deepEqual(calls, []);
});

test("parallel attempts evict the oldest and clear only the selected target", async (t) => {
  const cookies = [];
  for (const letter of "ABCDE") {
    const selected = letter.repeat(43);
    const body = { ...target, expectedVersion: cookies.length + 1 };
    upstream = () =>
      created({ authorizationUrl: authorization(selected) + "&team=T1" });
    const headers = await start(303, body, {
      cookie: [sessionCookie, ...cookies].join("; "),
    });
    checkPost("start", body);
    const set = headers.getSetCookie();
    if (letter === "E") {
      assert.equal(set.length, 2);
      assert.equal(set[0].split("=")[0], cookies[0].split("=")[0]);
      assert.match(set[0], /Max-Age=0$/u);
    } else assert.equal(set.length, 1);
    cookies.push(pair(set.at(-1)));
    t.mock.timers.tick(1);
  }
  const jar = [sessionCookie, ...cookies.slice(1)].join("; ");
  await start(502, target, { cookie: jar });
  checkPost("start", target);
  const callback = { state: "C".repeat(43), code: "ok" };
  upstream = () => created({ status: "pending" });
  const cleared = await finish(jar, new URLSearchParams(callback));
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].split("=")[0], cookies[2].split("=")[0]);
  checkPost("callback", { ...target, expectedVersion: 3, callback });
});

test("only an exact pending receipt with HTTP 201 is accepted internally", async () => {
  const cookie = sessionCookie + "; " + pair((await start()).get("set-cookie"));
  checkPost("start", target);
  const callback = { state, code: "synthetic-code" };
  const request = new Request(
    portal + "callback?" + new URLSearchParams(callback),
    {
      headers: { cookie },
    },
  );
  upstream = () => created({ status: "pending" });
  assert.deepEqual(await slackReturn(request, new Response()), {
    status: "pending",
  });
  checkPost("callback", { ...target, callback });
  for (upstream of [
    () => Response.json({ status: "pending" }),
    () => created({ status: "pending", token: "private" }),
    () => created({ status: "active" }),
  ]) {
    await assert.rejects(slackReturn(request, new Response()));
    checkPost("callback", { ...target, callback });
  }
});

test("lost, malformed and denied callback replies never leak or retry", async () => {
  const jar = sessionCookie + "; " + pair((await start()).get("set-cookie"));
  checkPost("start", target);
  for (upstream of [
    () => Response.json({ status: "pending" }),
    () => created({ status: "pending", token: "private" }),
    () => created({ status: "active" }),
    () => Response.json({ message: "private" }, { status: 403 }),
    () => {
      throw new Error("private");
    },
  ]) {
    assert.equal((await finish(jar)).length, 1);
    checkPost("callback", {
      ...target,
      callback: { state, code: "synthetic-code" },
    });
  }
});
