import {
  deepStrictEqual as eq,
  ok,
  notEqual,
  rejects,
  throws,
} from "node:assert";
import test, { beforeEach } from "node:test";
import {
  MetaSocialOAuthClient,
  MetaSocialOAuthError,
} from "../services/control-api/dist/meta-social-oauth.client.js";
import { isMetaCredentialSecretReference as owned } from "../services/control-api/dist/connection-secret-reference.js";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";

const nativeFetch = globalThis.fetch;
const tenantId = "10000000-0000-4000-8000-000000000001";
const connectionId = "20000000-0000-4000-8000-000000000002";
const appId = "12345678912345601";
const pageId = "23456789123456701";
const other = "345678912";
const igId = "17840000000000001";
const scoped = "25900000000000003";
const now = 1800000000;
const state = "synthetic-opaque-challenge-only";
const code = "synthetic-code+=/value";
const secret = "synthetic-app-secret";
const short = "synthetic-short-token";
const user = "synthetic-long-user-token";
const page = "synthetic-page-token";
const refreshed = "synthetic-refreshed-token";
const marker = "synthetic-private-provider-detail";
const direct = {
  tenantId,
  connectionId,
  appId,
  graphVersion: "v24.0",
  portalOrigin: "https://portal.example.invalid",
  callbackPath: "/oauth/meta/callback",
  provider: "instagram",
  authMode: "INSTAGRAM_LOGIN",
};
const linked = { ...direct, authMode: "PAGE_OAUTH" };
const messenger = { ...linked, provider: "messenger" };
const redirect_uri = direct.portalOrigin + direct.callbackPath;
const params = { client_id: appId, client_secret: secret };
const igScopes =
  "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments";
const linkedScopes =
  "pages_show_list,pages_manage_metadata,pages_read_engagement,instagram_basic,instagram_manage_messages,instagram_manage_comments";
const msgScopes = "pages_show_list,pages_manage_metadata,pages_messaging";
const fb = "https://graph.facebook.com/v24.0";
const ig = "https://graph.instagram.com";
const igMe = { id: scoped, user_id: igId };
const grant = { access_token: short, user_id: scoped, permissions: igScopes };
const long = { access_token: user, token_type: "bearer", expires_in: 5183944 };
const pageRow = {
  id: pageId,
  access_token: page,
  tasks: ["MESSAGING", "MODERATE"],
  instagram_business_account: { id: igId },
};
const select = { accountId: igId };
const data = (...rows) => ({ data: rows });
const apps = (...subscribed_fields) => data({ id: appId, subscribed_fields });
const target = (scope, id) => [{ scope, target_ids: [id] }];
function flow(scope = linkedScopes) {
  const scopes = scope.split(",");
  const proof = { is_valid: true, app_id: appId, expires_at: 0 };
  const pageProof = { ...proof, type: "PAGE", profile_id: pageId };
  return [
    { access_token: short },
    { access_token: user },
    { data: { ...proof, type: "USER", scopes, expires_at: now + 1000 } },
    data(pageRow),
    { data: { ...pageProof, scopes: scopes.slice(1) } },
    { id: pageId, instagram_business_account: { id: igId } },
  ];
}

// Serialize numeric IDs as exact JSON literals even outside the JS safe range.
const numeric = (row) =>
  new Response(JSON.stringify(row).replace(/"(\d{16,})"/gu, "$1"));
const unavailable = async () => {
  throw Error(marker + secret + user);
};
const calls = [],
  replies = [],
  writes = new Map(),
  reads = [];
function client(cfg = direct, options = {}) {
  return new MetaSocialOAuthClient(cfg, {
    appSecret: async () => secret,
    storeMetaCredential: async (ref, value) => writes.set(ref, value),
    resolveToken: async (ref) => {
      reads.push(ref);
      return writes.get(ref)?.accessToken;
    },
    ...options,
  });
}
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  calls.length = replies.length = reads.length = 0;
  writes.clear();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (next === nativeFetch) return nativeFetch(url, init);
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  });
});
function requests() {
  return calls.map(({ url, init }) => {
    const { method, headers, signal, body, redirect, cache, dispatcher } = init;
    eq(
      [redirect, cache, headers.accept],
      ["error", "no-store", "application/json"],
    );
    ok(signal instanceof AbortSignal && dispatcher);
    const query = Object.fromEntries(url.searchParams);
    eq(url.searchParams.size, Object.keys(query).length);
    return [
      method,
      url.origin + url.pathname,
      query,
      headers.authorization,
      body && Object.fromEntries(body),
    ];
  });
}
const get = (url, query, token) => [
  "GET",
  url,
  query,
  token && "Bearer " + token,
  undefined,
];
const post = (url, token, subscribed_fields) => [
  "POST",
  url,
  {},
  "Bearer " + token,
  { subscribed_fields },
];
const igIdentity = (token) =>
  get(ig + "/v24.0/me", { fields: "id,user_id" }, token);
const debug = (input_token) =>
  get(fb + "/debug_token", { input_token }, appId + "|" + secret);
function safe(value) {
  const text = String(value) + value?.stack + JSON.stringify(value);
  const secrets = [secret, code, state, marker, short, user, page, refreshed];
  for (const sensitive of secrets) ok(!text.includes(sensitive));
}
function failure(reason) {
  return (error) => {
    ok(error instanceof MetaSocialOAuthError);
    eq(error.reason, reason);
    eq(error.cause, undefined);
    safe(error);
    return true;
  };
}
const fail = (promise, reason) => rejects(promise, failure(reason));
async function denied(api, selection, reason, ...responses) {
  replies.push(...responses);
  await fail(api.exchange(code, selection), reason);
  eq([writes.size, replies.length], [0, 0]);
}
function stored(binding, accessToken) {
  safe(binding);
  const ref = binding.secretReference;
  ok(owned(ref, tenantId, connectionId));
  eq(writes.get(ref), { accessToken });
}

test("authorization pins endpoint, callback, code, scope and state", () => {
  const login = "https://www.facebook.com/v24.0/dialog/oauth";
  for (const [cfg, endpoint, scope] of [
    [direct, "https://www.instagram.com/oauth/authorize", igScopes],
    [linked, login, linkedScopes],
    [messenger, login, msgScopes],
  ]) {
    const url = new URL(client(cfg).authorizationUrl(state));
    eq(url.origin + url.pathname + url.hash, endpoint);
    eq(Object.fromEntries(url.searchParams), {
      client_id: appId,
      redirect_uri,
      response_type: "code",
      scope,
      state,
    });
  }
  eq(calls.length, 0);
});

test("reject invalid mode, owner, callback and authorization inputs before I/O", async () => {
  for (const patch of [
    { portalOrigin: "https://portal.example.invalid@evil.invalid" },
    { portalOrigin: "http://portal.invalid" },
    { portalOrigin: "https://portal.invalid/?next=evil" },
    { callbackPath: "//evil.invalid" },
    { callbackPath: "/x/../evil" },
    { callbackPath: "/callback#hash" },
    { callbackPath: "/%2f%2fevil" },
    { tenantId: "../bad" },
    { connectionId: "other/connection" },
    { appId: "12345?other" },
    { graphVersion: "v24.0/../oauth" },
    { provider: "messenger" },
    { authMode: "OAUTH2" },
  ])
    throws(() => client({ ...direct, ...patch }), failure("CONFIG"));
  for (const invalid of ["", 25, "x".repeat(4097), "bad\nvalue"]) {
    throws(() => client().authorizationUrl(invalid), failure("INPUT"));
    await fail(client().exchange(invalid), "INPUT");
  }
  await fail(client().exchange(code, { pageId }), "INPUT");
  await fail(client(linked).exchange(code, { pageId: "../me" }), "ACCOUNT");
  eq(calls.length, 0);
});

test("Instagram verifies both IDs, long token, exact request and owned reference", async () => {
  replies.push(
    numeric(data(grant)),
    long,
    numeric(data({ ...igMe, username: marker })),
  );
  const b = await client().exchange(code, select);
  const body = {
    ...params,
    redirect_uri,
    grant_type: "authorization_code",
    code,
  };
  const exchange = {
    grant_type: "ig_exchange_token",
    access_token: short,
    client_secret: secret,
  };
  eq(requests(), [
    [
      "POST",
      "https://api.instagram.com/oauth/access_token",
      {},
      undefined,
      body,
    ],
    get(ig + "/access_token", exchange),
    igIdentity(user),
  ]);
  ok(calls[0].init.body instanceof FormData);
  stored(b, user);
  eq(writes.size, 1);
  eq(b, {
    provider: "instagram",
    authMode: "INSTAGRAM_LOGIN",
    appId,
    ...select,
    scopes: igScopes.split(","),
    secretReference: b.secretReference,
    issuedAt: now,
    expiresAt: now + long.expires_in,
  });
});

test("Instagram rejects missing grants, ambiguous records, expiry and identity mismatches", async () => {
  const reject = (reason, ...rows) => denied(client(), select, reason, ...rows);
  await reject("SCOPE", {
    ...grant,
    permissions: igScopes.split(",").slice(0, 2),
  });
  await reject("SCOPE", data(grant, grant));
  await reject("CREDENTIAL", { ...grant, access_token: user + "\r\n" });
  for (const expires_in of ["600", 0])
    await reject("CREDENTIAL", grant, { ...long, expires_in });
  for (const row of [
    { ...igMe, id: other },
    { ...igMe, user_id: other },
    { id: scoped },
    data(igMe, igMe),
    { ...igMe, ...data(igMe) },
    numeric(data({ ...igMe, id: "25900000000000004" })),
    numeric(data({ ...igMe, user_id: "17840000000000000" })),
  ])
    await reject("ACCOUNT", grant, long, row);
});

test("Page OAuth verifies user, explicit selection, Page and live Instagram link", async () => {
  const rows = flow();
  const first = { ...pageRow, id: other, name: marker, access_token: marker };
  const after = "opaque==";
  const paging = { next: "https://evil.invalid/?token=x", cursors: { after } };
  const grant = rows[4].data;
  grant.data_access_expires_at = now + 900;
  grant.granular_scopes = target("instagram_basic", igId);
  rows.splice(3, 0, { ...data(first), paging });
  replies.push(...rows.map(numeric));
  const selectPage = async (ids) => {
    eq(ids, [other, pageId]);
    return pageId;
  };
  const b = await client(linked).exchange(code, { ...select, selectPage });
  const fields = "id,access_token,tasks,instagram_business_account";
  const token = fb + "/oauth/access_token";
  const accounts = fb + "/me/accounts";
  const exchange = {
    ...params,
    grant_type: "fb_exchange_token",
    fb_exchange_token: short,
  };
  eq(requests(), [
    get(token, { ...params, redirect_uri, code }),
    get(token, exchange),
    debug(user),
    get(accounts, { limit: "100", fields }, user),
    get(accounts, { limit: "100", fields, after }, user),
    debug(page),
    get(fb + "/me", { fields: "id,instagram_business_account" }, page),
  ]);
  stored(b, page);
  eq(writes.size, 1);
  eq([b.pageId, b.accountId, b.expiresAt], [pageId, igId, now + 900]);
  eq(b.scopes, linkedScopes.split(","));
});

test("never guess a Page, follow cursors outside Graph or trust a foreign choice", async () => {
  const multiple = data(pageRow, { ...pageRow, id: other });
  const one = data(pageRow);
  const start = flow().slice(0, 3);
  const missing = "PAGE_SELECTION_REQUIRED";
  const paging = { next: "https://evil.invalid" };
  for (const [reason, accounts, choice] of [
    [missing, multiple],
    [missing, multiple, { selectPage: unavailable }],
    ["ACCOUNT", multiple, { selectPage: async () => "55555555" }],
    ["ACCOUNT", one, { pageId: other }],
    ["ACCOUNT", one, { accountId: other }],
    ["PROVIDER", data(pageRow, pageRow), { pageId }],
    ["PROVIDER", { ...one, paging }],
    ["ACCOUNT", data()],
    ["SCOPE", data({ ...pageRow, tasks: ["MESSAGING"] })],
    ["ACCOUNT", data({ ...pageRow, instagram_business_account: null })],
  ])
    await denied(client(linked), choice, reason, ...start, accounts);
});

test("reject wrong app, expired, mismatched and insufficient Page grants", async () => {
  const limited = flow();
  limited[2].data.granular_scopes = target("pages_show_list", other);
  const api = client(linked);
  await denied(api, { pageId }, "SCOPE", ...limited.slice(0, 4));
  const wrong = "12345678912345600";
  for (const [reason, index, patch] of [
    ["CREDENTIAL", 2, { is_valid: false }],
    ["SCOPE", 2, { scopes: ["pages_show_list"] }],
    ["CREDENTIAL", 2, { app_id: wrong }],
    ["CREDENTIAL", 4, { type: "USER" }],
    ["CREDENTIAL", 4, { app_id: other }],
    ["CREDENTIAL", 4, { app_id: wrong }],
    ["CREDENTIAL", 4, { expires_at: now }],
    ["CREDENTIAL", 4, { data_access_expires_at: now - 1 }],
    ["ACCOUNT", 4, { profile_id: other }],
    ["ACCOUNT", 4, { profile_id: "23456789123456700" }],
    ["SCOPE", 4, { scopes: ["pages_messaging"] }],
    ["SCOPE", 4, { granular_scopes: target("instagram_basic", other) }],
    [
      "SCOPE",
      4,
      { granular_scopes: target("instagram_basic", "17840000000000000") },
    ],
    ["ACCOUNT", 5, { id: other }],
    ["ACCOUNT", 5, { instagram_business_account: { id: other } }],
  ]) {
    const rows = flow().slice(0, index + 1);
    Object.assign(rows[index].data ?? rows[index], patch);
    await denied(api, { pageId }, reason, ...rows.map(numeric));
  }
});
const edge = fb + "/" + pageId + "/subscribed_apps";
test("Messenger verifies app subscription, preserves fields and never refreshes a Page token", async () => {
  const api = client(messenger);
  const rows = flow(msgScopes);
  rows[3].data.push({ ...pageRow, id: other });
  rows[4].data.granular_scopes = target("pages_messaging", pageId);
  replies.push(...rows.map(numeric));
  const b = await api.exchange(code, { pageId });
  eq([b.accountId, b.pageId, b.expiresAt], [pageId, pageId, null]);
  eq(b.scopes, msgScopes.split(","));
  stored(b, page);
  eq(requests()[3][2].fields, "id,access_token,tasks");
  eq(requests()[5], get(fb + "/me", { fields: "id" }, page));
  await fail(api.refresh(b), "REFRESH");
  const fields =
    "messages,messaging_postbacks,message_deliveries,message_reads";
  const required = fields.split(",");
  const proof = rows.slice(4);
  replies.push(...proof, data({ id: other, subscribed_fields: required }));
  eq(await api.health(b), { subscribed: false, expiresAt: null });
  replies.push(...proof, apps("feed", "messages"), { success: true });
  eq(await api.subscribe(b), { subscribed: true, expiresAt: null });
  eq(requests().slice(-2), [
    get(edge, { limit: "100" }, page),
    post(edge, page, "feed," + fields),
  ]);
  replies.push(...proof, apps(...required));
  eq((await api.subscribe(b)).subscribed, true);
  eq(requests().filter(([method]) => method === "POST").length, 1);
});

test("Page-linked subscriptions recheck identity and reject failed writes", async () => {
  const api = client(linked);
  const rows = flow();
  const changed = { id: pageId, instagram_business_account: { id: other } };
  replies.push(...rows, rows[4], changed);
  const b = await api.exchange(code);
  await fail(api.subscribe(b), "ACCOUNT");
  eq(calls.length, 8);
  replies.push(...rows.slice(4), data(), { success: false });
  await fail(api.subscribe(b), "SUBSCRIPTION");
  eq(requests().at(-1), post(edge, page, "messages,messaging_postbacks"));
});

test("Instagram subscription, expiry, refresh age, account and secret rotation", async (t) => {
  const api = client();
  const me = data(igMe);
  replies.push(grant, long, igMe, me, data(), { success: true });
  const b = await api.exchange(code);
  eq((await api.subscribe(b)).subscribed, true);
  const url = ig + "/v24.0/" + igId + "/subscribed_apps";
  const fields = "messages,messaging_postbacks,messaging_seen,comments";
  eq(requests().at(-1), post(url, user, fields));
  await fail(api.refresh(b), "REFRESH");
  t.mock.timers.tick(86400000);
  const rotation = { ...long, access_token: refreshed };
  replies.push(me, rotation, { ...igMe, user_id: other });
  await fail(api.refresh(b), "ACCOUNT");
  eq(writes.size, 1);
  replies.push(me, rotation, me);
  const next = await api.refresh(b);
  const params = { grant_type: "ig_refresh_token", access_token: user };
  eq(requests().slice(-2), [
    get(ig + "/refresh_access_token", params),
    igIdentity(refreshed),
  ]);
  notEqual(b.secretReference, next.secretReference);
  eq(next.expiresAt, now + 86400 + long.expires_in);
  stored(next, refreshed);
  t.mock.timers.tick(long.expires_in * 1000);
  await fail(api.refresh(next), "CREDENTIAL");
  eq(reads.length, 3);
});

test("foreign bindings and malformed IDs never reach resolver", async () => {
  replies.push(grant, long, igMe);
  const b = await client().exchange(code);
  for (const patch of [
    { tenantId: connectionId },
    { connectionId: tenantId },
    { appId: other },
    { authMode: "PAGE_OAUTH" },
  ]) {
    await fail(client({ ...direct, ...patch }).health(b), "CREDENTIAL");
  }
  await fail(client().health({ ...b, accountId: "../../bad" }), "ACCOUNT");
  eq(reads, []);
  eq(calls.length, 3);
});

test("redact transport failures and never replay a code exchange", async () => {
  const leaked = [secret, code, marker, user].join(" ");
  const stream = new ReadableStream({ start: (c) => c.error(Error(leaked)) });
  for (const [cfg, response] of [
    [direct, Error(leaked)],
    [messenger, Error(leaked)],
    [linked, new Response(leaked, { status: 503 })],
    [direct, Response.redirect("https://evil.invalid")],
    [direct, new Response(stream)],
    [direct, new Response(leaked)],
    [linked, { error: { message: leaked } }],
    [linked, new Response("x".repeat(1024 * 1024 + 1))],
  ]) {
    const before = calls.length;
    await denied(client(cfg), {}, "PROVIDER", response);
    eq(calls.length, before + 1);
  }
});

// Exercise native fetch for the operation under test. Keep the surrounding
// identity and grant checks on the same synthetic fixtures as above.
function wire(t, endpoint, status, result, method = "GET") {
  const { origin, pathname } = new URL(endpoint);
  const mock = mockPoolDispatcher(t, "meta-graph", origin);
  mock.reply((path) => path.split("?")[0] === pathname, status, result, method);
  return () => {
    const paths = mock.calls.map(([verb, path]) => [verb, path.split("?")[0]]);
    eq(paths, [[method, pathname]]);
  };
}

for (const status of [200, 421]) {
  for (const [cfg, step, endpoint, method] of [
    [direct, 0, "https://api.instagram.com/oauth/access_token", "POST"],
    [direct, 1, ig + "/access_token", "GET"],
    [messenger, 0, fb + "/oauth/access_token", "GET"],
    [messenger, 1, fb + "/oauth/access_token", "GET"],
  ]) {
    const stage = step === 0 ? "code" : "long token";
    test(`native fetch exchanges ${cfg.provider} ${stage} once on HTTP ${status}`, async (t) => {
      const rows = cfg === direct ? [grant, long, igMe] : flow(msgScopes);
      const once = wire(t, endpoint, status, rows[step], method);
      rows[step] = nativeFetch;
      replies.push(...rows);
      const exchange = client(cfg).exchange(code);
      if (status === 421) {
        await fail(exchange, "PROVIDER");
        eq(writes.size, 0);
      } else stored(await exchange, cfg === direct ? user : page);
      once();
    });
  }

  test(`native fetch refreshes Instagram once on HTTP ${status}`, async (t) => {
    const api = client();
    replies.push(grant, long, igMe);
    const binding = await api.exchange(code);
    t.mock.timers.tick(86400000);
    const once = wire(t, ig + "/refresh_access_token", status, {
      ...long,
      access_token: refreshed,
    });
    replies.push(igMe, nativeFetch, igMe);
    const refresh = api.refresh(binding);
    if (status === 421) {
      await fail(refresh, "PROVIDER");
      eq(writes.size, 1);
    } else stored(await refresh, refreshed);
    once();
  });

  test(`native fetch subscribes Messenger once on HTTP ${status}`, async (t) => {
    const api = client(messenger);
    const rows = flow(msgScopes);
    replies.push(...rows);
    const binding = await api.exchange(code);
    const once = wire(t, edge, status, { success: true }, "POST");
    replies.push(...rows.slice(4), data(), nativeFetch);
    const subscribe = api.subscribe(binding);
    if (status === 421) await fail(subscribe, "PROVIDER");
    else eq(await subscribe, { subscribed: true, expiresAt: null });
    once();
  });
}

test("redact failures from secret resolution and storage", async () => {
  const api = client(direct, { appSecret: unavailable });
  await fail(api.exchange(code), "CREDENTIAL");
  eq(calls.length, 0);
  const writer = client(direct, { storeMetaCredential: unavailable });
  await denied(writer, {}, "CREDENTIAL", grant, long, igMe);
  eq(calls.length, 3);
});
