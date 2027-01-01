import assert from "node:assert/strict";
import test from "node:test";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import { createTikTokBusinessOAuth } from "../services/connector-worker/dist/packages/connectors/src/tiktok/oauth.js";

const context = {
  tenantId: "tenant-a",
  connectionId: "connection-a",
  actorId: "actor-a",
};
const redirectUri = "https://portal.example.test/callback/";
const scope =
  "message.list.manage,user.account.type,message.list.read,message.list.send";
const authorizationUrl =
  "https://www.tiktok.com/v2/auth/authorize?" +
  new URLSearchParams({
    client_key: "dashboard-key",
    scope,
    response_type: "code",
    redirect_uri: redirectUri,
  });
const api = "https://business-api.tiktok.com/open_api/v1.3/";
const start = Date.UTC(2026, 0, 1);
const nonce = "synthetic-opaque-state-value-for-test-1";
const callback = () =>
  new URLSearchParams({ state: nonce, code: "synthetic-code" });

function fixture() {
  const app = {
    approved: true,
    appId: "app-a",
    revisionId: "revision-a",
    authorizationUrl,
    businessId: null,
  };
  const token = {
    access_token: "synthetic-access",
    refresh_token: "synthetic-rotated",
    token_type: "Bearer",
    open_id: "subject-a",
    expires_in: 86400,
    refresh_token_expires_in: 28484364,
    scope,
  };
  const info = {
    app_id: "app-a",
    creator_id: "subject-a",
    scope: scope.split(",").reverse().join(","),
  };
  const profile = { has_advanced_access: true };
  const requests = [],
    grants = [],
    issued = [],
    resolutions = [];
  let pending;
  const lifecycle = {
    async loadApp(input) {
      return { ...input, ...app };
    },
    async issueState(binding, ttl) {
      issued.push({ binding, ttl });
      pending = { binding, expires: options.now() + ttl * 1000 };
      return nonce;
    },
    async consumeState(binding, state) {
      if (
        !pending ||
        pending.expires <= options.now() ||
        state !== nonce ||
        JSON.stringify(binding) !== JSON.stringify(pending.binding)
      )
        return false;
      pending = undefined;
      return true;
    },
    async credentials(binding, purpose) {
      resolutions.push({ binding, purpose });
      return {
        ...context,
        appId: app.appId,
        revisionId: app.revisionId,
        claimId: "claim-a",
        businessId: app.businessId,
        clientSecret: "synthetic-secret",
        refreshToken: purpose === "refresh" ? "synthetic-previous" : undefined,
      };
    },
    async allowsBusiness(account) {
      return account.businessId === "subject-a";
    },
    async acceptGrant(account, grant, claimId) {
      grants.push({ account, grant, claimId });
      return true;
    },
  };
  const options = {
    lifecycle,
    apiBaseUrl: api,
    redirectUri,
    now: () => start,
    async fetchImpl(url, init) {
      requests.push({ url: url.href, ...init });
      const data = [token, info, profile][requests.length - 1];
      return Response.json({ code: 0, message: "OK", data });
    },
  };
  const client = () => createTikTokBusinessOAuth(options);
  async function exchange() {
    const oauth = client();
    await oauth.begin(context);
    return oauth.complete(context, callback());
  }
  return {
    app,
    token,
    info,
    profile,
    requests,
    grants,
    issued,
    resolutions,
    lifecycle,
    options,
    client,
    exchange,
  };
}

test("only the dashboard link, opaque state and explicit reauthorization leave the server", async () => {
  const f = fixture();
  const link = new URL(await f.client().begin(context));
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    client_key: "dashboard-key",
    scope,
    response_type: "code",
    redirect_uri: redirectUri,
    state: nonce,
    disable_auto_auth: "1",
  });
  assert.equal(
    link.origin + link.pathname,
    "https://www.tiktok.com/v2/auth/authorize",
  );
  assert.deepEqual(f.issued, [
    {
      ttl: 600,
      binding: {
        ...context,
        provider: "tiktok",
        appId: "app-a",
        revisionId: "revision-a",
        authorizationUrl,
        businessId: null,
        redirectUri,
      },
    },
  ]);
  assert.deepEqual(f.resolutions, []);
  assert.deepEqual(f.requests, []);
});

test("code exchange uses Business Messaging token, permissions and minimal entitlement requests", async () => {
  const f = fixture();
  assert.deepEqual(await f.exchange(), { businessId: "subject-a" });
  assert.equal(f.requests.length, 3);
  for (const request of f.requests) {
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
    assert.doesNotMatch(request.url, /synthetic/u);
  }
  const [token, info, profile] = f.requests;
  assert.equal(token.url, api + "tt_user/oauth2/token/");
  assert.equal(info.url, api + "tt_user/token_info/get/");
  for (const request of [token, info]) {
    assert.equal(request.method, "POST");
    assert.deepEqual(request.headers, { "Content-Type": "application/json" });
  }
  assert.deepEqual(JSON.parse(token.body), {
    client_id: "app-a",
    client_secret: "synthetic-secret",
    grant_type: "authorization_code",
    auth_code: "synthetic-code",
    redirect_uri: redirectUri,
  });
  assert.deepEqual(JSON.parse(info.body), {
    app_id: "app-a",
    access_token: "synthetic-access",
  });
  assert.equal(profile.method, "GET");
  assert.deepEqual(profile.headers, { "Access-Token": "synthetic-access" });
  const url = new URL(profile.url);
  assert.equal(url.origin + url.pathname, api + "business/get/");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    business_id: "subject-a",
    fields: '["has_advanced_access"]',
  });
  assert.deepEqual(f.grants, [
    {
      account: { ...f.issued[0].binding, businessId: "subject-a" },
      claimId: "claim-a",
      grant: {
        accessToken: "synthetic-access",
        refreshToken: "synthetic-rotated",
        expiresAtMs: start + 86400000,
        refreshTokenExpiresAtMs: start + 28484364000,
        scope,
        hasAdvancedAccess: true,
      },
    },
  ]);
});

test("renewal rotates credentials for the same account and accepts Advanced Access", async () => {
  const f = fixture();
  f.app.businessId = "subject-a";
  assert.deepEqual(await f.client().refresh(context), {
    businessId: "subject-a",
  });
  assert.equal(f.requests[0].url, api + "tt_user/oauth2/refresh_token/");
  assert.deepEqual(JSON.parse(f.requests[0].body), {
    client_id: "app-a",
    client_secret: "synthetic-secret",
    grant_type: "refresh_token",
    refresh_token: "synthetic-previous",
  });
  assert.equal(f.requests.length, 3);
  assert.equal(f.grants[0].grant.refreshToken, "synthetic-rotated");
  assert.deepEqual(f.issued, []);
});

for (const status of [200, 421]) {
  for (const purpose of ["exchange", "refresh"]) {
    test(`native fetch dispatches TikTok OAuth ${purpose} once on HTTP ${status}`, async (t) => {
      const f = fixture();
      f.options.fetchImpl = undefined;
      const { calls, reply } = mockPoolDispatcher(
        t,
        "tiktok",
        new URL(api).origin,
      );
      const refresh = purpose === "refresh";
      if (refresh) f.app.businessId = f.token.open_id;
      const token = new URL(
        refresh ? "tt_user/oauth2/refresh_token/" : "tt_user/oauth2/token/",
        api,
      ).pathname;
      const info = new URL("tt_user/token_info/get/", api).pathname;
      const profile =
        new URL("business/get/", api).pathname +
        "?" +
        new URLSearchParams({
          business_id: f.token.open_id,
          fields: '["has_advanced_access"]',
        });
      reply(token, status, { code: 0, data: f.token });
      reply(info, 200, { code: 0, data: f.info });
      reply(profile, 200, { code: 0, data: f.profile }, "GET");
      const result = refresh ? f.client().refresh(context) : f.exchange();
      if (status === 421) {
        await assert.rejects(result, {
          message: `TikTok OAuth ${purpose} failed`,
        });
        assert.deepEqual(calls, [["POST", token]]);
        assert.equal(f.grants.length, 0);
      } else {
        assert.deepEqual(await result, { businessId: f.token.open_id });
        assert.deepEqual(calls, [
          ["POST", token],
          ["POST", info],
          ["GET", profile],
        ]);
        assert.equal(f.grants.length, 1);
      }
    });
  }
}

test("reject missing or untrusted API destinations before accessing credentials", () => {
  for (const base of [
    undefined,
    api.replace("https:", "http:"),
    api.replace(".com/", ".com.example.test/"),
    api.replace(".com/", ".com:8443/"),
    api.replace("business-api", "user@business-api"),
    api.replace("v1.3", "v1.2"),
    api.replace("open_api", "untrusted/../open_api"),
    api + "?key=synthetic",
    api + "#fragment",
  ]) {
    const f = fixture();
    f.options.apiBaseUrl = base;
    assert.throws(f.client, {
      message: "TikTok OAuth API configuration invalid",
    });
    assert.deepEqual(f.resolutions, []);
    assert.deepEqual(f.requests, []);
  }
});

test("deny unapproved apps, incorrect actor bindings and unsafe or inconsistent dashboard links before state issuance", async () => {
  for (const change of [
    { approved: undefined },
    { approved: false },
    { approved: "true" },
    { tenantId: "other" },
    { connectionId: "other" },
    { actorId: "other" },
    { businessId: "unapproved-account" },
    ...[
      authorizationUrl.replace("www.tiktok.com", "www.tiktok.com.example.test"),
      authorizationUrl.replace("www.tiktok.com", "user@www.tiktok.com"),
      authorizationUrl.replace("www.tiktok.com", "www.tiktok.com:8443"),
      authorizationUrl.replace("https:", "http:"),
      authorizationUrl.replace("authorize", "login"),
      authorizationUrl.replace("message.list.read", "video.list"),
      authorizationUrl.replace("portal.example.test", "elsewhere.example.test"),
      authorizationUrl + "&redirect_uri=other",
      authorizationUrl + "&state=synthetic-injected",
      authorizationUrl + "#fragment",
    ].map((authorizationUrl) => ({ authorizationUrl })),
  ]) {
    const f = fixture();
    Object.assign(f.app, change);
    await assert.rejects(
      f.client().begin(context),
      /approval or configuration failed/u,
    );
    assert.deepEqual(f.issued, []);
    assert.deepEqual(f.requests, []);
  }
  for (const redirect of [
    "http://example.test/",
    "https://example.test:443/",
    "https://example.test:8080/",
    "https://user@example.test/",
    "https://example.test/no-slash",
    "https://example.test/?x=/",
    "https://example.test/#x/",
    "https://example.test/" + "x".repeat(512) + "/",
  ]) {
    const f = fixture();
    f.options.redirectUri = redirect;
    f.app.authorizationUrl = authorizationUrl.replace(
      encodeURIComponent(redirectUri),
      encodeURIComponent(redirect),
    );
    await assert.rejects(f.client().begin(context), /configuration failed/u);
    assert.deepEqual(f.issued, []);
  }
});

test("state binds tenant, connection, actor, app, revision and subject, expires and admits only one concurrent callback", async () => {
  const f = fixture();
  const client = f.client();
  await client.begin(context);
  for (const key of Object.keys(context)) {
    await assert.rejects(
      client.complete({ ...context, [key]: "other" }, callback()),
      /callback failed/u,
    );
  }
  for (const key of ["appId", "revisionId", "businessId"]) {
    const original = f.app[key];
    f.app[key] = key === "businessId" ? "subject-a" : "other";
    await assert.rejects(
      client.complete(context, callback()),
      /callback failed/u,
    );
    f.app[key] = original;
  }
  f.app.approved = false;
  await assert.rejects(client.complete(context, callback()), /approval/u);
  f.app.approved = true;
  assert.deepEqual(f.resolutions, []);
  const results = await Promise.allSettled([
    client.complete(context, callback()),
    client.complete(context, callback()),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(f.resolutions.length, 1);
  assert.equal(f.grants.length, 1);
  const expired = fixture();
  await expired.client().begin(context);
  expired.options.now = () => start + 600000;
  await assert.rejects(
    expired.client().complete(context, callback()),
    /callback failed/u,
  );
  assert.deepEqual(expired.resolutions, []);
});

test("deny ambiguous or rejected callbacks and consume valid state even on denial", async () => {
  for (const suffix of [
    "",
    "&code=",
    "&code=x&code=y",
    "&code=x&error=synthetic-denial",
    "&auth_code=x",
    "&code=x&auth_code=y",
  ]) {
    const f = fixture();
    await f.client().begin(context);
    await assert.rejects(
      f
        .client()
        .complete(context, new URLSearchParams("state=" + nonce + suffix)),
      /callback failed/u,
    );
    await assert.rejects(
      f.client().complete(context, callback()),
      /callback failed/u,
    );
    assert.deepEqual(f.resolutions, []);
  }
  for (const query of [
    "code=x",
    "code=x&state=" + nonce + "&state=" + nonce,
    "code=x&state=" + nonce + "x",
  ]) {
    const f = fixture();
    await f.client().begin(context);
    await assert.rejects(
      f.client().complete(context, new URLSearchParams(query)),
      /callback failed/u,
    );
    assert.deepEqual(f.requests, []);
  }
});

test("deny unbound refresh, revoked region approval and mismatched credential scope before transport", async () => {
  const fresh = fixture();
  await assert.rejects(fresh.client().refresh(context), /refresh failed/u);
  assert.deepEqual(fresh.resolutions, []);
  for (const change of [
    { tenantId: "other" },
    { connectionId: "other" },
    { appId: "other" },
    { revisionId: "other" },
    { claimId: "" },
    { businessId: "other" },
    { refreshToken: "" },
    { clientSecret: "secret://unresolved" },
    { refreshToken: "secret://unresolved" },
  ]) {
    const f = fixture();
    f.app.businessId = "subject-a";
    const resolve = f.lifecycle.credentials;
    f.lifecycle.credentials = async (...args) => ({
      ...(await resolve(...args)),
      ...change,
    });
    await assert.rejects(f.client().refresh(context), /refresh failed/u);
    assert.deepEqual(f.requests, []);
  }
  const blocked = fixture();
  blocked.app.businessId = "subject-a";
  blocked.lifecycle.allowsBusiness = async () => false;
  await assert.rejects(blocked.client().refresh(context), /approval/u);
  assert.deepEqual(blocked.resolutions, []);
});

test("reject changed identity, insufficient grants, ineligible accounts and stale revisions", async () => {
  for (const [stage, change] of [
    ["token", { open_id: "other" }],
    ["token", { token_type: "basic" }],
    ["token", { refresh_token: "" }],
    ["token", { access_token: "secret://unresolved" }],
    ["token", { expires_in: 0 }],
    ["token", { refresh_token_expires_in: -1 }],
    ["token", { scope: scope + ",video.list" }],
    ["token", { scope: scope + ",message.list.read" }],
    ["info", { app_id: "other" }],
    ["info", { creator_id: "other" }],
    ...scope
      .split(",")
      .flatMap((item) =>
        ["token", "info"].map((stage) => [
          stage,
          { scope: scope.replace(item, item + ".other") },
        ]),
      ),
    ["profile", { is_business_account: true, has_advanced_access: false }],
    ["profile", { has_advanced_access: "true" }],
    ["profile", { has_advanced_access: undefined }],
  ]) {
    const f = fixture();
    Object.assign(f[stage], change);
    await assert.rejects(f.exchange(), /TikTok OAuth .* failed/u);
    assert.deepEqual(f.grants, []);
  }
  const mismatch = fixture();
  mismatch.app.businessId = "subject-a";
  mismatch.token.open_id = "other";
  await assert.rejects(mismatch.client().refresh(context), /identity/u);
  assert.equal(mismatch.requests.length, 1);
  assert.deepEqual(mismatch.grants, []);
  const stale = fixture();
  stale.lifecycle.acceptGrant = async () => false;
  await assert.rejects(stale.exchange(), /grant acceptance/u);
});

test("deny a grant that expires during identity checks or loses account approval", async () => {
  const f = fixture();
  f.token.expires_in = 1;
  f.options.now = () => start + (f.requests.length ? 1000 : 0);
  await assert.rejects(f.exchange(), /grant acceptance/u);
  assert.deepEqual(f.grants, []);

  const blocked = fixture();
  blocked.lifecycle.allowsBusiness = async () => false;
  await assert.rejects(blocked.exchange(), /identity/u);
  assert.equal(blocked.requests.length, 1);
  assert.deepEqual(blocked.grants, []);
});

test("transport and lifecycle failures are bounded, redacted and never replay a code", async () => {
  for (const fail of [
    () => {
      throw new Error("synthetic-secret");
    },
    () => new Response("synthetic-secret", { status: 429 }),
    () => Response.redirect("https://elsewhere.example.test/"),
    () => Response.json({ code: 40001, message: "synthetic-secret", data: {} }),
    () => new Response("synthetic-secret"),
    () => new Response(new Uint8Array([255])),
    () => new Response("x".repeat(65537)),
    () => new Response("{}", { headers: { "content-length": "65537" } }),
  ]) {
    const f = fixture();
    let attempts = 0;
    f.options.fetchImpl = async () => {
      attempts++;
      return fail();
    };
    await assert.rejects(f.exchange(), {
      message: "TikTok OAuth exchange failed",
    });
    await assert.rejects(
      f.client().complete(context, callback()),
      /callback failed/u,
    );
    assert.equal(attempts, 1);
    assert.deepEqual(f.grants, []);
  }
  for (const method of [
    "issueState",
    "consumeState",
    "loadApp",
    "credentials",
    "allowsBusiness",
    "acceptGrant",
  ]) {
    const f = fixture();
    f.lifecycle[method] = async () => {
      throw new Error("synthetic-secret");
    };
    await assert.rejects(f.exchange(), (error) => {
      assert.doesNotMatch(error.stack, /synthetic/u);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});
