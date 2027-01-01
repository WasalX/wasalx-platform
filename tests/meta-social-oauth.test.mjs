import assert from "node:assert/strict";
import test from "node:test";
import { MetaSocialOAuthClient, MetaSocialOAuthError } from "../services/control-api/dist/meta-social-oauth.client.js";
import { isMetaCredentialSecretReference } from "../services/control-api/dist/connection-secret-reference.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const connectionId = "20000000-0000-4000-8000-000000000002";
const appId = "123456789";
const pageId = "234567891";
const other = "345678912";
const igId = "17840000000000001";
const appScoped = "25900000000000003";
const now = 1800000000;
const state = "synthetic-opaque-challenge-only";
const code = "synthetic-code+=/value";
const secret = "synthetic-app-secret";
const short = "synthetic-short-token";
const user = "synthetic-long-user-token";
const page = "synthetic-page-token";
const refreshed = "synthetic-refreshed-token";
const marker = "synthetic-private-provider-detail";
const config = {
  tenantId, connectionId, appId, graphVersion: "v24.0",
  portalOrigin: "https://portal.example.invalid", callbackPath: "/oauth/meta/callback",
  provider: "instagram", authMode: "INSTAGRAM_LOGIN",
};
const linked = { ...config, authMode: "PAGE_OAUTH" };
const messenger = { ...linked, provider: "messenger" };
const redirect = config.portalOrigin + config.callbackPath;
const igScopes = ["instagram_business_basic", "instagram_business_manage_messages", "instagram_business_manage_comments"];
const linkedScopes = ["pages_show_list", "pages_manage_metadata", "pages_read_engagement",
  "instagram_basic", "instagram_manage_messages", "instagram_manage_comments"];
const messengerScopes = ["pages_show_list", "pages_manage_metadata", "pages_messaging"];
const fb = "https://graph.facebook.com/v24.0";
const ig = "https://graph.instagram.com";
const igMe = { id: appScoped, user_id: igId };
const igGrant = { access_token: short, user_id: appScoped, permissions: igScopes.join(",") };
const igLong = { access_token: user, token_type: "bearer", expires_in: 5183944 };
const fbApp = `${appId}|${secret}`;
const pageRow = { id: pageId, access_token: page, tasks: ["MESSAGING", "MODERATE"], instagram_business_account: { id: igId } };

function harness(t, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const replies = [], calls = [], writes = [], reads = [];
  const secrets = {
    appSecret: async () => secret,
    storeMetaCredential: async (reference, value) => { writes.push({ reference, value }); },
    resolveToken: async reference => {
      reads.push(reference);
      return writes.find(entry => entry.reference === reference)?.value.accessToken;
    },
    ...options,
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  });
  return { client: cfg => new MetaSocialOAuthClient(cfg, secrets), calls, replies, writes, reads };
}

function requests(calls) {
  return calls.map(({ url, init }) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
    assert.ok(init.dispatcher);
    assert.equal(init.headers.accept, "application/json");
    const query = Object.fromEntries(url.searchParams);
    assert.equal(url.searchParams.size, Object.keys(query).length);
    return [init.method, url.origin + url.pathname, query,
      init.headers.authorization, init.body && Object.fromEntries(init.body)];
  });
}

function safe(value) {
  const serialized = [String(value), value?.stack, JSON.stringify(value)].join(" ");
  for (const sensitive of [secret, code, state, marker, short, user, page, refreshed]) {
    assert.equal(serialized.includes(sensitive), false);
  }
}

function failure(reason) {
  return error => {
    assert.ok(error instanceof MetaSocialOAuthError);
    assert.equal(error.reason, reason);
    assert.equal(error.cause, undefined);
    safe(error);
    return true;
  };
}

function debug(type, scopes, extra = {}) {
  return { data: { type, is_valid: true, app_id: appId, scopes, expires_at: 0, ...extra } };
}

function pageFlow(scopes = linkedScopes) {
  return [
    { access_token: short }, { access_token: user },
    debug("USER", scopes, { expires_at: now + 1000 }),
    { data: [pageRow] },
    debug("PAGE", scopes.slice(1), { profile_id: pageId }),
    { id: pageId, instagram_business_account: { id: igId } },
  ];
}

test("authorization uses the pinned provider, callback and exact permissions for each mode", t => {
  const { client, calls } = harness(t);
  for (const [cfg, endpoint, scopes] of [
    [config, "https://www.instagram.com/oauth/authorize", igScopes],
    [linked, "https://www.facebook.com/v24.0/dialog/oauth", linkedScopes],
    [messenger, "https://www.facebook.com/v24.0/dialog/oauth", messengerScopes],
  ]) {
    const url = new URL(client(cfg).authorizationUrl(state));
    assert.equal(url.origin + url.pathname, endpoint);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_id: appId, redirect_uri: redirect, response_type: "code", scope: scopes.join(","), state,
    });
    assert.equal(url.hash, "");
  }
  assert.equal(calls.length, 0);
});

test("reject unsafe origins, paths, unsupported pairs, invalid owners, codes and state before I/O", async t => {
  const { client, calls } = harness(t);
  for (const patch of [
    { portalOrigin: "https://portal.example.invalid@evil.invalid" }, { portalOrigin: "http://portal.invalid" },
    { portalOrigin: "https://portal.invalid/?next=evil" }, { callbackPath: "//evil.invalid" },
    { callbackPath: "/x/../evil" }, { callbackPath: "/callback#hash" }, { callbackPath: "/%2f%2fevil" },
    { tenantId: "../bad" }, { connectionId: "other/connection" }, { appId: "12345?other" },
    { graphVersion: "v24.0/../oauth" }, { provider: "messenger" }, { authMode: "OAUTH2" },
  ]) assert.throws(() => client({ ...config, ...patch }), failure("CONFIG"));
  for (const invalid of ["", 25, "x".repeat(4097), "bad\nvalue"]) {
    assert.throws(() => client(config).authorizationUrl(invalid), failure("INPUT"));
    await assert.rejects(client(config).exchange(invalid), failure("INPUT"));
  }
  await assert.rejects(client(config).exchange(code, { pageId }), failure("INPUT"));
  await assert.rejects(client(linked).exchange(code, { pageId: "../me" }), failure("ACCOUNT"));
  assert.equal(calls.length, 0);
});

test("Instagram Login exchanges multipart code and separates app-scoped identity from webhook ID without numeric loss", async t => {
  const { client, replies, writes, calls } = harness(t);
  replies.push(new Response(JSON.stringify({ data: [igGrant] }).replace(`"${appScoped}"`, appScoped)),
    igLong, { ...igMe, username: marker });
  const binding = await client(config).exchange(code, { accountId: igId });
  assert.deepEqual(requests(calls), [
    ["POST", "https://api.instagram.com/oauth/access_token", {}, undefined, {
      client_id: appId, client_secret: secret, redirect_uri: redirect, grant_type: "authorization_code", code,
    }],
    ["GET", ig + "/access_token", { grant_type: "ig_exchange_token", access_token: short, client_secret: secret }, undefined, undefined],
    ["GET", ig + "/v24.0/me", { fields: "id,user_id" }, "Bearer " + user, undefined],
  ]);
  assert.ok(calls[0].init.body instanceof FormData);
  assert.deepEqual(writes, [{ reference: binding.secretReference, value: { accessToken: user } }]);
  assert.ok(isMetaCredentialSecretReference(binding.secretReference, tenantId, connectionId));
  assert.deepEqual(binding, {
    provider: "instagram", authMode: "INSTAGRAM_LOGIN", appId, accountId: igId,
    scopes: igScopes, secretReference: binding.secretReference, issuedAt: now, expiresAt: now + igLong.expires_in,
  });
  safe(binding);
});

test("Instagram rejects missing grants, ambiguous tokens, bad expiry and mismatched account proofs", async t => {
  const { client, replies, writes } = harness(t);
  for (const [reason, ...flow] of [
    ["SCOPE", { ...igGrant, permissions: igScopes.slice(0, 2) }],
    ["SCOPE", { data: [igGrant, igGrant] }],
    ["CREDENTIAL", { ...igGrant, access_token: user + "\r\n" }],
    ["CREDENTIAL", igGrant, { ...igLong, expires_in: "600" }],
    ["CREDENTIAL", igGrant, { ...igLong, expires_in: 0 }],
    ["ACCOUNT", igGrant, igLong, { ...igMe, id: other }],
    ["ACCOUNT", igGrant, igLong, { ...igMe, user_id: other }],
    ["ACCOUNT", igGrant, igLong, { id: appScoped }],
  ]) {
    replies.push(...flow);
    await assert.rejects(client(config).exchange(code, { accountId: igId }), failure(reason));
    assert.equal(replies.length, 0);
  }
  assert.deepEqual(writes, []);
});

test("Page-linked Instagram verifies long-lived user and selected Page grants, pagination and live link", async t => {
  const { client, replies, writes, calls } = harness(t);
  replies.push(...pageFlow());
  replies.splice(3, 0, { data: [{ ...pageRow, id: other, name: marker, access_token: marker }],
    paging: { next: "https://evil.invalid/?token=x", cursors: { after: "opaque==" } } });
  replies[5].data.data_access_expires_at = now + 900;
  replies[5].data.granular_scopes = [{ scope: "instagram_basic", target_ids: [igId] }];
  let choices;
  const binding = await client(linked).exchange(code, { accountId: igId, selectPage: async ids => { choices = ids; return pageId; } });
  assert.deepEqual(choices, [other, pageId]);
  const fields = "id,access_token,tasks,instagram_business_account";
  assert.deepEqual(requests(calls), [
    ["GET", fb + "/oauth/access_token", { client_id: appId, client_secret: secret, redirect_uri: redirect, code }, undefined, undefined],
    ["GET", fb + "/oauth/access_token", { client_id: appId, client_secret: secret, grant_type: "fb_exchange_token", fb_exchange_token: short }, undefined, undefined],
    ["GET", fb + "/debug_token", { input_token: user }, "Bearer " + fbApp, undefined],
    ["GET", fb + "/me/accounts", { limit: "100", fields }, "Bearer " + user, undefined],
    ["GET", fb + "/me/accounts", { limit: "100", fields, after: "opaque==" }, "Bearer " + user, undefined],
    ["GET", fb + "/debug_token", { input_token: page }, "Bearer " + fbApp, undefined],
    ["GET", fb + "/me", { fields: "id,instagram_business_account" }, "Bearer " + page, undefined],
  ]);
  assert.deepEqual(writes, [{ reference: binding.secretReference, value: { accessToken: page } }]);
  assert.equal(binding.pageId, pageId);
  assert.equal(binding.accountId, igId);
  assert.equal(binding.expiresAt, now + 900);
  assert.deepEqual(binding.scopes, linkedScopes);
  safe(binding);
});

test("never guess a Page or trust a foreign selection, duplicate ID or malformed cursor", async t => {
  const { client, replies, writes } = harness(t);
  const multiple = { data: [pageRow, { ...pageRow, id: other }] };
  for (const [reason, accounts, selection] of [
    ["PAGE_SELECTION_REQUIRED", multiple, {}],
    ["PAGE_SELECTION_REQUIRED", multiple, { selectPage: async () => { throw Error(marker); } }],
    ["ACCOUNT", multiple, { selectPage: async () => "55555555" }],
    ["ACCOUNT", { data: [pageRow] }, { pageId: other }],
    ["PROVIDER", { data: [pageRow, pageRow] }, { pageId }],
    ["PROVIDER", { data: [pageRow], paging: { next: "https://evil.invalid" } }, {}],
    ["ACCOUNT", { data: [] }, {}],
    ["SCOPE", { data: [{ ...pageRow, tasks: ["MESSAGING"] }] }, {}],
    ["ACCOUNT", { data: [{ ...pageRow, instagram_business_account: null }] }, {}],
    ["ACCOUNT", { data: [pageRow] }, { accountId: other }],
  ]) {
    replies.push(...pageFlow().slice(0, 3), accounts);
    await assert.rejects(client(linked).exchange(code, selection), failure(reason));
    assert.equal(replies.length, 0);
  }
  assert.deepEqual(writes, []);
});

test("reject mismatched, expired, wrong-app or insufficiently scoped Page and user tokens before storage", async t => {
  const { client, replies, writes } = harness(t);
  const limited = pageFlow();
  limited[2].data.granular_scopes = [{ scope: "pages_show_list", target_ids: [other] }];
  replies.push(...limited.slice(0, 4));
  await assert.rejects(client(linked).exchange(code, { pageId }), failure("SCOPE"));
  assert.equal(replies.length, 0);
  for (const [reason, index, patch] of [
    ["CREDENTIAL", 2, { is_valid: false }], ["SCOPE", 2, { scopes: linkedScopes.slice(1) }],
    ["CREDENTIAL", 4, { type: "USER" }], ["CREDENTIAL", 4, { app_id: other }],
    ["CREDENTIAL", 4, { expires_at: now }], ["CREDENTIAL", 4, { data_access_expires_at: now - 1 }],
    ["ACCOUNT", 4, { profile_id: other }], ["SCOPE", 4, { scopes: ["pages_messaging"] }],
    ["SCOPE", 4, { granular_scopes: [{ scope: "instagram_basic", target_ids: [other] }] }],
    ["ACCOUNT", 5, { id: other }], ["ACCOUNT", 5, { instagram_business_account: { id: other } }],
  ]) {
    const flow = pageFlow();
    Object.assign(flow[index].data ?? flow[index], patch);
    replies.push(...flow.slice(0, index + 1));
    await assert.rejects(client(linked).exchange(code, { pageId }), failure(reason));
    assert.equal(replies.length, 0);
  }
  assert.deepEqual(writes, []);
});

test("Messenger uses Page identity, preserves existing fields, verifies app subscription and never refreshes Page tokens", async t => {
  const { client, replies, calls, writes } = harness(t);
  const api = client(messenger);
  const flow = pageFlow(messengerScopes);
  flow[3].data.push({ ...pageRow, id: other });
  replies.push(...flow);
  const binding = await api.exchange(code, { pageId });
  assert.equal(binding.accountId, pageId);
  assert.equal(binding.pageId, pageId);
  assert.equal(binding.expiresAt, null);
  assert.deepEqual(binding.scopes, messengerScopes);
  assert.equal(writes[0].value.accessToken, page);
  const initial = requests(calls);
  assert.equal(initial[3][2].fields, "id,access_token,tasks");
  assert.deepEqual(initial[5], ["GET", fb + "/me", { fields: "id" }, "Bearer " + page, undefined]);
  await assert.rejects(api.refresh(binding), failure("REFRESH"));
  const required = ["messages", "messaging_postbacks", "message_deliveries", "message_reads"];
  replies.push(...flow.slice(4), { data: [{ id: other, subscribed_fields: required }] });
  assert.deepEqual(await api.health(binding), { subscribed: false, expiresAt: null });
  replies.push(...flow.slice(4), { data: [{ id: appId, subscribed_fields: ["feed", "messages"] }] }, { success: true });
  assert.deepEqual(await api.subscribe(binding), { subscribed: true, expiresAt: null });
  const edge = fb + "/" + pageId + "/subscribed_apps";
  assert.deepEqual(requests(calls.slice(-2)), [
    ["GET", edge, { limit: "100" }, "Bearer " + page, undefined],
    ["POST", edge, {}, "Bearer " + page, { subscribed_fields: ["feed", ...required].join(",") }],
  ]);
  replies.push(...flow.slice(4), { data: [{ id: appId, subscribed_fields: required }] });
  assert.equal((await api.subscribe(binding)).subscribed, true);
  assert.equal(calls.filter(call => call.init.method === "POST").length, 1);
});

test("Page-linked subscription targets the Page and refuses a changed link before mutation", async t => {
  const { client, replies, calls } = harness(t);
  const api = client(linked);
  const flow = pageFlow();
  replies.push(...flow, flow[4], { id: pageId, instagram_business_account: { id: other } });
  const binding = await api.exchange(code);
  await assert.rejects(api.subscribe(binding), failure("ACCOUNT"));
  assert.equal(calls.length, 8);
  replies.push(...flow.slice(4), { data: [] }, { success: false });
  await assert.rejects(api.subscribe(binding), failure("SUBSCRIPTION"));
  assert.deepEqual(requests(calls).at(-1), ["POST", fb + "/" + pageId + "/subscribed_apps", {},
    "Bearer " + page, { subscribed_fields: "messages,messaging_postbacks" }]);
});

test("Instagram subscription, expiry, refresh age, re-verification and owned credential rotation", async t => {
  const { client, replies, calls, writes, reads } = harness(t);
  const api = client(config);
  replies.push(igGrant, igLong, igMe, igMe, { data: [] }, { success: true });
  const binding = await api.exchange(code);
  assert.equal((await api.subscribe(binding)).subscribed, true);
  assert.deepEqual(requests(calls).at(-1), ["POST", ig + "/v24.0/" + igId + "/subscribed_apps", {},
    "Bearer " + user, { subscribed_fields: "messages,messaging_postbacks,messaging_seen,comments" }]);
  await assert.rejects(api.refresh(binding), failure("REFRESH"));
  t.mock.timers.tick(86400000);
  const long = { ...igLong, access_token: refreshed };
  replies.push(igMe, long, { ...igMe, user_id: other });
  await assert.rejects(api.refresh(binding), failure("ACCOUNT"));
  assert.equal(writes.length, 1);
  replies.push(igMe, long, igMe);
  const next = await api.refresh(binding);
  assert.deepEqual(requests(calls.slice(-2)), [
    ["GET", ig + "/refresh_access_token", { grant_type: "ig_refresh_token", access_token: user }, undefined, undefined],
    ["GET", ig + "/v24.0/me", { fields: "id,user_id" }, "Bearer " + refreshed, undefined],
  ]);
  assert.notEqual(binding.secretReference, next.secretReference);
  assert.equal(next.expiresAt, now + 86400 + long.expires_in);
  assert.deepEqual(writes.at(-1), { reference: next.secretReference, value: { accessToken: refreshed } });
  safe(next);
  t.mock.timers.tick(long.expires_in * 1000);
  await assert.rejects(api.refresh(next), failure("CREDENTIAL"));
  assert.equal(reads.length, 3);
});

test("foreign bindings, references or malformed IDs never reach the resolver", async t => {
  const { client, replies, calls, reads } = harness(t);
  replies.push(igGrant, igLong, igMe);
  const binding = await client(config).exchange(code);
  for (const patch of [{ tenantId: connectionId }, { connectionId: tenantId }, { appId: other }, { authMode: "PAGE_OAUTH" }]) {
    await assert.rejects(client({ ...config, ...patch }).health(binding), failure("CREDENTIAL"));
  }
  await assert.rejects(client(config).health({ ...binding, accountId: "../../bad" }), failure("ACCOUNT"));
  assert.deepEqual(reads, []);
  assert.equal(calls.length, 3);
});

test("provider failures stay redacted and never replay a single-use exchange", async t => {
  const { client, replies, calls, writes } = harness(t);
  const leaked = [secret, code, marker, user].join(" ");
  const stream = new ReadableStream({ start(controller) { controller.error(Error(leaked)); } });
  for (const [cfg, response] of [
    [config, Error(leaked)], [messenger, Error(leaked)], [linked, new Response(leaked, { status: 503 })],
    [config, Response.redirect("https://evil.invalid")], [config, new Response(stream)],
    [config, new Response(leaked)], [linked, { error: { message: leaked } }],
    [linked, new Response("x".repeat(1024 * 1024 + 1))],
  ]) {
    const before = calls.length;
    replies.push(response);
    await assert.rejects(client(cfg).exchange(code), failure("PROVIDER"));
    assert.equal(calls.length, before + 1);
  }
  assert.deepEqual(writes, []);
});

test("failed secret resolution and storage do not expose underlying exception details", async t => {
  const unavailable = async () => { throw Error(marker + secret + user); };
  const { client, replies, calls } = harness(t, { storeMetaCredential: unavailable });
  await assert.rejects(new MetaSocialOAuthClient(config, { appSecret: unavailable }).exchange(code), failure("CREDENTIAL"));
  assert.equal(calls.length, 0);
  replies.push(igGrant, igLong, igMe);
  await assert.rejects(client(config).exchange(code), failure("CREDENTIAL"));
  assert.equal(calls.length, 3);
});
