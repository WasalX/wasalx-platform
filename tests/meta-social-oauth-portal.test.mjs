import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test, { after, beforeEach } from "node:test";
import { loadMetaSocialApps } from "../packages/core/dist/meta-social-apps.js";
import { metaSocialModes } from "../packages/core/dist/meta-social-setup.js";
import { MetaSocialOAuthClient } from "../services/control-api/dist/meta-social-oauth.client.js";
import {
  completeMetaSocialOAuth,
  metaSocialOAuthContext,
} from "../services/control-api/dist/meta-social-oauth-callback.js";
import {
  sealPortalValue,
  unsealPortalValue,
  sessionCookieName,
} from "../lib/portal-session.ts";
import {
  OIDC_TRANSACTION_MAX_AGE_SECONDS as ttl,
  OIDC_TRANSACTION_MAX_COOKIES as limit,
} from "../lib/oidc-transaction-cookies.ts";

// Use the real auth, encryption, registration and OAuth URL builder. Replace
// Redis only. Portal consumes the TS sources of the NodeNext core package.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./portal-session-store.ts")
      return {
        url: "data:text/javascript,export const loadStoredPortalSession = async id => globalThis.socialSessions.get(id)",
        shortCircuit: true,
      };
    if (
      context.parentURL?.includes("/packages/core/src/") &&
      specifier.endsWith(".js")
    )
      return next(specifier.replace(/\.js$/u, ".ts"), context);
    return next(specifier, context);
  },
});
after(() => hooks.deregister());
const {
  startMetaSocialPortalOAuth: start,
  completeMetaSocialPortalOAuth: complete,
} = await import("../lib/meta-social-oauth.server.ts");

const apps = loadMetaSocialApps(
  new URL("./fixtures/meta-social-apps.json", import.meta.url),
);
const actor = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  userId: "30000000-0000-4000-8000-000000000003",
};
const admin = {
  ...actor,
  role: "tenant_admin",
  csrfToken: "synthetic-csrf",
  accessToken: "synthetic-access",
  displayName: "Synthetic Operator",
  email: "synthetic@example.invalid",
};
const login = "L".repeat(43);
const other = "O".repeat(43);
const state = "S".repeat(43);
const code = "synthetic+code=value/";
const pageId = "23456789123456701";
const accountId = "17840000000000001";
const selections = {
  direct: { ...metaSocialModes.direct, accountId },
  linked: { ...metaSocialModes.linked, accountId, pageId },
  messenger: { ...metaSocialModes.messenger, accountId: pageId },
};
const staged = {
  connectionId: "20000000-0000-4000-8000-000000000002",
  expectedVersion: 7,
};
const input = { ...staged, selection: selections.linked };
const { portalOrigin: origin, callbackPath: path } = apps.registration(
  input.selection,
);
const now = 1800000000000;
const failure = "/app?view=connections&social=failed";
const success = "/app?view=connections&social=connected";
const session = (id = login) => sessionCookieName() + "=" + id;
const callback = new URLSearchParams({ state, code }).toString();

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const env = {
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_PUBLIC_ORIGIN: origin,
    PORTAL_COOKIE_SECURE: "true",
    PORTAL_SESSION_SECRET: "synthetic-cookie-key-not-a-real-secret",
  };
  const previous = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  globalThis.socialSessions = new Map([
    [login, admin],
    [other, admin],
  ]);
  t.after(() => {
    delete globalThis.socialSessions;
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
});

function context(selection) {
  return metaSocialOAuthContext(
    apps,
    {
      ...staged,
      actorId: actor.userId,
      tenantId: actor.tenantId,
      provider: selection.provider,
    },
    selection,
  );
}

function authorization(selection, challenge = state) {
  return new MetaSocialOAuthClient(context(selection), {}).authorizationUrl(
    challenge,
  );
}

function post(body = input, headers = {}, query = "") {
  return new Request(origin + "/start" + query, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "x-wasalx-csrf": admin.csrfToken,
      cookie: session(),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function privacy(response) {
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
}

async function begin(
  selection = input.selection,
  challenge = state,
  cookies = [],
) {
  const calls = [];
  const url = authorization(selection, challenge);
  const body = { ...staged, selection };
  const response = await start(
    post(body, { cookie: [session(), ...cookies].join("; ") }),
    async (...args) => {
      calls.push(args);
      return url;
    },
  );
  assert.deepEqual(calls, [[actor, body]]);
  privacy(response);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authorizeUrl: url });
  const evicted = response.headers.getSetCookie();
  const issued = evicted.pop();
  const pair = issued.split(";")[0];
  const [name, value] = pair.split("=");
  assert.match(name, /^__Host-wasalx_meta_social_[A-Za-z0-9_-]{43}$/u);
  assert.equal(
    issued,
    pair + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + ttl,
  );
  return { pair, name, value, evicted };
}

async function finish(
  cookie,
  fn,
  {
    query = callback,
    location = failure,
    target = origin + path,
    method = "GET",
    clear,
  } = {},
) {
  const response = await complete(
    new Request(target + "?" + query, { method, headers: { cookie } }),
    fn,
  );
  privacy(response);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), location);
  assert.equal(await response.text(), "");
  assert.deepEqual(
    response.headers.getSetCookie(),
    clear
      ? [clear + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0"]
      : [],
  );
}

for (const [mode, selection] of Object.entries(selections)) {
  test(
    mode +
      " recovers only the authenticated selection and stage, with no bearer data in the envelope",
    async () => {
      const { pair, name, value, evicted } = await begin(selection);
      assert.deepEqual(evicted, []);
      const data = await unsealPortalValue(value);
      const { callbackPath } = apps.registration(selection);
      assert.deepEqual(data, {
        purpose: "meta-social-portal-v1",
        stateDigest: name.slice(-43),
        loginDigest: createHash("sha256")
          .update(
            JSON.stringify([
              "meta-social-portal-v1",
              origin,
              login,
              actor.tenantId,
              actor.userId,
            ]),
          )
          .digest("base64url"),
        createdAt: now,
        callbackDigest: createHash("sha256")
          .update(callbackPath)
          .digest("base64url"),
        setup: { ...staged, selection },
      });
      assert.equal(
        data.stateDigest,
        createHash("sha256").update(state).digest("base64url"),
      );
      for (const marker of [
        state,
        login,
        code,
        actor.tenantId,
        actor.userId,
        admin.email,
        admin.displayName,
        admin.csrfToken,
        admin.accessToken,
        process.env.PORTAL_SESSION_SECRET,
      ])
        assert.ok(!(pair + JSON.stringify(data)).includes(marker));
      assert.ok(!pair.includes(selection.accountId));
      const calls = [];
      await finish(
        session() + "; " + pair,
        async (principal, recovered, params) => {
          calls.push([principal, recovered, [...params]]);
        },
        { target: origin + callbackPath, location: success, clear: name },
      );
      assert.deepEqual(calls, [
        [
          actor,
          { ...staged, selection },
          [
            ["state", state],
            ["code", code],
          ],
        ],
      ]);
    },
  );
}

test("start rejects untrusted actors, methods, CSRF, bodies and extra setup authority before issue", async () => {
  let calls = 0;
  async function reject(request) {
    const response = await start(request, async () => {
      calls++;
      return authorization(input.selection);
    });
    privacy(response);
    assert.ok(response.status >= 400);
    assert.deepEqual(await response.json(), {
      code: "META_SOCIAL_UNAVAILABLE",
    });
    assert.equal(response.headers.has("set-cookie"), false);
  }
  for (const headers of [
    { cookie: "" },
    { cookie: session() + "; " + session(other) },
    { origin: "https://other.invalid" },
    { "x-wasalx-csrf": "wrong" },
    { "content-type": "text/plain" },
    { "x-wasalx-shell-tenant-id": "other" },
  ])
    await reject(post(input, headers));
  await reject(
    new Request(origin + "/start", { headers: { cookie: session() } }),
  );
  await reject(post(input, {}, "?returnTo=https://other.invalid"));
  for (const body of [
    "{",
    {},
    { ...input, connectionId: "bad" },
    { ...input, expectedVersion: 0 },
    { ...input, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...input, tenantId: actor.tenantId },
    { ...input, selection: { ...input.selection, appId: "12345678" } },
    { ...input, selection: { ...input.selection, pageId: undefined } },
    { ...input, selection: { ...selections.messenger, pageId } },
    { ...input, selection: { ...selections.direct, accountId: "0123456" } },
  ])
    await reject(post(body));
  globalThis.socialSessions.set(login, { ...admin, role: "agent" });
  await reject(post());
  globalThis.socialSessions.set(login, admin);
  process.env.PORTAL_COOKIE_SECURE = "false";
  await reject(post());
  process.env.PORTAL_COOKIE_SECURE = "true";
  process.env.PORTAL_DATA_BACKEND = "fixture";
  await reject(post());
  assert.equal(calls, 0);
});

test("a start cannot reflect arbitrary URLs, malformed state, scopes, redirect targets or diagnostics", async () => {
  const good = authorization(input.selection);
  for (const value of [
    good.replace("www.facebook.com", "www.facebook.com.other.invalid"),
    good.replace("https:", "http:"),
    good.replace("/dialog/", "/other/"),
    good.replace("v25.0", "v25"),
    good.replace(state, "short"),
    good + "&state=" + state,
    good.replace("portal.example.invalid", "other.invalid"),
    good.replace("callback", "callback%3Fextra"),
    good.replace("scope=", "scope=extra%2C"),
    good + "#fragment",
    good + "&access_token=private",
    authorization(selections.direct),
    authorization(selections.messenger),
    null,
  ]) {
    const response = await start(post(), async () => {
      if (!value) throw new Error(good + admin.accessToken);
      return value;
    });
    privacy(response);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      code: "META_SOCIAL_UNAVAILABLE",
    });
    assert.equal(response.headers.has("set-cookie"), false);
  }
});

test("a changed login, principal, authorization, host or callback path never reaches completion", async () => {
  const { pair, name } = await begin();
  const calls = [];
  const fail = async (...args) => {
    calls.push(args);
  };
  for (const cookie of [
    session(other),
    session() + "; " + session(other),
    "",
    session("Z".repeat(43)),
  ])
    await finish(cookie + "; " + pair, fail, { clear: name });
  const jar = session() + "; " + pair;
  for (const target of [origin + path + "/", "https://other.invalid" + path])
    await finish(jar, fail, { target, clear: name });
  for (const changes of [
    { tenantId: actor.userId },
    { userId: actor.tenantId },
    { role: "agent" },
  ]) {
    globalThis.socialSessions.set(login, { ...admin, ...changes });
    await finish(jar, fail, { clear: name });
  }
  assert.deepEqual(calls, []);
});

test("state and transaction must each be unique, authentic, live and bound to one another", async (t) => {
  const { pair, name, value } = await begin();
  const jar = session() + "; " + pair;
  const calls = [];
  const fail = async (...args) => {
    calls.push(args);
  };
  for (const query of [
    "",
    "code=only",
    "state=short",
    "state=" + other,
    callback + "&state=" + state,
    callback + "&%73tate=" + other,
  ])
    await finish(jar, fail, { query });
  await finish(jar, fail, { method: "POST" });
  await finish(session(), fail);
  await finish(jar + "; " + pair, fail);
  const data = await unsealPortalValue(value);
  for (const invalid of [
    "invalid",
    value + "=",
    (value[0] === "A" ? "B" : "A") + value.slice(1),
    (await begin(input.selection, other)).value,
    await sealPortalValue({ ...data, purpose: "other" }),
    await sealPortalValue({ ...data, setup: { ...input, expectedVersion: 0 } }),
    await sealPortalValue({ ...data, createdAt: now + 1 }),
    await sealPortalValue({ ...data, token: admin.accessToken }),
  ])
    await finish(session() + "; " + name + "=" + invalid, fail, {
      clear: name,
    });
  t.mock.timers.tick(ttl * 1000);
  await finish(jar, fail, { clear: name });
  assert.deepEqual(calls, []);
});

test("retain the newest transactions and clear only the matching cookie on a return", async (t) => {
  const cookies = [];
  for (let i = 0; i <= limit; i++) {
    const challenge = String.fromCharCode(65 + i).repeat(43);
    const item = await begin(
      input.selection,
      challenge,
      cookies.map((c) => c.pair),
    );
    assert.deepEqual(
      item.evicted,
      i === limit
        ? [
            cookies.shift().name +
              "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
          ]
        : [],
    );
    cookies.push({ ...item, challenge });
    t.mock.timers.tick(1);
  }
  const selected = cookies[1];
  await finish(
    [session(), ...cookies.map((c) => c.pair)].join("; "),
    async () => {},
    {
      query: callback.replace(state, selected.challenge),
      location: success,
      clear: selected.name,
    },
  );
});

test("denials, duplicate codes and mixed fields reach real single-use consumption unchanged", async () => {
  const { pair, name } = await begin();
  const jar = session() + "; " + pair;
  for (const fields of [
    "error=access_denied&error_description=private",
    "code=one&code=two",
    "code=ok&error=denied",
    "code=ok&accountId=1234567",
    "code=",
    "",
  ]) {
    const query = "state=" + state + "&" + fields;
    const forwarded = [],
      consumed = [],
      reserved = [];
    await finish(
      jar,
      async (principal, recovered, params) => {
        forwarded.push([principal, recovered, [...params]]);
        return completeMetaSocialOAuth(context(recovered.selection), params, {
          async consume(attempt) {
            consumed.push(attempt);
            return now + ttl * 1000;
          },
          async reserve(attempt) {
            reserved.push(attempt);
            return null;
          },
        });
      },
      { query, clear: name },
    );
    assert.deepEqual(forwarded, [
      [actor, input, [...new URLSearchParams(query)]],
    ]);
    assert.equal(consumed.length, 1);
    assert.equal(consumed[0].pageId, pageId);
    assert.deepEqual(reserved, []);
  }
});

test("only control can reject a replay and its diagnostics stay private", async () => {
  const { pair, name } = await begin();
  let calls = 0;
  const upstream = async () => {
    if (++calls > 1) throw new Error(callback + admin.accessToken);
  };
  await finish(session() + "; " + pair, upstream, {
    location: success,
    clear: name,
  });
  await finish(session() + "; " + pair, upstream, { clear: name });
  assert.equal(calls, 2);
});
