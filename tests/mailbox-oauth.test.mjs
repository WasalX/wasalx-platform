import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { getSharedOutboundHttpPool } from "@wasalx/core/http-pool";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MockAgent } from "undici";
import {
  beginMailboxOAuth,
  completeMailboxOAuth,
  refreshMailboxOAuth,
} from "../services/control-api/dist/mailbox-oauth.js";

const google = {
  tenantId: "workspace",
  actorId: "administrator",
  mailboxId: "helpdesk",
  mailboxAddress: "support@example.test",
  redirectUri: "https://portal.example.test/mail/google",
  provider: "google_workspace",
  clientId: "app.apps.googleusercontent.com",
  accountId: "123456789123456789",
  directoryId: "example.test",
};
const microsoft = {
  ...google,
  redirectUri: "https://portal.example.test/mail/microsoft",
  provider: "microsoft_365",
  clientId: "11111111-2222-3333-4444-555555555555",
  accountId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  directoryId: "12345678-1234-1234-1234-123456789abc",
};
const googleIssuer = "https://accounts.google.com";
const authority = `https://login.microsoftonline.com/${microsoft.directoryId}`;
const exchange =
  "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";
const gmail = "https://mail.google.com/";
const issued = Date.UTC(2026, 4, 1);
const hash = (value) => createHash("sha256").update(value).digest("base64url");
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", use: "sig" };

async function start(scope = google, options = {}) {
  const calls = [];
  const grants = [];
  const consumptions = [];
  let pending;
  let secretReads = 0;
  let clock = issued;
  const deps = {
    now: () => clock,
    issue: async (record) => {
      pending = structuredClone(record);
    },
    // Deliberately return even a mismatched record to exercise defense in depth.
    consume: async (binding, digest) => {
      consumptions.push([binding, digest]);
      const result = pending;
      pending = null;
      return result;
    },
    clientSecret: async (binding) => {
      secretReads++;
      assert.deepEqual(binding, scope);
      return "synthetic-secret";
    },
    saveGrant: async (binding, grant) => {
      grants.push({ binding, grant });
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (init.method === "GET") {
        clock += options.verificationDelayMs ?? 0;
        return Response.json({ keys: [options.key ?? jwk] });
      }
      if (options.response) return options.response();
      const claims = {
        iss: scope === google ? googleIssuer : authority + "/v2.0",
        aud: scope.clientId,
        nonce: record.nonce,
        iat: issued / 1000,
        exp: issued / 1000 + 3600,
        email: scope.mailboxAddress,
        ...(scope === google
          ? {
              sub: scope.accountId,
              hd: scope.directoryId,
              email_verified: true,
              azp: scope.clientId,
              at_hash: createHash("sha256")
                .update("synthetic-access")
                .digest()
                .subarray(0, 16)
                .toString("base64url"),
            }
          : {
              sub: "pairwise",
              tid: scope.directoryId,
              oid: scope.accountId,
              ver: "2.0",
            }),
        ...options.claims,
      };
      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .sign(options.signer ?? privateKey);
      return Response.json({
        token_type: "Bearer",
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        expires_in: 3600,
        id_token: idToken,
        scope:
          scope === google
            ? "openid https://www.googleapis.com/auth/userinfo.email " + gmail
            : exchange,
        ...options.token,
      });
    },
  };
  const result = await beginMailboxOAuth(
    { ...scope, clientSecret: "must-not-persist" },
    deps,
  );
  assert.equal(result.status, "redirect");
  const record = pending;
  const url = new URL(result.url);
  const query = new URLSearchParams({
    state: url.searchParams.get("state"),
    code: "code+/=",
  });
  return {
    deps,
    url,
    record,
    query,
    calls,
    consumptions,
    grants,
    complete: (binding = scope) => completeMailboxOAuth(binding, query, deps),
    assertNoExchange() {
      assert.equal(secretReads, 0);
      assert.deepEqual(calls, []);
      assert.deepEqual(grants, []);
    },
  };
}

for (const scope of [google, microsoft]) {
  test(
    scope.provider +
      " requests only offline XOAUTH2 and identity scopes, then saves a verified grant once",
    async () => {
      const { url, record, calls, grants, complete, consumptions } =
        await start(scope);
      const params = url.searchParams;
      const state = params.get("state");
      assert.match(state, /^[A-Za-z0-9_-]{43}$/u);
      assert.match(record.verifier, /^[A-Za-z0-9_-]{43}$/u);
      assert.equal(new Set([state, record.nonce, record.verifier]).size, 3);
      assert.equal(record.stateDigest, hash(state));
      assert.equal(record.expiresAt, issued + 300000);
      assert.deepEqual(record.scope, scope);
      assert.equal(JSON.stringify(record).includes(state), false);
      assert.equal(
        url.origin + url.pathname,
        scope === google
          ? googleIssuer + "/o/oauth2/v2/auth"
          : authority + "/oauth2/v2.0/authorize",
      );
      assert.deepEqual(Object.fromEntries(params), {
        state,
        nonce: record.nonce,
        response_type: "code",
        code_challenge_method: "S256",
        code_challenge: hash(record.verifier),
        client_id: scope.clientId,
        redirect_uri: scope.redirectUri,
        ...(scope === google
          ? {
              access_type: "offline",
              prompt: "consent",
              scope: "openid email " + gmail,
            }
          : { scope: "openid profile email offline_access " + exchange }),
      });
      assert.deepEqual((await Promise.all([complete(), complete()])).sort(), [
        "authorized",
        "invalid_state",
      ]);
      assert.equal(calls.length, 2);
      assert.deepEqual(consumptions, [
        [scope, hash(state)],
        [scope, hash(state)],
      ]);
      const [token, keys] = calls;
      assert.equal(
        token.url,
        scope === google
          ? "https://oauth2.googleapis.com/token"
          : authority + "/oauth2/v2.0/token",
      );
      assert.equal(
        keys.url,
        scope === google
          ? "https://www.googleapis.com/oauth2/v3/certs"
          : authority + "/discovery/v2.0/keys",
      );
      assert.equal(token.init.method, "POST");
      assert.deepEqual(Object.fromEntries(token.init.body), {
        client_id: scope.clientId,
        redirect_uri: scope.redirectUri,
        code: "code+/=",
        grant_type: "authorization_code",
        code_verifier: record.verifier,
        client_secret: "synthetic-secret",
      });
      assert.equal(keys.init.body, undefined);
      assert.equal(keys.init.signal, token.init.signal);
      for (const { init } of calls) {
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "omit");
        assert.equal(init.cache, "no-store");
      }
      assert.deepEqual(grants, [
        {
          binding: scope,
          grant: {
            accessToken: "synthetic-access",
            refreshToken: "synthetic-refresh",
            expiresAt: issued + 3600000,
          },
        },
      ]);
    },
  );
}

test("rejects unsafe configuration before issuing state", async () => {
  let issued = false;
  for (const scope of [
    { ...google, provider: "unknown" },
    { ...google, accountId: "" },
    { ...google, accountId: google.mailboxAddress },
    { ...google, tenantId: "" },
    { ...microsoft, directoryId: "common" },
    { ...microsoft, directoryId: "../organizations" },
    { ...microsoft, accountId: microsoft.mailboxAddress },
    { ...microsoft, directoryId: "9188040d-6c67-4c5b-b112-36a304b66dad" },
    ...[
      "http://example.test/",
      "https://user@example.test/",
      "https://example.test/#fragment",
      "https://example.test/?next=evil",
    ].map((redirectUri) => ({ ...google, redirectUri })),
  ]) {
    assert.deepEqual(
      await beginMailboxOAuth(scope, {
        now: () => 1000,
        issue: async () => {
          issued = true;
        },
      }),
      { status: "unavailable" },
    );
  }
  assert.equal(issued, false);
});

test("rejects each changed binding and invalid, mismatched or stale state before reading secrets", async () => {
  for (const field of Object.keys(google)) {
    const flow = await start();
    flow.record.scope[field] =
      field === "provider" ? microsoft.provider : "another";
    assert.equal(await flow.complete(), "invalid_state", field);
    flow.assertNoExchange();
  }
  for (const change of [
    (f) => f.query.delete("state"),
    (f) => f.query.append("state", f.query.get("state")),
    (f) => f.query.set("state", "x".repeat(43)),
    (f) => {
      f.record.verifier = "";
    },
    (f) => {
      f.record.nonce = "";
    },
    (f) => {
      f.deps.now = () => issued + 300000;
    },
    (f) => {
      f.deps.now = () => issued - 1;
    },
    (f) => {
      f.record.expiresAt++;
    },
  ]) {
    const flow = await start();
    change(flow);
    assert.equal(await flow.complete(), "invalid_state");
    flow.assertNoExchange();
  }
});

test("denial and ambiguous callbacks burn the attempt and never echo provider details", async () => {
  for (const params of [
    "error=access_denied&error_description=private",
    "error=private",
    "code=x&error=access_denied",
    "code=x&code=y",
    "code=x&iss=wrong",
    "",
  ]) {
    const flow = await start();
    flow.query.delete("code");
    for (const [key, value] of new URLSearchParams(params))
      flow.query.append(key, value);
    assert.equal(
      await flow.complete(),
      params.startsWith("error=access_denied") ? "denied" : "invalid_callback",
    );
    assert.equal(await flow.complete(), "invalid_state");
    flow.assertNoExchange();
  }
});

test("allows Entra backdating during verification without extending state or other time checks", async () => {
  const now = issued / 1000;
  for (const [scope, claims, expected] of [
    [microsoft, { iat: now - 300 }, "authorized"],
    [microsoft, { iat: now - 599 }, "authorized"],
    [microsoft, { iat: now - 600 }, "identity_rejected"],
    [microsoft, { iat: now - 300, exp: now + 1 }, "identity_rejected"],
    [microsoft, { iat: now - 300, nbf: now + 2 }, "identity_rejected"],
    [google, { iat: now - 299 }, "authorized"],
    [google, { iat: now - 300 }, "identity_rejected"],
  ]) {
    const flow = await start(scope, { claims, verificationDelayMs: 1000 });
    assert.equal(await flow.complete(), expected, JSON.stringify(claims));
    assert.equal(flow.grants.length, expected === "authorized" ? 1 : 0);
  }
  const expired = await start(microsoft);
  expired.deps.now = () => issued + 300000;
  assert.equal(await expired.complete(), "invalid_state");
  expired.assertNoExchange();
});

test("accepts Google's alternate issuer only for the signed ID token", async () => {
  const flow = await start(google, { claims: { iss: "accounts.google.com" } });
  assert.equal(await flow.complete(), "authorized");
  const callback = await start(google);
  callback.query.set("iss", "accounts.google.com");
  assert.equal(await callback.complete(), "invalid_callback");
  callback.assertNoExchange();
});

test("rejects forged signatures, invalid claims, reused email and cross-directory identities", async () => {
  const other = await generateKeyPair("RS256");
  for (const scope of [google, microsoft]) {
    const changes = [
      { nonce: "another" },
      { iss: "https://invalid.example" },
      { iss: "http://accounts.google.com" },
      { iss: "accounts.google.com/" },
      { aud: "different" },
      { azp: "different" },
      { aud: [scope.clientId, "another"] },
      { exp: issued / 1000 },
      { exp: undefined },
      { iat: issued / 1000 + 1 },
      { iat: issued / 1000 - (scope === google ? 301 : 601) },
      { nbf: issued / 1000 + 1 },
      { sub: undefined },
      { email: "someone@example.test" },
      { email: undefined },
      { at_hash: "wrong" },
      ...(scope === google
        ? [
            { sub: "another" },
            { hd: "other.test" },
            { hd: undefined },
            { email_verified: false },
          ]
        : [
            { oid: microsoft.clientId },
            { oid: undefined },
            { tid: microsoft.clientId },
            { ver: "1.0" },
          ]),
    ];
    for (const options of [
      ...changes.map((claims) => ({ claims })),
      { signer: other.privateKey },
      { key: { ...jwk, issuer: "https://invalid.example" } },
      { token: { id_token: "not-a-jwt" } },
    ]) {
      const flow = await start(scope, options);
      assert.equal(
        await flow.complete(),
        "identity_rejected",
        JSON.stringify(options.claims),
      );
      assert.deepEqual(flow.grants, []);
    }
  }
});

test("requires a complete, least-privilege offline grant and fails closed on provider or storage errors", async () => {
  for (const token of [
    { scope: "openid email" },
    { scope: gmail + " extra" },
    { scope: undefined },
    { token_type: "Basic" },
    { access_token: "" },
    { refresh_token: undefined },
    { id_token: undefined },
    { expires_in: 0 },
    { expires_in: "3600" },
    { error: "private" },
  ]) {
    const flow = await start(google, { token });
    assert.equal(await flow.complete(), "exchange_failed");
    assert.deepEqual(flow.grants, []);
  }
  for (const scope of exchange.split(" ")) {
    const flow = await start(microsoft, { token: { scope } });
    assert.equal(await flow.complete(), "exchange_failed");
    assert.deepEqual(flow.grants, []);
  }
  for (const response of [
    () => Response.json({ error_description: "private" }, { status: 400 }),
    () => Response.redirect("https://example.test/"),
    () => Response.json({ large: "a".repeat(131072) }),
    () =>
      new Response("{", { headers: { "content-type": "application/json" } }),
    () => {
      throw new Error("private");
    },
  ]) {
    const flow = await start(google, { response });
    assert.equal(await flow.complete(), "exchange_failed");
    assert.equal(await flow.complete(), "invalid_state");
    assert.equal(flow.calls.length, 1);
    assert.deepEqual(flow.grants, []);
  }
  const flow = await start();
  flow.deps.saveGrant = async (_, grant) => {
    throw new Error(JSON.stringify(grant));
  };
  assert.equal(await flow.complete(), "storage_failed");
  assert.equal(await flow.complete(), "invalid_state");
});

test("fails closed on scoped dependency errors and oversized signing-key responses", async () => {
  const unavailable = async () => {
    throw new Error("private provider or credential details");
  };
  assert.deepEqual(
    await beginMailboxOAuth(google, { now: () => issued, issue: unavailable }),
    { status: "unavailable" },
  );
  for (const [name, outcome] of [
    ["consume", "invalid_state"],
    ["clientSecret", "exchange_failed"],
  ]) {
    const flow = await start();
    flow.deps[name] = unavailable;
    assert.equal(await flow.complete(), outcome);
    assert.deepEqual(flow.calls, []);
    assert.deepEqual(flow.grants, []);
  }
  const flow = await start(microsoft);
  const fetchToken = flow.deps.fetch;
  flow.deps.fetch = (url, init) =>
    init.method === "GET"
      ? Response.json({ keys: [jwk], extra: "a".repeat(131072) })
      : fetchToken(url, init);
  assert.equal(await flow.complete(), "identity_rejected");
  assert.deepEqual(flow.grants, []);
});

const version = { grantId: "verified-mailbox-grant", generation: 7 };
const refreshed = {
  access_token: "synthetic-new-access",
  token_type: "bearer",
  expires_in: 3600,
};

function refreshFlow(
  scope = google,
  response = () => Response.json(refreshed),
) {
  const calls = [];
  const commits = [];
  const reads = [];
  const stored = {
    scope: { ...scope },
    ...version,
    refreshToken: "synthetic-original+/=",
  };
  const deps = {
    now: () => issued,
    loadGrant: async (binding, expected) => {
      reads.push({ binding, expected });
      return stored;
    },
    clientSecret: async (binding) => {
      reads.push({ binding });
      return "synthetic-client+/=";
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return response();
    },
    commitRefresh: async (binding, expected, change) => {
      commits.push({ binding, expected, change });
      if (stored.generation !== expected.generation) return false;
      stored.generation++;
      return true;
    },
  };
  return {
    deps,
    calls,
    reads,
    commits,
    stored,
    run: (expected = version) =>
      refreshMailboxOAuth({ ...scope, extra: "private" }, expected, deps),
  };
}

// Exercise native fetch below the injected fixture, including its 421 retry.
// The unguarded fallback also goes through the mock, never a live provider.
function nativeDispatches(t, deps, misdirected) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  const pool = getSharedOutboundHttpPool("mailbox-oauth");
  const methods = [];
  t.mock.method(pool, "dispatch", (options, handler) => {
    methods.push(options.method);
    return agent.dispatch(options, handler);
  });
  const fixture = deps.fetch;
  const origin = "https://mailbox.invalid";
  const endpoint = agent.get(origin);
  deps.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const match = { method: init.method, path: pathname };
    if (misdirected || init.method === "GET")
      endpoint.intercept(match).reply(421, "private provider details");
    // A replay would return valid credentials. Safe key reads may retry.
    const response = await fixture(url, init);
    endpoint.intercept(match).reply(200, await response.text(), {
      headers: { "content-type": "application/json" },
    });
    return fetch(origin + pathname, { dispatcher: pool, ...init });
  };
  return methods;
}

for (const scope of [google, microsoft]) {
  for (const status of [200, 421]) {
    test(`${scope.provider} dispatches the code once on HTTP ${status}`, async (t) => {
      const flow = await start(scope);
      const methods = nativeDispatches(t, flow.deps, status === 421);
      const outcome = await flow.complete();
      assert.equal(await flow.complete(), "invalid_state");
      if (status === 421) {
        assert.deepEqual(methods, ["POST"]);
        assert.equal(outcome, "exchange_failed");
        assert.deepEqual(flow.grants, []);
      } else {
        assert.deepEqual(methods, ["POST", "GET", "GET"]);
        assert.equal(outcome, "authorized");
        assert.equal(flow.grants.length, 1);
        assert.equal(flow.grants[0].grant.refreshToken, "synthetic-refresh");
      }
    });

    test(`${scope.provider} dispatches the refresh token once on HTTP ${status}`, async (t) => {
      const flow = refreshFlow(scope, () =>
        Response.json({ ...refreshed, refresh_token: "synthetic-rotated" }),
      );
      const methods = nativeDispatches(t, flow.deps, status === 421);
      const outcome = await flow.run();
      assert.deepEqual(methods, ["POST"]);
      if (status === 421) {
        assert.equal(outcome, "exchange_failed");
        assert.deepEqual(flow.commits, []);
        assert.equal(flow.stored.generation, version.generation);
      } else {
        assert.equal(outcome, "refreshed");
        assert.equal(flow.commits.length, 1);
        assert.equal(
          flow.commits[0].change.grant.refreshToken,
          "synthetic-rotated",
        );
      }
    });
  }
}

test("a late rotated grant is cancelled without replay, replacement or revocation", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const response = Response.json({
    ...refreshed,
    refresh_token: "synthetic-rotated",
  });
  const cancel = t.mock.method(response.body, "cancel");
  const flow = refreshFlow(microsoft, () => {
    deadline.abort(new Error("private provider details"));
    return response;
  });
  assert.equal(await flow.run(), "exchange_failed");
  assert.equal(flow.calls.length, 1);
  assert.equal(flow.calls[0].init.signal, deadline.signal);
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(flow.commits, []);
});

for (const scope of [google, microsoft]) {
  test(
    scope.provider +
      " refreshes once under the original grant and commits only validated credentials",
    async () => {
      for (const replacement of [undefined, "synthetic-rotated"]) {
        for (const permissions of [
          undefined,
          scope === google ? gmail : exchange,
        ]) {
          const flow = refreshFlow(scope, () =>
            Response.json({
              ...refreshed,
              scope: permissions,
              refresh_token: replacement,
              id_token: replacement && "unused-identity",
            }),
          );
          const { calls, commits, reads, stored } = flow;
          assert.equal(await flow.run(), "refreshed");
          assert.deepEqual(reads, [
            { binding: scope, expected: version },
            { binding: scope },
          ]);
          assert.equal(calls.length, 1);
          const [{ url, init }] = calls;
          assert.equal(
            url,
            scope === google
              ? "https://oauth2.googleapis.com/token"
              : authority + "/oauth2/v2.0/token",
          );
          assert.equal(init.method, "POST");
          assert.equal(init.redirect, "error");
          assert.equal(init.credentials, "omit");
          assert.equal(init.cache, "no-store");
          assert.ok(init.signal instanceof AbortSignal);
          assert.deepEqual(Object.fromEntries(init.body), {
            client_id: scope.clientId,
            client_secret: "synthetic-client+/=",
            grant_type: "refresh_token",
            refresh_token: stored.refreshToken,
            ...(scope === microsoft
              ? { scope: "offline_access " + exchange }
              : {}),
          });
          assert.deepEqual(commits, [
            {
              binding: scope,
              expected: version,
              change: {
                status: "refreshed",
                grant: {
                  accessToken: refreshed.access_token,
                  refreshToken: replacement ?? stored.refreshToken,
                  expiresAt: issued + 3600000,
                },
              },
            },
          ]);
          assert.equal(await flow.run(), "stale_grant");
          assert.equal(calls.length, 1);
          assert.equal(commits.length, 1);
        }
      }
    },
  );
}

test("rejects stale or malformed grants and scope mismatches before client lookup or exchange", async () => {
  for (const key of Object.keys(google)) {
    const flow = refreshFlow();
    flow.stored.scope[key] = "different";
    assert.equal(await flow.run(), "stale_grant", key);
    assert.equal(flow.reads.length, 1);
    assert.deepEqual(flow.calls, []);
    assert.deepEqual(flow.commits, []);
  }
  for (const change of [
    { grantId: "other" },
    { generation: 6 },
    { refreshToken: "" },
    { refreshToken: "a".repeat(32769) },
    { refreshToken: null },
  ]) {
    const flow = refreshFlow();
    Object.assign(flow.stored, change);
    assert.equal(await flow.run(), "stale_grant");
    assert.equal(flow.reads.length, 1);
    assert.deepEqual(flow.calls, []);
  }
  for (const invalid of [
    { grantId: "" },
    { generation: -1 },
    { generation: 1.5 },
    { generation: 2 ** 53 },
  ]) {
    const flow = refreshFlow();
    assert.equal(await flow.run({ ...version, ...invalid }), "stale_grant");
    assert.deepEqual(flow.reads, []);
  }
});

test("only definite authorization failures invalidate the same generation", async () => {
  for (const [scope, error] of [
    [google, "invalid_grant"],
    [microsoft, "invalid_grant"],
    [microsoft, "interaction_required"],
  ]) {
    const flow = refreshFlow(scope);
    flow.deps.fetch = async () =>
      Response.json({ error, error_description: "private" }, { status: 400 });
    assert.equal(await flow.run(), "reauthorization_required");
    assert.deepEqual(flow.commits, [
      {
        binding: scope,
        expected: version,
        change: { status: "reauthorization_required" },
      },
    ]);
    assert.equal(await flow.run(), "stale_grant");
  }
});

test("concurrent grant changes defeat both rotation and revocation with the original version", async () => {
  for (const revoked of [false, true]) {
    const flow = refreshFlow();
    const expected = { ...version };
    flow.deps.fetch = async () => {
      flow.stored.generation++;
      expected.generation++;
      return revoked
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ ...refreshed, refresh_token: "rotation" });
    };
    assert.equal(await flow.run(expected), "stale_grant");
    assert.deepEqual(flow.commits[0].expected, version);
    assert.equal(flow.stored.generation, version.generation + 1);
  }
});

test("refresh rejects invalid tokens, missing mail rights, and unsafe responses without replay or writes", async () => {
  for (const [scope, permission] of [
    [google, "openid"],
    [google, gmail + " extra"],
    [microsoft, gmail],
    [microsoft, exchange + " extra"],
    ...exchange.split(" ").map((p) => [microsoft, p]),
  ]) {
    const flow = refreshFlow(scope);
    flow.deps.fetch = async () =>
      Response.json({ ...refreshed, scope: permission });
    assert.equal(await flow.run(), "exchange_failed");
    assert.deepEqual(flow.commits, []);
  }
  for (const response of [
    ...[
      { scope: null },
      { scope: "" },
      { refresh_token: "" },
      { refresh_token: null },
      { refresh_token: "a".repeat(32769) },
      { access_token: "bad token" },
      { token_type: "Basic" },
      { expires_in: 0 },
      { expires_in: 86401 },
      { expires_in: "3600" },
      { error: "invalid_grant" },
    ].map((fields) => () => Response.json({ ...refreshed, ...fields })),
    () => Response.json({ error: "invalid_grant" }),
    () =>
      Response.json({ ...refreshed, error: "invalid_grant" }, { status: 400 }),
    () => Response.json({ error: "invalid_client" }, { status: 400 }),
    () => Response.json({ error: "invalid_grant" }, { status: 503 }),
    () =>
      Response.json(
        { error: "invalid_grant", padding: "a".repeat(131072) },
        { status: 400 },
      ),
    () => Response.redirect("https://example.test/"),
    () => new Response(JSON.stringify(refreshed)),
    () => {
      throw new Error("private timeout after rotation");
    },
  ]) {
    const flow = refreshFlow(google, response);
    assert.equal(await flow.run(), "exchange_failed");
    assert.equal(flow.calls.length, 1);
    assert.deepEqual(flow.commits, []);
  }
  const expired = refreshFlow();
  expired.deps.fetch = async () => {
    expired.deps.now = () => issued + 3600000;
    return Response.json(refreshed);
  };
  assert.equal(await expired.run(), "exchange_failed");
  assert.deepEqual(expired.commits, []);
});

test("missing grants, invalid client credentials and invalid clocks stop before sending secrets", async () => {
  for (const [key, value, outcome] of [
    ["loadGrant", null, "stale_grant"],
    ["clientSecret", "", "storage_failed"],
    ["now", NaN, "exchange_failed"],
  ]) {
    const flow = refreshFlow();
    flow.deps[key] = () => value;
    assert.equal(await flow.run(), outcome);
    assert.deepEqual(flow.calls, []);
    assert.deepEqual(flow.commits, []);
  }
});

test("dependency failures never leak refresh data or resubmit requests", async () => {
  for (const key of ["loadGrant", "clientSecret", "commitRefresh"]) {
    const flow = refreshFlow();
    flow.deps[key] = async () => {
      throw new Error(flow.stored.refreshToken);
    };
    assert.equal(await flow.run(), "storage_failed");
    assert.equal(flow.calls.length, key === "commitRefresh" ? 1 : 0);
    assert.deepEqual(flow.commits, []);
  }
});
