import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  beginMailboxOAuth,
  completeMailboxOAuth,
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
