import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadChannelOAuthApps } from "../services/connector-worker/dist/services/connector-worker/src/channel-oauth-apps.js";
import { SidecarSecretResolver } from "../services/connector-worker/dist/services/connector-worker/src/secrets.js";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const base = {
  enabled: true,
  tenantId: uuid(1),
  connectionId: uuid(2),
  version: 2,
  rotationId: uuid(3),
};
const x = {
  ...base,
  provider: "x",
  redirectUri: "https://portal.example.test/x",
  clientId: "fixture-app",
  mode: "confidential",
  verifiedScopes: ["tweet.read", "users.read", "dm.read"],
  accountId: "1234",
  meteredApproved: true,
};
const redirectUri = "https://portal.example.test/tiktok/";
const scope =
  "message.list.read,message.list.send,message.list.manage,user.account.type";
const tiktok = {
  ...base,
  provider: "tiktok",
  connectionId: uuid(4),
  appId: "123",
  businessId: null,
  businessMessagingApproved: true,
  privacyReviewPassed: true,
  accountsApiApproved: true,
  regionalEligibilityVerified: true,
  redirectUri,
  authorizationUrl:
    "https://www.tiktok.com/v2/auth/authorize?" +
    new URLSearchParams({
      client_key: "fixture-key",
      response_type: "code",
      redirect_uri: redirectUri,
      scope,
    }),
};
const fixtureSecret = "synthetic-confidential";
const nonce = "synthetic-opaque-state-value-for-test-1";
const callback = (state = nonce) =>
  new URLSearchParams({ state, code: "fixture-code" });
const unavailable = /Channel OAuth registration unavailable/u;

function stage({ tenantId, connectionId, provider, version }) {
  return {
    tenantId,
    connectionId,
    provider,
    version,
    channelType: provider.toUpperCase(),
    actorId: uuid(5),
    state: "PROVISIONING",
  };
}
function file(t) {
  const dir = mkdtempSync(join(tmpdir(), "oauth-apps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "apps.json");
  return (apps, schemaVersion = 1) => {
    writeFileSync(path, JSON.stringify({ schemaVersion, apps }));
    return loadChannelOAuthApps(path);
  };
}

function fixture(t, row) {
  const apps = file(t)([row]);
  const receipt = stage(row);
  const pinned = { ...receipt, ...apps.registration(receipt) };
  const reads = [],
    requests = [],
    writes = [],
    approved = [];
  let attempt;
  const deps = {
    scope: pinned,
    authorize: async () => pinned,
    now: () => Date.UTC(2026, 0, 1),
    secrets: {
      async resolve(...args) {
        reads.push(args);
        return { value: fixtureSecret };
      },
    },
    store: {
      async create(value) {
        attempt = value;
        return true;
      },
      async consume() {
        const result = attempt;
        attempt = null;
        return result;
      },
      async commit(...args) {
        writes.push(args);
        return true;
      },
    },
    lifecycle: {
      async issueState(binding) {
        attempt = binding;
        return nonce;
      },
      async consumeState(binding, state) {
        assert.deepEqual(binding, attempt);
        attempt = null;
        return state === nonce;
      },
      async claimExchange(binding) {
        return { binding, claimId: "fixture-claim" };
      },
      async allowsBusiness(account) {
        approved.push(account);
        return account.businessId === "fixture-business";
      },
      async acceptGrant(...args) {
        writes.push(args);
        return true;
      },
    },
    async fetchImpl(url, init) {
      requests.push({ url: String(url), ...init });
      if (row.provider === "x")
        return Response.json(
          requests.length === 1
            ? {
                token_type: "Bearer",
                access_token: "fixture-access",
                expires_in: 3600,
                scope: row.verifiedScopes.join(" "),
              }
            : { data: { id: "1234" } },
        );
      return Response.json({
        code: 0,
        data: [
          {
            token_type: "Bearer",
            access_token: "fixture-access",
            refresh_token: "fixture-refresh",
            expires_in: 86400,
            refresh_token_expires_in: 864000,
            open_id: "fixture-business",
            scope,
          },
          { app_id: "123", creator_id: "fixture-business", scope },
          { has_advanced_access: true },
        ][requests.length - 1],
      });
    },
  };
  const reference = `secret://${row.tenantId}/connections/${row.connectionId}/${row.provider}/oauth/${pinned.revisionId}/client-secret`;
  return { apps, deps, pinned, reads, requests, writes, approved, reference };
}

test("default off, disabled or missing approvals never yield a registration or trusted reference", (t) => {
  const load = file(t);
  assert.throws(
    () => loadChannelOAuthApps("").registration(stage(x)),
    unavailable,
  );
  for (const [row, field] of [
    [x, "enabled"],
    [x, "meteredApproved"],
    [tiktok, "enabled"],
    [tiktok, "businessMessagingApproved"],
    [tiktok, "privacyReviewPassed"],
    [tiktok, "accountsApiApproved"],
    [tiktok, "regionalEligibilityVerified"],
  ]) {
    const apps = load([{ ...row, [field]: false }]);
    assert.throws(() => apps.registration(stage(row)), unavailable);
    assert.deepEqual(apps.trustedExactReferences(), new Set());
  }
});

test("reject ambiguous ownership, malformed approvals, untrusted destinations, paths and signing fields", (t) => {
  const load = file(t);
  const invalid = /^CHANNEL_OAUTH_APPS_FILE invalid(?: at apps\.\d+)?$/u;
  assert.throws(() => load([x], 2), { message: invalid });
  for (const rows of [
    [x, x],
    [x, { ...x, version: 3 }],
    [x, { ...tiktok, connectionId: x.connectionId }],
    [{ ...x, tenantId: "../other" }],
    [{ ...x, clientSecret: fixtureSecret }],
    [{ ...x, secretReference: "secret://other/oauth" }],
    [{ ...x, mode: "public", signing: { kind: "oauth1" } }],
    [{ ...x, redirectUri: "http://portal.example.test/x" }],
    [{ ...x, redirectUri: x.redirectUri + "/secret%3A%2F%2Fother" }],
    [{ ...x, meteredApproved: "true" }],
    [{ ...x, verifiedScopes: ["tweet.read", "users.read", "dm.write"] }],
    [{ ...x, accountId: "wrong" }],
    [{ ...tiktok, accountsApiApproved: undefined }],
    [{ ...tiktok, apiBaseUrl: "https://other.example.test" }],
    [{ ...tiktok, redirectUri: redirectUri + "different/" }],
    [
      {
        ...tiktok,
        authorizationUrl: tiktok.authorizationUrl + "&state=untrusted",
      },
    ],
    [
      {
        ...tiktok,
        authorizationUrl: tiktok.authorizationUrl.replace(
          "www.tiktok.com",
          "example.test",
        ),
      },
    ],
    [
      {
        ...tiktok,
        authorizationUrl: tiktok.authorizationUrl.replace(
          "fixture-key",
          "secret%3A%2F%2Fother",
        ),
      },
    ],
  ])
    assert.throws(() => load(rows), { message: invalid });
});

test("only exact server scope can select a staged registration, even with sibling tenants and providers", (t) => {
  const load = file(t);
  const apps = load([x, tiktok, { ...x, tenantId: uuid(6) }]);
  assert.equal(apps.trustedExactReferences().size, 3);
  const receipt = stage(x);
  const selected = apps.registration(receipt);
  assert.deepEqual(Object.keys(selected), ["provider", "revisionId"]);
  assert.equal(selected.provider, "x");
  assert.match(selected.revisionId, /^[a-f0-9]{64}$/u);
  assert.equal(JSON.stringify(apps), "{}");
  const pinned = { ...receipt, ...selected };
  for (const change of [
    { tenantId: uuid(6) },
    { connectionId: tiktok.connectionId },
    { version: 1 },
    { provider: "tiktok" },
    { state: "ACTIVE" },
    { channelType: "TIKTOK" },
    { revisionId: "a".repeat(64) },
    { redirectUri },
    { approved: true },
    { reference: "secret://unexpected" },
  ])
    assert.throws(
      () => apps.x({ scope: { ...pinned, ...change } }),
      unavailable,
    );
  assert.throws(() => apps.tiktok({ scope: pinned }), unavailable);
  for (const change of [
    { rotationId: uuid(9) },
    { accountId: null },
    { clientId: "other" },
    { mode: "public" },
    { verifiedScopes: x.verifiedScopes.slice(0, 2) },
    { redirectUri: x.redirectUri + "/new" },
  ])
    assert.throws(
      () => load([{ ...x, ...change }]).x({ scope: pinned }),
      unavailable,
    );
});

test("recheck authorized receipt before either provider can start", async (t) => {
  for (const row of [x, tiktok]) {
    const f = fixture(t, row);
    const client = f.apps[row.provider](f.deps);
    for (const change of [
      { tenantId: uuid(6) },
      { actorId: uuid(7) },
      { connectionId: uuid(8) },
      { version: 3 },
      { provider: "telegram" },
      { state: "ACTIVE" },
      { revisionId: "0".repeat(64) },
    ]) {
      f.deps.authorize = async () => ({ ...f.pinned, ...change });
      await assert.rejects(
        row === x ? client.start() : client.begin(),
        /failed/u,
      );
    }
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
  }
});

test("X public PKCE never touches a secret and confidential PKCE uses only its exact sidecar value", async (t) => {
  const sidecarReads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, "https://sidecar.example.test/v1/resolve");
    sidecarReads.push(JSON.parse(init.body));
    return Response.json({ value: fixtureSecret });
  });
  for (const mode of ["public", "confidential"]) {
    const confidential = mode === "confidential";
    const f = fixture(t, {
      ...x,
      mode,
      accountId: confidential ? x.accountId : null,
    });
    const trusted = f.apps.trustedExactReferences();
    assert.deepEqual([...trusted], confidential ? [f.reference] : []);
    f.deps.secrets = new SidecarSecretResolver(
      "https://sidecar.example.test",
      "fixture",
      true,
      trusted,
    );
    const client = f.apps.x(f.deps);
    const link = new URL(await client.start());
    assert.equal(link.searchParams.get("redirect_uri"), x.redirectUri);
    assert.equal(link.searchParams.get("scope"), x.verifiedScopes.join(" "));
    assert.equal(link.searchParams.get("code_challenge_method"), "S256");
    assert.doesNotMatch(link.href, /secret|synthetic-confidential/iu);
    const result = await client.callback(
      callback(link.searchParams.get("state")),
    );
    assert.deepEqual(result, {
      accountId: "1234",
      scopes: x.verifiedScopes,
      expiresAt: f.deps.now() + 3600000,
    });
    assert.equal(f.writes[0][1].revision, f.pinned.revisionId);
    assert.equal(
      f.requests[0].headers.get("authorization"),
      confidential
        ? "Basic " +
            Buffer.from(x.clientId + ":" + fixtureSecret).toString("base64")
        : null,
    );
    assert.equal(
      f.requests[0].body.get("client_id"),
      confidential ? null : x.clientId,
    );
    assert.deepEqual(
      sidecarReads,
      confidential
        ? [{ reference: f.reference }, { reference: f.reference }]
        : [],
    );
  }
});

test("X stale transaction and authorization revoked at consume block the next secret read", async (t) => {
  for (const stale of [true, false]) {
    const f = fixture(t, x);
    const client = f.apps.x(f.deps);
    const link = new URL(await client.start());
    const consume = f.deps.store.consume;
    f.deps.store.consume = async () => {
      const attempt = await consume();
      if (stale) return { ...attempt, configHash: "0".repeat(64) };
      f.deps.authorize = async () => null;
      return attempt;
    };
    await assert.rejects(
      client.callback(callback(link.searchParams.get("state"))),
      /unavailable|storage failed/u,
    );
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.requests, []);
  }
});

test("TikTok defers the exact secret until exchange and separately verifies the new account", async (t) => {
  const f = fixture(t, tiktok);
  const client = f.apps.tiktok(f.deps);
  const link = new URL(await client.begin());
  link.searchParams.delete("state");
  link.searchParams.delete("disable_auto_auth");
  assert.equal(link.href, tiktok.authorizationUrl);
  assert.deepEqual(f.reads, []);
  const result = await client.complete(callback());
  assert.deepEqual(result, { businessId: "fixture-business" });
  assert.deepEqual(f.reads, [
    [
      f.reference,
      { kind: "exact", expectedReference: f.reference },
      { bypassCache: true },
    ],
  ]);
  assert.equal(f.approved[0].businessId, result.businessId);
  assert.equal(f.requests.length, 3);
  assert.equal(JSON.parse(f.requests[0].body).client_secret, fixtureSecret);
  assert.equal(f.writes[0][0].revisionId, f.pinned.revisionId);
});

test("TikTok app approval never substitutes for regional and account policy", async (t) => {
  for (const businessId of ["fixture-business", null]) {
    const f = fixture(t, { ...tiktok, businessId });
    f.deps.lifecycle.allowsBusiness = async () => false;
    const client = f.apps.tiktok(f.deps);
    if (businessId) {
      await assert.rejects(client.begin(), /approval or configuration failed/u);
      assert.deepEqual(f.reads, []);
    } else {
      await client.begin();
      await assert.rejects(
        client.complete(callback()),
        /identity or scope verification failed/u,
      );
      assert.equal(f.requests.length, 1);
    }
    assert.deepEqual(f.writes, []);
  }
});

test("TikTok mismatched exchange claims or revocation block secret access", async (t) => {
  for (const change of [
    { actorId: uuid(6) },
    { connectionId: uuid(7) },
    { tenantId: uuid(8) },
    { provider: "x" },
    { appId: "999" },
    { businessId: "other" },
    { revisionId: "other" },
    { redirectUri: x.redirectUri },
    { authorizationUrl: tiktok.authorizationUrl + "&state=untrusted" },
    null,
  ]) {
    const f = fixture(t, tiktok);
    const client = f.apps.tiktok(f.deps);
    await client.begin();
    f.deps.lifecycle.claimExchange = async (binding) => {
      if (!change) f.deps.authorize = async () => null;
      return { binding: { ...binding, ...change }, claimId: "claim" };
    };
    await assert.rejects(client.complete(callback()), /exchange failed/u);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
  }
});

test("sidecar failures, aliases and ambiguous records never reach authorization output or errors", async (t) => {
  for (const row of [x, tiktok]) {
    const f = fixture(t, row);
    const client = f.apps[row.provider](f.deps);
    for (const value of [
      null,
      { value: f.reference },
      { value: fixtureSecret, hmacKey: "legacy" },
      { accessToken: "other" },
    ]) {
      f.deps.secrets.resolve = async () => {
        if (!value) throw new Error(f.reference + fixtureSecret);
        return value;
      };
      if (row === tiktok) await client.begin();
      await assert.rejects(
        row === x ? client.start() : client.complete(callback()),
        {
          message:
            row === x
              ? "X OAuth storage failed"
              : "TikTok OAuth exchange failed",
        },
      );
    }
    assert.deepEqual(f.requests, []);
  }
});

test("a stage revoked during sidecar I/O cannot issue state or send credentials", async (t) => {
  for (const row of [x, tiktok]) {
    const f = fixture(t, row);
    const client = f.apps[row.provider](f.deps);
    f.deps.secrets.resolve = async () => {
      f.deps.authorize = async () => null;
      return { value: fixtureSecret };
    };
    if (row === tiktok) await client.begin();
    await assert.rejects(
      row === x ? client.start() : client.complete(callback()),
      /failed/u,
    );
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.writes, []);
  }
});

for (const row of [x, tiktok]) {
  test(`${row.provider} rejects app revocation during exchange before persistence`, async (t) => {
    for (const change of [{ enabled: false }, { rotationId: uuid(9) }]) {
      const f = fixture(t, row);
      const load = file(t);
      let current = load([row]);
      f.deps.authorize = async () => ({
        ...stage(row),
        ...current.registration(stage(row)),
      });
      const fetch = f.deps.fetchImpl;
      f.deps.fetchImpl = async (...args) => {
        current = load([{ ...row, ...change }]);
        return fetch(...args);
      };
      const client = f.apps[row.provider](f.deps);
      const link = new URL(await (row === x ? client.start() : client.begin()));
      const query = callback(link.searchParams.get("state"));
      await assert.rejects(
        row === x ? client.callback(query) : client.complete(query),
        row === x ? /storage failed/u : /grant acceptance failed/u,
      );
      assert.equal(f.requests.length, row === x ? 2 : 3);
      assert.deepEqual(f.writes, []);
    }
  });
}
