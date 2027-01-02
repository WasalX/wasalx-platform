import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { bindChannelOAuthAttempts as bind } from "../services/control-api/dist/channel-oauth-attempts.js";
import { createXOAuth } from "../services/connector-worker/dist/packages/connectors/src/x/oauth.js";
import { createTikTokBusinessOAuth } from "../services/connector-worker/dist/packages/connectors/src/tiktok/oauth.js";

const tenantId = "10000000-0000-4000-8000-000000000001",
  actorId = "20000000-0000-4000-8000-000000000002",
  connectionId = "30000000-0000-4000-8000-000000000003";
const revisionId = "a".repeat(64);
const now = 1800000000000;
const actor = { tenantId, userId: actorId, connectionId };
const x = {
  provider: "x",
  revisionId,
  configHash:
    "60970e7dfc25490df7ac8283a66ec1be491d18c45e5adaf65aac21603c11a9a8",
};
const redirectUri = "https://portal.example.test/tiktok/";
const scopes =
  "message.list.manage,user.account.type,message.list.read,message.list.send";
const tiktok = {
  provider: "tiktok",
  revisionId,
  appId: "123",
  businessId: "subject-a",
  redirectUri,
  authorizationUrl:
    "https://www.tiktok.com/v2/auth/authorize?" +
    new URLSearchParams({
      client_key: "fixture",
      scope: scopes,
      response_type: "code",
      redirect_uri: redirectUri,
    }),
};
const context = { tenantId, actorId, connectionId };
const denied = /Messaging setup changed/u;
const hash = (value) => createHash("sha256").update(value).digest("hex");

function fixture(t, app) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const live = {
    app,
    binding: "c".repeat(64),
    secret: Buffer.alloc(32, 1).toString("base64url"),
  };
  const writes = [];
  const client = {
    async query(sql, args) {
      const { row } = live;
      writes.push(args);
      if (sql.includes("INSERT INTO messaging_oauth_attempts")) {
        if (row) return { rowCount: 0 };
        live.row = {
          key: args.slice(0, 5),
          expires_at: args[5],
          sealed_state: args[6],
        };
        return { rowCount: 1 };
      }
      if (
        !row ||
        row.consumed ||
        row.expires_at.getTime() <= Date.now() ||
        !row.key.every((value, i) => args[i] === value)
      )
        return { rows: [] };
      if (sql.includes("UPDATE messaging_oauth_attempts")) {
        row.sealed_state = null;
        row.consumed = true;
        row.callbackHash = args[5];
      }
      return { rows: [row] };
    },
  };
  const options = {
    principal: { tenantId, userId: actorId, role: "tenant_owner" },
    requestId: "attempt",
    scope: {
      ...context,
      version: 2,
      state: "PROVISIONING",
      provider: app.provider,
      channelType: app.provider.toUpperCase(),
      revisionId,
    },
    registration: () => live.app,
    withReservation: async (_, principal, requestId, target, work) => {
      assert.deepEqual(target, {
        connectionId,
        expectedVersion: 2,
        provider: app.provider,
      });
      assert.equal(principal.userId, actorId);
      assert.equal(requestId, "attempt");
      await work(client, live.binding);
    },
    secrets: {
      async resolveHmac(ref, owner) {
        assert.equal(
          ref,
          `secret://tenants/${tenantId}/messaging-oauth/attempts`,
        );
        assert.deepEqual(owner, { kind: "exact", expectedReference: ref });
        live.onResolve?.();
        return live.secret;
      },
    },
  };
  return { live, writes, options, store: () => bind(options) };
}

test("X PKCE survives a new handler, clears before exchange, and pins one callback proof", async (t) => {
  const { store, live, writes } = fixture(t, x);
  const calls = [];
  let proof;
  const protocol = () => {
    const attempts = store();
    return createXOAuth({
      redirectUri: "https://portal.example.test/x",
      store: {
        ...attempts,
        loadApp: async (binding) => ({
          ...binding,
          revision: revisionId,
          clientId: "fixture-client",
          mode: "public",
          scopes: ["users.read", "tweet.read"],
          accountId: "123",
        }),
        async commit({ callback }) {
          assert.equal(
            attempts.takeProof({ ...callback, userId: tenantId }),
            null,
          );
          proof = attempts.takeProof(callback);
          assert.equal(attempts.takeProof(callback), null);
          return true;
        },
      },
      fetchImpl: async (_, init) => {
        assert.ok(live.row.consumed);
        assert.equal(live.row.sealed_state, null);
        calls.push(init);
        return Response.json(
          init.method === "POST"
            ? {
                token_type: "bearer",
                access_token: "fixture-token",
                expires_in: 3600,
                scope: "tweet.read users.read",
              }
            : { data: { id: "123" } },
        );
      },
    });
  };
  const url = new URL(await protocol().start(actor));
  const state = url.searchParams.get("state");
  const params = new URLSearchParams({ state, code: "fixture-code" });
  assert.equal(live.row.key[4], hash(state));
  assert.equal(live.row.sealed_state.split(".").length, 5);
  await assert.rejects(protocol().start(actor), /storage failed/u);
  const sealed = live.row.sealed_state;
  live.row.sealed_state = sealed.slice(0, -3) + "!!!";
  await assert.rejects(protocol().callback(actor, params), /storage failed/u);
  live.row.sealed_state = sealed;
  live.app = { ...x, configHash: "0".repeat(64) };
  await assert.rejects(
    protocol().callback(actor, params),
    /transaction unavailable/u,
  );
  live.app = x;
  assert.equal(calls.length, 0);
  const result = await protocol().callback(actor, params);
  assert.equal(result.accountId, "123");
  await assert.rejects(
    protocol().callback(actor, params),
    /transaction unavailable/u,
  );
  assert.equal(calls.length, 2);
  const verifier = calls[0].body.get("code_verifier");
  assert.equal(
    createHash("sha256").update(verifier).digest("base64url"),
    url.searchParams.get("code_challenge"),
  );
  assert.equal(proof.stateHash, hash(state));
  assert.equal(live.row.callbackHash, hash(proof.claimId));
  for (const secret of [
    live.secret,
    state,
    proof.claimId,
    verifier,
    "fixture-code",
    "fixture-token",
  ])
    assert.ok(!JSON.stringify(writes).includes(secret));
});

test("X rejects mismatched authority, registration, secret and expiry, including rotation mid-resolution", async (t) => {
  const { store, live, options } = fixture(t, x);
  const key = { ...actor, stateHash: "d".repeat(64) };
  const attempt = {
    ...key,
    configHash: x.configHash,
    verifier: "z".repeat(43),
    expiresAt: now + 1000,
  };
  for (const scope of [
    { version: 1 },
    { channelType: "TIKTOK" },
    { actorId: tenantId },
    { tenantId: actorId },
    { revisionId: tenantId },
  ])
    assert.throws(
      () => bind({ ...options, scope: { ...options.scope, ...scope } }),
      denied,
    );
  for (const change of [
    { userId: tenantId },
    { configHash: hash("other") },
    { expiresAt: now },
    { expiresAt: now + 600001 },
    { stateHash: "raw" },
    { verifier: "bad" },
  ])
    await assert.rejects(store().create({ ...attempt, ...change }), denied);
  live.onResolve = () => {
    live.binding = "b".repeat(64);
  };
  await assert.rejects(store().create(attempt), denied);
  live.onResolve = undefined;
  assert.equal(live.row, undefined);
  await store().create(attempt);
  for (const app of [null, tiktok, { ...x, revisionId: hash("changed") }]) {
    live.app = app;
    await assert.rejects(store().consume(key), denied);
  }
  live.app = x;
  live.secret = "private-sidecar-error";
  await assert.rejects(store().consume(key), denied);
  live.secret = Buffer.alloc(32, 1).toString("base64url");
  t.mock.timers.tick(1000);
  assert.equal(await store().consume(key), null);
});

test("TikTok consumes before exchange, pins the exact binding and refuses replay after ambiguous I/O", async (t) => {
  const { store, live, writes } = fixture(t, tiktok);
  let calls = 0,
    proof;
  const protocol = () => {
    const attempts = store();
    const { appId, businessId, authorizationUrl } = tiktok;
    return createTikTokBusinessOAuth({
      redirectUri,
      apiBaseUrl: "https://business-api.tiktok.com/open_api/v1.3/",
      lifecycle: {
        ...attempts,
        loadApp: async () => ({
          ...context,
          appId,
          businessId,
          authorizationUrl,
          revisionId,
          approved: true,
        }),
        allowsBusiness: async () => true,
        async credentials(binding) {
          proof = attempts.takeProof(binding);
          assert.equal(attempts.takeProof(binding), null);
          return {
            ...binding,
            claimId: proof.claimId,
            clientSecret: "fixture-secret",
          };
        },
      },
      fetchImpl: async () => {
        assert.ok(live.row.consumed);
        calls++;
        throw new Error("fixture-network-error");
      },
    });
  };
  const state = new URL(await protocol().begin(context)).searchParams.get(
    "state",
  );
  assert.equal(live.row.key[4], hash(state));
  assert.equal(live.row.sealed_state, null);
  const binding = { ...context, ...tiktok };
  for (const change of [
    { actorId: tenantId },
    { connectionId: actorId },
    { businessId: null },
    { appId: "456" },
    { authorizationUrl: "" },
    { redirectUri: "" },
    { revisionId: hash("bad") },
  ]) {
    const stale = { ...binding, ...change };
    await assert.rejects(store().issueState(stale, 600), denied);
    await assert.rejects(store().consumeState(stale, state), denied);
  }
  live.app = { ...tiktok, businessId: null };
  assert.equal(
    await store().consumeState({ ...binding, businessId: null }, state),
    false,
  );
  live.app = tiktok;
  const params = new URLSearchParams({ state, code: "fixture-code" });
  await assert.rejects(
    protocol().complete(context, params),
    /exchange failed/u,
  );
  await assert.rejects(
    protocol().complete(context, params),
    /callback failed/u,
  );
  assert.equal(calls, 1);
  assert.equal(live.row.callbackHash, hash(proof.claimId));
  for (const secret of [
    state,
    proof.claimId,
    "fixture-code",
    "fixture-secret",
    redirectUri,
  ])
    assert.ok(!JSON.stringify(writes).includes(secret));
});
