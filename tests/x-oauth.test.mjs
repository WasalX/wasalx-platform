import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { mockXDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import { createXOAuth } from "../services/connector-worker/dist/packages/connectors/src/x/oauth.js";

const connection = { tenantId: "tenant-a", connectionId: "connection-a" };
const actor = { ...connection, userId: "user-a" };
const redirectUri = "https://portal.example.test/oauth/x";
const clock = 1_700_000_000_000;
const read = ["tweet.read", "users.read"];
const dm = [...read, "dm.read", "dm.write", "offline.access"];
const accountId = "1234567890123456789";
const expectedSummary = { accountId, scopes: dm, expiresAt: clock + 7_200_000 };
const code = "fixture-code+&=";
const grant = {
  ...connection,
  clientId: "demo-app",
  revision: "revision-a",
  mode: "confidential",
  scopes: dm,
  accountId,
};

function fixture() {
  const attempts = new Map();
  const calls = [];
  const writes = [];
  const settings = {
    time: clock,
    app: { ...grant, clientSecret: "fixture-secret" },
    claim: {
      ...grant,
      claimId: "exclusive-claim",
      refreshToken: "old-refresh",
    },
    token: {
      token_type: "bearer",
      access_token: "fixture-access",
      refresh_token: "new-refresh",
      expires_in: 7200,
      scope: dm.join(" "),
    },
    me: { data: { id: accountId, username: "ignored" } },
  };
  const store = {
    async loadApp(binding) {
      assert.deepEqual(binding, connection);
      return settings.app;
    },
    async create(attempt) {
      attempts.set(attempt.stateHash, attempt);
      return true;
    },
    async consume(key) {
      const attempt = attempts.get(key.stateHash);
      if (!attempt || !Object.entries(key).every(([k, v]) => attempt[k] === v))
        return null;
      attempts.delete(key.stateHash);
      return attempt;
    },
    async claimRefresh(expected) {
      const current = { ...settings.app };
      delete current.clientSecret;
      if (!isDeepStrictEqual(expected, current)) return null;
      const claim = settings.claim;
      settings.claim = null;
      return claim;
    },
    async commit(proof, credentials) {
      writes.push({ proof, credentials });
      return true;
    },
  };
  const config = {
    redirectUri,
    store,
    now: () => settings.time,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      if (settings.respond) return settings.respond();
      return Response.json(
        init.method === "POST" ? settings.token : settings.me,
      );
    },
  };
  const oauth = createXOAuth(config);
  async function begin() {
    const url = new URL(await oauth.start(actor));
    const state = url.searchParams.get("state");
    const attempt = attempts.get(
      createHash("sha256").update(state).digest("hex"),
    );
    return { url, attempt, params: new URLSearchParams({ state, code }) };
  }
  return { oauth, begin, config, settings, calls, writes, store, attempts };
}

function verifyTransport(calls, mode) {
  assert.deepEqual(
    calls.map(({ url, method }) => [url, method]),
    [
      ["https://api.x.com/2/oauth2/token", "POST"],
      ["https://api.x.com/2/users/me", "GET"],
    ],
  );
  for (const { signal, redirect } of calls) {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(redirect, "error");
  }
  const [request, me] = calls;
  assert.equal(
    request.headers.get("content-type"),
    "application/x-www-form-urlencoded",
  );
  assert.equal(
    request.headers.get("authorization"),
    mode === "public"
      ? null
      : "Basic " + Buffer.from("demo-app:fixture-secret").toString("base64"),
  );
  assert.deepEqual(me.headers, { authorization: "Bearer fixture-access" });
  assert.equal(me.body, undefined);
  return Object.fromEntries(request.body);
}

test("confidential BYO app binds S256, state hash, authenticated actor, exact redirect and X account across instances", async () => {
  const { begin, config, calls, settings, writes } = fixture();
  delete settings.app.accountId;
  const { attempt, url, params } = await begin();
  const second = await begin();
  assert.notEqual(second.attempt.verifier, attempt.verifier);
  assert.notEqual(second.params.get("state"), params.get("state"));
  assert.equal(url.origin + url.pathname, "https://x.com/i/oauth2/authorize");
  assert.match(params.get("state"), /^[\w-]{43}$/u);
  assert.match(attempt.verifier, /^[\w-]{43}$/u);
  assert.notEqual(params.get("state"), attempt.verifier);
  assert.equal(attempt.expiresAt, clock + 600_000);
  assert.ok(!JSON.stringify(attempt).includes(params.get("state")));
  assert.ok(!JSON.stringify(attempt).includes("fixture-secret"));
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: "demo-app",
    redirect_uri: redirectUri,
    scope: dm.join(" "),
    state: params.get("state"),
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(attempt.verifier)
      .digest("base64url"),
  });
  const summary = await createXOAuth(config).callback(actor, params);
  assert.deepEqual(summary, expectedSummary);
  assert.deepEqual(verifyTransport(calls, "confidential"), {
    grant_type: "authorization_code",
    code,
    code_verifier: attempt.verifier,
    redirect_uri: redirectUri,
  });
  assert.deepEqual(writes, [
    {
      proof: { callback: { ...actor, stateHash: attempt.stateHash } },
      credentials: {
        ...grant,
        ...summary,
        accessToken: "fixture-access",
        refreshToken: "new-refresh",
      },
    },
  ]);
});

test("public read-only app sends client_id in the form and never requests refresh implicitly", async () => {
  const { begin, settings, oauth, calls, writes } = fixture();
  settings.app = { ...grant, mode: "public", scopes: read };
  delete settings.token.refresh_token;
  settings.token.scope = "users.read tweet.read";
  const { params, url, attempt } = await begin();
  assert.equal(url.searchParams.get("scope"), read.join(" "));
  await oauth.callback(actor, params);
  assert.deepEqual(verifyTransport(calls, "public"), {
    grant_type: "authorization_code",
    code,
    client_id: grant.clientId,
    code_verifier: attempt.verifier,
    redirect_uri: redirectUri,
  });
  assert.equal(writes[0].credentials.refreshToken, undefined);
  await assert.rejects(oauth.refresh(connection), /refresh disabled/);
  assert.equal(calls.length, 2);
});

test("public replies, media and DM lookup scopes are opt-in with no implied access approval", async () => {
  for (const additional of [
    ["dm.read"],
    ["tweet.write"],
    ["media", "tweet.write"],
    ["media", "dm.read", "dm.write"],
  ]) {
    const { begin, settings, oauth } = fixture();
    const selected = [...read, ...additional];
    settings.app.scopes = selected;
    settings.token.scope = selected.join(" ");
    delete settings.token.refresh_token;
    const { params, url } = await begin();
    assert.equal(url.searchParams.get("scope"), selected.join(" "));
    assert.deepEqual(await oauth.callback(actor, params), {
      accountId,
      scopes: selected,
      expiresAt: clock + 7_200_000,
    });
  }
});

test("only registered HTTPS redirects and valid scoped apps can start", async () => {
  const { config, oauth, settings, calls, attempts } = fixture();
  for (const bad of [
    "http://portal.example.test/",
    "https://user:pass@example.test/",
    redirectUri + "?token=fixture",
    redirectUri + "#",
    "invalid",
    "https://example.test/../oauth",
  ]) {
    assert.throws(
      () => createXOAuth({ ...config, redirectUri: bad }),
      /redirect configuration invalid/,
    );
  }
  for (const patch of [
    { tenantId: "other" },
    { connectionId: "other" },
    { mode: "public" },
    { mode: "app-only" },
    { clientSecret: undefined },
    { clientSecret: " " },
    { clientSecret: grant.clientId },
    { clientSecret: "secret://unresolved" },
    { scopes: [] },
    { scopes: ["users.read"] },
    { scopes: [...read, "users.read"] },
    { scopes: [...read, "dm.write"] },
    { scopes: [...read, "users.email"] },
    { scopes: [...read, "media.write"] },
    { scopes: [...read, "dm.read dm.write"] },
  ]) {
    settings.app = { ...grant, clientSecret: "fixture-secret", ...patch };
    await assert.rejects(oauth.start(actor), /X OAuth app/);
  }
  await assert.rejects(
    oauth.start({ ...actor, redirectUri: "https://evil.test/" }),
    /actor invalid/,
  );
  assert.equal(attempts.size, 0);
  assert.equal(calls.length, 0);
});

test("different tenant, connection, user and forged state cannot exchange or consume a valid attempt", async () => {
  const { begin, oauth, calls, writes } = fixture();
  const { params } = await begin();
  for (const key of Object.keys(actor)) {
    await assert.rejects(
      oauth.callback({ ...actor, [key]: "different" }, params),
      /transaction unavailable/,
    );
  }
  const forged = new URLSearchParams(params);
  forged.set("state", "x".repeat(43));
  await assert.rejects(
    oauth.callback(actor, forged),
    /transaction unavailable/,
  );
  forged.append("state", params.get("state"));
  await assert.rejects(oauth.callback(actor, forged), /state invalid/);
  assert.equal(calls.length, 0);
  const results = await Promise.allSettled([
    oauth.callback(actor, params),
    oauth.callback(actor, params),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  await assert.rejects(
    oauth.callback(actor, params),
    /transaction unavailable/,
  );
  assert.equal(calls.length, 2);
  assert.equal(writes.length, 1);
});

test("rejects wrong or expired rows even if persistence hands them back", async () => {
  const { begin, store, oauth, settings, calls } = fixture();
  const { attempt, params } = await begin();
  for (const patch of [
    { tenantId: "b" },
    { connectionId: "b" },
    { userId: "b" },
    { stateHash: "0".repeat(64) },
    { verifier: "" },
    { expiresAt: clock + 600_001 },
  ]) {
    store.consume = async () => ({ ...attempt, ...patch });
    await assert.rejects(oauth.callback(actor, params), /transaction/);
  }
  store.consume = async () => attempt;
  settings.time = attempt.expiresAt;
  await assert.rejects(oauth.callback(actor, params), /transaction invalid/);
  assert.equal(calls.length, 0);
});

test("client, grant selection, account, revision and redirect are pinned before exchange", async () => {
  for (const patch of [
    { clientId: "another" },
    { accountId: "42" },
    { revision: "new" },
    { scopes: [...read, "dm.read"] },
    { mode: "public", clientSecret: undefined },
    {},
  ]) {
    const { begin, settings, calls, config } = fixture();
    const { params } = await begin();
    Object.assign(settings.app, patch);
    if (!Object.keys(patch).length) config.redirectUri += "/changed";
    await assert.rejects(
      createXOAuth(config).callback(actor, params),
      /configuration changed/,
    );
    assert.equal(calls.length, 0);
  }
});

test("denials and malformed codes consume state and fail before network I/O", async () => {
  for (const bad of [
    null,
    "",
    "a\nb",
    "a".repeat(2049),
    "duplicate",
    "denied",
  ]) {
    const { begin, oauth, calls } = fixture();
    const { params } = await begin();
    if (bad === null) params.delete("code");
    else if (bad === "duplicate") params.append("code", code);
    else if (bad === "denied") params.set("error", "private-denial-details");
    else params.set("code", bad);
    await assert.rejects(oauth.callback(actor, params), {
      message:
        bad === "denied"
          ? "X OAuth authorization denied"
          : "X OAuth code invalid",
    });
    await assert.rejects(
      oauth.callback(actor, params),
      /transaction unavailable/,
    );
    assert.equal(calls.length, 0);
  }
});

test("grant format, exact scopes and offline token are mandatory before account lookup", async () => {
  for (const patch of [
    { token_type: "Basic" },
    { access_token: "a\nb" },
    { expires_in: 0 },
    { expires_in: Number.MAX_SAFE_INTEGER },
    { error: "invalid_grant" },
    { errors: ["ambiguous"] },
    { refresh_token: "fixture-access" },
    { scope: undefined },
    { scope: read.join(" ") },
    { scope: dm.join(" ") + " media" },
    { scope: [...read, "dm.read", "dm.read", "offline.access"].join(" ") },
    { refresh_token: undefined },
  ]) {
    const { settings, calls, begin, oauth, writes } = fixture();
    Object.assign(settings.token, patch);
    await assert.rejects(
      oauth.callback(actor, (await begin()).params),
      /grant/,
    );
    assert.equal(calls.length, 1);
    assert.equal(writes.length, 0);
  }
});

test("does not bind an ambiguous, malformed or different X identity", async () => {
  for (const me of [
    {},
    { data: { id: 123 } },
    { data: { id: "42" } },
    { data: { id: accountId }, errors: [{ title: "private" }] },
  ]) {
    const { begin, settings, oauth, writes } = fixture();
    settings.me = me;
    await assert.rejects(
      oauth.callback(actor, (await begin()).params),
      /identity invalid|account mismatch/,
    );
    assert.equal(writes.length, 0);
  }
});

test("refresh uses the correct client authentication, claims once and rotates both tokens", async () => {
  for (const mode of ["public", "confidential"]) {
    const { oauth, settings, calls, writes } = fixture();
    if (mode === "public") settings.app = { ...grant, mode };
    settings.claim.mode = mode;
    const result = await oauth.refresh(connection);
    assert.deepEqual(result, expectedSummary);
    assert.deepEqual(verifyTransport(calls, mode), {
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
      ...(mode === "public" ? { client_id: grant.clientId } : {}),
    });
    assert.deepEqual(writes, [
      {
        proof: { claimId: "exclusive-claim" },
        credentials: {
          ...grant,
          mode,
          ...result,
          accessToken: "fixture-access",
          refreshToken: "new-refresh",
        },
      },
    ]);
    await assert.rejects(oauth.refresh(connection), /refresh unavailable/);
    assert.equal(calls.length, 2);
  }
});

test("a stale refresh cannot consume the next revision's token", async () => {
  const { oauth, settings, store, calls, writes } = fixture();
  const { claimRefresh } = store;
  store.claimRefresh = async (expected) => {
    // Complete a competing rotation after the first reader loaded revision A.
    store.claimRefresh = claimRefresh;
    await oauth.refresh(connection);
    settings.app.revision = "revision-b";
    settings.claim = {
      ...grant,
      revision: settings.app.revision,
      claimId: "claim-b",
      refreshToken: writes[0].credentials.refreshToken,
    };
    return claimRefresh(expected);
  };
  await assert.rejects(oauth.refresh(connection), /refresh unavailable/);
  assert.equal(calls.length, 2);
  assert.equal(settings.claim?.refreshToken, "new-refresh");
  settings.token.refresh_token = "next-refresh";
  await oauth.refresh(connection);
  assert.equal(calls[2].body.get("refresh_token"), "new-refresh");
  assert.equal(writes[1].proof.claimId, "claim-b");
});

test("refresh rejects wrong claims, reused tokens, different accounts and stale commits", async () => {
  for (const patch of [
    { tenantId: "b" },
    { connectionId: "b" },
    { accountId: "42" },
    { clientId: "b" },
    { mode: "public" },
    { revision: "b" },
    { scopes: read },
  ]) {
    const { settings, calls, oauth } = fixture();
    Object.assign(settings.claim, patch);
    await assert.rejects(oauth.refresh(connection), /refresh mismatch/);
    assert.equal(calls.length, 0);
  }
  const { settings, oauth, writes } = fixture();
  settings.token.refresh_token = "old-refresh";
  await assert.rejects(oauth.refresh(connection), /grant mismatch/);
  assert.equal(writes.length, 0);
  const swapped = fixture();
  swapped.settings.me.data.id = "42";
  await assert.rejects(swapped.oauth.refresh(connection), /account mismatch/);
  assert.equal(swapped.writes.length, 0);
  const stale = fixture();
  stale.store.commit = async () => false;
  await assert.rejects(stale.oauth.refresh(connection), /grant superseded/);
});

test("redirect, invalid grant, throttling, server, transport and bounded body failures are redacted and never retried", async () => {
  for (const [respond, message] of [
    [() => new Response(null, { status: 302 }), "request rejected"],
    [
      () =>
        Response.json(
          { error: "invalid_grant", detail: code },
          { status: 400 },
        ),
      "request rejected",
    ],
    [() => new Response(code, { status: 429 }), "rate limited"],
    [() => new Response(code, { status: 503 }), "service unavailable"],
    [
      () => {
        throw new Error("fixture-secret");
      },
      "transport failed",
    ],
    [() => new Response(code), "response invalid"],
    [() => new Response(" ".repeat(32_769) + "{}"), "response invalid"],
    [
      () => new Response("{}", { headers: { "content-length": "50000" } }),
      "response invalid",
    ],
  ]) {
    const { settings, oauth, calls, writes } = fixture();
    settings.respond = respond;
    await assert.rejects(oauth.refresh(connection), (error) => {
      assert.equal(error.message, "X OAuth " + message);
      assert.equal("cause" in error, false);
      assert.doesNotMatch(
        error.stack,
        /fixture-secret|fixture-code|old-refresh/u,
      );
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(writes.length, 0);
  }
});

test("persistence errors never expose secrets or return uncommitted credentials", async () => {
  for (const method of ["loadApp", "create", "consume", "commit"]) {
    const { begin, store, oauth } = fixture();
    store[method] = async () => {
      throw new Error("fixture-secret");
    };
    await assert.rejects(
      async () => oauth.callback(actor, (await begin()).params),
      { message: "X OAuth storage failed" },
    );
  }
});

for (const status of [200, 421]) {
  test(`native fetch dispatches a single-use OAuth refresh once on HTTP ${status}`, async (t) => {
    const { config, settings, writes } = fixture();
    const { calls, reply } = mockXDispatcher(t);
    const path = "/2/oauth2/token";
    reply(path, status, settings.token);
    reply("/2/users/me", 200, settings.me, "GET");
    const oauth = createXOAuth({ ...config, fetchImpl: undefined });
    const result = oauth.refresh(connection);
    if (status === 421) {
      await assert.rejects(result, { message: "X OAuth transport failed" });
      assert.deepEqual(calls, [["POST", path]]);
      assert.equal(writes.length, 0);
    } else {
      assert.deepEqual(await result, expectedSummary);
      assert.deepEqual(calls, [
        ["POST", path],
        ["GET", "/2/users/me"],
      ]);
      assert.equal(writes.length, 1);
    }
  });
}
