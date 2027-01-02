import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  reserveMessagingProviderIdentity,
  confirmMessagingProviderIdentity,
} from "../services/control-api/dist/messaging-provider-identity.js";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { isOwnedSecretReference } from "../packages/core/dist/secret-reference.js";
import { bindChannelOAuthRefresh } from "../services/control-api/dist/channel-oauth-refresh.js";
import { refreshDatabase } from "./support/channel-refresh.fixture.mjs";
import { loadChannelOAuthApps } from "../services/connector-worker/dist/services/connector-worker/src/channel-oauth-apps.js";
import { SidecarSecretResolver } from "../services/connector-worker/dist/services/connector-worker/src/secrets.js";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const base = {
  enabled: true,
  tenantId: uuid(1),
  connectionId: uuid(2),
  version: 2,
  rotationId: uuid(3),
  accountApprovalId: uuid(9),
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
  return (apps, schemaVersion = 1, accounts = []) => {
    writeFileSync(path, JSON.stringify({ schemaVersion, apps, accounts }));
    return loadChannelOAuthApps(path);
  };
}

const now = Date.UTC(2026, 0, 1);
function fixture(t, row, overrides = {}) {
  const load = file(t);
  const apps = load([row]);
  const receipt = stage(row);
  const pinned = { ...receipt, ...apps.registration(receipt) };
  const evidence = {
    tenantId: row.tenantId,
    connectionId: row.connectionId,
    version: row.version,
    provider: row.provider,
    revisionId: pinned.revisionId,
    approvalId: row.accountApprovalId,
    consentVerified: true,
    validFromMs: now,
    expiresAtMs: now + 600000,
    revoked: false,
    ...(row.provider === "x"
      ? {
          accountId: "1234",
          scopes: [...row.verifiedScopes].reverse(),
          meteredApproved: true,
          appEntitled: true,
        }
      : {
          businessId: "fixture-business",
          signupCountry: "SA",
          signupRegion: "REST_OF_WORLD",
          ownerOver18: true,
          usReviewPassed: false,
          usdsAddendumSigned: false,
        }),
    ...overrides,
  };
  const replace = (changes = {}, app = row) =>
    load([app], 1, changes === null ? [] : [{ ...evidence, ...changes }]);
  replace();
  const reads = [],
    requests = [],
    writes = [],
    approved = [];
  let attempt;
  const deps = {
    scope: pinned,
    authorize: async () => pinned,
    now: () => now,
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
                ...(row.verifiedScopes.includes("offline.access")
                  ? { refresh_token: "fixture-refresh" }
                  : {}),
              }
            : { data: { id: "1234" } },
        );
      const initial = String(url).endsWith("/oauth2/token/");
      return Response.json({
        code: 0,
        data: [
          {
            token_type: "Bearer",
            access_token: initial ? "fixture-initial" : "fixture-access",
            refresh_token: initial ? "fixture-old" : "fixture-refresh",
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
  return {
    apps,
    deps,
    pinned,
    reads,
    requests,
    writes,
    approved,
    reference,
    replace,
    load,
    evidence,
    attempt: () => attempt,
  };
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

for (const row of [x, tiktok, { ...tiktok, businessId: "fixture-business" }]) {
  test(`${row.provider} rejects app revocation during exchange before persistence (${row === tiktok ? "initial" : "bound"})`, async (t) => {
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
        row === x
          ? /storage failed/u
          : row === tiktok
            ? /identity or scope verification failed/u
            : /grant acceptance failed/u,
      );
      assert.equal(f.requests.length, row === x ? 2 : row === tiktok ? 1 : 3);
      assert.deepEqual(f.writes, []);
    }
  });
}

async function flow(f) {
  const { apps, deps, pinned } = f;
  const isX = pinned.provider === "x";
  const client = apps[pinned.provider](deps);
  const link = new URL(await (isX ? client.start() : client.begin()));
  return () =>
    isX
      ? client.callback(callback(link.searchParams.get("state")))
      : client.complete(callback());
}

test("attempt registration projects the protocol binding and always rereads the app", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const row of [x, tiktok]) {
    const f = fixture(t, row);
    const receipt = stage(row);
    const { revisionId, provider } = f.pinned;
    const registration = f.apps.attemptRegistration(receipt);
    assert.deepEqual(f.reads, []);
    await flow(f);
    assert.deepEqual(
      registration,
      row === x
        ? { provider, revisionId, configHash: f.attempt().configHash }
        : {
            provider,
            revisionId,
            appId: tiktok.appId,
            authorizationUrl: tiktok.authorizationUrl,
            redirectUri,
            businessId: null,
          },
    );
    if (row === tiktok)
      assert.deepEqual(f.attempt(), {
        tenantId: receipt.tenantId,
        connectionId: receipt.connectionId,
        actorId: receipt.actorId,
        ...registration,
      });
    assert.throws(
      () => f.apps.attemptRegistration({ ...receipt, approved: true }),
      unavailable,
    );
    const rotated = { ...row, accountApprovalId: uuid(11) };
    f.replace({}, rotated);
    assert.throws(() => f.apps.attemptRegistration(receipt), unavailable);
    const next = f.apps.registration(receipt);
    assert.notEqual(next.revisionId, revisionId);
    f.replace(
      { revisionId: next.revisionId, approvalId: rotated.accountApprovalId },
      rotated,
    );
    assert.equal(
      f.apps.attemptRegistration(receipt).revisionId,
      next.revisionId,
    );
    assert.throws(() => f.apps[provider](f.deps), unavailable);
    f.load([]);
    assert.throws(() => f.apps.attemptRegistration(receipt), unavailable);
  }
});

test("account proof is scoped, independent, expiring and revocable on every transaction read", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const row of [x, tiktok]) {
    const f = fixture(t, row);
    const linkedId = row === x ? "1234" : "fixture-business";
    const check = () => f.apps.accountProof(f.pinned, linkedId);
    assert.deepEqual(check(), {
      approvalId: row.accountApprovalId,
      expiresAtMs: f.evidence.expiresAtMs,
      registrationVersion: row.version,
    });
    assert.throws(
      () =>
        f.apps.accountProof(
          { ...f.pinned, version: row.version + 1 },
          linkedId,
        ),
      unavailable,
    );
    assert.throws(() => f.apps.accountProof(f.pinned, "other"), unavailable);
    assert.throws(() => f.apps.accountProof(f.pinned, undefined), unavailable);
    assert.throws(
      () => f.apps.accountProof({ ...f.pinned, account: f.evidence }, linkedId),
      unavailable,
    );
    for (const changes of [
      null,
      { approvalId: uuid(8) },
      { revoked: true },
      { consentVerified: false },
      { revisionId: "b".repeat(64) },
      { version: 3 },
      { validFromMs: now + 1 },
      { validFromMs: now - 1, expiresAtMs: now },
    ]) {
      f.replace(changes);
      assert.throws(check, unavailable);
      assert.throws(() => f.apps.attemptRegistration(stage(row)), unavailable);
    }
    for (const changes of [
      { tenantId: uuid(7) },
      { connectionId: uuid(8) },
      { expiresAtMs: now },
      { validFromMs: undefined },
      { consentVerified: undefined },
      { revoked: "false" },
      { accessToken: "synthetic" },
      { signupLocationVerified: true },
    ])
      assert.throws(
        () => f.replace(changes),
        /CHANNEL_OAUTH_APPS_FILE invalid/u,
      );
    assert.throws(
      () => f.load([row], 1, [f.evidence, f.evidence]),
      /invalid at accounts.1/u,
    );
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
  }
});

test("X requires independent account consent, exact scopes, metering and entitlement before secret access", async (t) => {
  for (const changes of [
    { accountId: "2345" },
    { meteredApproved: false },
    { appEntitled: false },
    { scopes: ["users.read", "tweet.read"] },
    { scopes: [...x.verifiedScopes, "dm.write"] },
    { consentVerified: false },
    { revoked: true },
  ]) {
    const f = fixture(t, x, changes);
    await assert.rejects(f.apps.x(f.deps).start(), /storage failed/u);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
    assert.equal(f.attempt(), undefined);
  }
});

test("TikTok requires actual eligible signup country, over-18 holder, and both US reviews", async (t) => {
  for (const changes of [
    { ownerOver18: false },
    { ownerOver18: undefined },
    { signupRegion: undefined },
  ])
    assert.throws(
      () => fixture(t, tiktok, changes),
      /CHANNEL_OAUTH_APPS_FILE invalid/u,
    );
  for (const signupCountry of ["ZZ", "UK", "REST_OF_WORLD", undefined])
    assert.throws(
      () => fixture(t, tiktok, { signupCountry }),
      /CHANNEL_OAUTH_APPS_FILE invalid/u,
    );
  for (const changes of [
    ...["DE", "IS", "LI", "NO", "GB", "CH", "GF"].map((signupCountry) => ({
      signupCountry,
      usReviewPassed: true,
      usdsAddendumSigned: true,
    })),
    { signupCountry: "US", usReviewPassed: true, usdsAddendumSigned: true },
    { signupCountry: "US", signupRegion: "US", usReviewPassed: true },
    { signupCountry: "US", signupRegion: "US", usdsAddendumSigned: true },
    {
      signupCountry: "US",
      signupRegion: "US",
      usdsAddendumSigned: undefined,
      usReviewPassed: true,
    },
    { businessId: "other" },
  ]) {
    const f = fixture(
      t,
      { ...tiktok, businessId: "fixture-business" },
      changes,
    );
    await assert.rejects(
      f.apps.tiktok(f.deps).begin(),
      /approval or configuration failed/u,
    );
    assert.equal(f.attempt(), undefined);
    assert.deepEqual(f.reads, []);
  }
  const f = fixture(t, tiktok, {
    signupCountry: "US",
    signupRegion: "US",
    usReviewPassed: true,
    usdsAddendumSigned: true,
  });
  assert.deepEqual(await (await flow(f))(), { businessId: "fixture-business" });
});

test("initial binding checks the provider-confirmed user, never callback account fields or flags", async (t) => {
  for (const row of [{ ...x, accountId: null }, tiktok]) {
    const f = fixture(
      t,
      row,
      row === tiktok ? { businessId: "other" } : { accountId: "9876" },
    );
    const complete = await flow(f);
    await assert.rejects(
      complete(),
      /storage failed|identity or scope verification failed/u,
    );
    assert.equal(f.requests.length, row === tiktok ? 1 : 2);
    assert.deepEqual(f.writes, []);
  }
});

test("rotation while consuming state or resolving the secret prevents any provider request", async (t) => {
  for (const row of [x, tiktok]) {
    for (const boundary of ["consume", "secret"]) {
      const f = fixture(t, row);
      const complete = await flow(f);
      const [target, method] =
        boundary === "secret"
          ? [f.deps.secrets, "resolve"]
          : row === x
            ? [f.deps.store, "consume"]
            : [f.deps.lifecycle, "consumeState"];
      const original = target[method];
      target[method] = async (...args) => {
        const value = await original(...args);
        f.replace({}, { ...row, rotationId: uuid(12) });
        return value;
      };
      await assert.rejects(complete(), /failed/u);
      assert.deepEqual(f.requests, []);
      assert.deepEqual(f.writes, []);
    }
  }
});

test("grant acceptance rechecks app, unchanged account proof, expiry and revocation after provider verification", async (t) => {
  for (const row of [x, tiktok]) {
    for (const change of [
      "app",
      "replacement",
      "consent",
      "revocation",
      "expired",
      "missing",
    ]) {
      const f = fixture(t, row);
      let clock = now;
      f.deps.now = () => clock;
      const request = f.deps.fetchImpl;
      const count = row === x ? 2 : 3;
      f.deps.fetchImpl = async (...args) => {
        const result = await request(...args);
        if (f.requests.length === count) {
          if (change === "app") f.replace({}, { ...row, rotationId: uuid(12) });
          if (change === "replacement")
            f.replace({ expiresAtMs: f.evidence.expiresAtMs + 1 });
          if (change === "consent") f.replace({ consentVerified: false });
          if (change === "revocation") f.replace({ revoked: true });
          if (change === "expired") clock = f.evidence.expiresAtMs;
          if (change === "missing") f.replace(null);
        }
        return result;
      };
      const complete = await flow(f);
      await assert.rejects(
        complete(),
        /storage failed|grant acceptance failed/u,
      );
      assert.equal(f.requests.length, count);
      assert.deepEqual(f.writes, []);
    }
  }
});

test("an existing client cannot issue or consume state after app rotation", async (t) => {
  for (const row of [{ ...x, mode: "public" }, tiktok]) {
    const f = fixture(t, row);
    const client = f.apps[row.provider](f.deps);
    const complete = await flow(f);
    const attempt = f.attempt();
    f.replace({}, { ...row, rotationId: uuid(12) });
    await assert.rejects(
      row === tiktok ? client.begin() : client.start(),
      /failed/u,
    );
    await assert.rejects(complete(), /failed/u);
    assert.equal(f.attempt(), attempt);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
  }
});

test("installation reservation uses the pinned app and live approval on both sides of a grant", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const conflict = (e) => e.getStatus?.() === 409 && !e.cause;
  const intent = { action: "BIND" };
  for (const row of [x, tiktok]) {
    const f = fixture(t, row);
    const binding = {
      tenantId: row.tenantId,
      connectionId: row.connectionId,
      connectionVersion: String(row.version),
      revisionId: null,
    };
    const identity = {
      registration: f.pinned,
      apps: f.apps,
      provider: row.provider,
      ...(row === x
        ? { accountId: "1234" }
        : { businessId: "fixture-business" }),
    };
    const tuple =
      row === x ? ["x", "1234"] : ["tiktok", row.appId, "fixture-business"];
    const expected = createHash("sha256")
      .update(JSON.stringify(tuple))
      .digest("hex");
    const claimId = uuid(10);
    let calls = 0;
    const client = {
      async query(_sql, args) {
        calls++;
        assert.equal(args[5], expected);
        return { rows: [{ claimId, status: "STARTED" }] };
      },
    };
    const reserve = (evidence) =>
      reserveMessagingProviderIdentity(client, binding, evidence, intent);
    await assert.rejects(
      reserve({
        ...identity,
        accountId: "01234",
        businessId: "Fixture-business",
      }),
      conflict,
    );
    assert.deepEqual(await reserve(identity), { claimId, status: "STARTED" });
    f.replace({ revoked: true });
    await assert.rejects(
      confirmMessagingProviderIdentity(
        client,
        binding,
        identity,
        intent,
        claimId,
      ),
      conflict,
    );
    f.replace({}, { ...row, rotationId: uuid(11) });
    await assert.rejects(reserve(identity), conflict);
    assert.equal(calls, 1);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
  }
});

const offline = {
  ...x,
  accountId: null,
  verifiedScopes: [...x.verifiedScopes, "offline.access"],
};
const refreshDenied = { message: "Channel OAuth refresh unavailable" };
function rotation(t, app, refreshToken = "fixture-old") {
  const isX = app.provider === "x";
  const f = fixture(
    t,
    app,
    isX ? {} : { consentedScope: scope, hasAdvancedAccess: true },
  );
  const {
    tenantId,
    connectionId,
    actorId,
    provider,
    revisionId: registrationDigest,
  } = f.pinned;
  const target = {
    tenantId,
    actorId,
    connectionId,
    provider,
    registrationDigest,
    revisionId: uuid(20),
    version: 8,
  };
  const oauth = {
    provider,
    registrationDigest,
    registrationVersion: app.version,
    approvalId: app.accountApprovalId,
    primaryId: uuid(21),
    refreshId: uuid(22),
    expiresAtMs: now - 1,
    ...(isX
      ? {
          clientId: app.clientId,
          mode: app.mode,
          accountId: f.evidence.accountId,
          scopes: app.verifiedScopes,
        }
      : {
          appId: app.appId,
          businessId: f.evidence.businessId,
          scope,
          refreshTokenExpiresAtMs: now + 120000,
          hasAdvancedAccess: true,
        }),
  };
  const locked = { scope: structuredClone(target), oauth };
  const principal = {
    tenantId,
    userId: actorId,
    role: "tenant_owner",
    authenticationMethods: ["mfa"],
    authenticatedAt: now / 1000,
  };
  const slot = (id) =>
    `secret://${tenantId}/connections/${connectionId}/${provider}/${id}`;
  const row = {
    oauth: structuredClone(oauth),
    provider_connection_id: isX ? oauth.accountId : oauth.businessId,
    secret_reference: slot(oauth.primaryId),
    refresh_claim_sha256: null,
  };
  const stages = [],
    publications = [],
    claims = [];
  const options = {
    db: refreshDatabase(principal, row, now),
    requestId: uuid(30),
    principal,
    async resolve(reference, owner, flags) {
      assert.equal(reference, slot(oauth.refreshId));
      assert.ok(isOwnedSecretReference(reference, owner));
      assert.deepEqual(flags, { bypassCache: true });
      assert.match(row.refresh_claim_sha256, /^[a-f0-9]{64}$/u);
      claims.push(reference);
      return { value: refreshToken };
    },
    async stage(receipt, pair) {
      stages.push({ receipt, pair });
      return {
        primaryId: uuid(23),
        refreshId: uuid(24),
        async publish(_, next) {
          publications.push(next);
          Object.assign(row, {
            oauth: next,
            secret_reference: slot(next.primaryId),
            refresh_claim_sha256: null,
          });
          return uuid(25);
        },
      };
    },
  };
  const deps = {
    scope: target,
    authorize: async () => locked,
    now: f.deps.now,
    secrets: f.deps.secrets,
    fetchImpl: f.deps.fetchImpl,
    bind: (binding) => bindChannelOAuthRefresh({ ...options, ...binding }),
  };
  return {
    ...f,
    deps,
    locked,
    row,
    options,
    stages,
    publications,
    claims,
    refresh: () => f.apps.refresh(deps),
  };
}

test("TikTok rotates through the real binder, with separate publication, registration and credential identities", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const setup = fixture(t, tiktok);
  const complete = await flow(setup);
  await complete();
  const [[account, grant]] = setup.writes;
  assert.equal(grant.refreshToken, "fixture-old");
  const proof = setup.apps.accountProof(setup.pinned, account.businessId);
  const f = rotation(t, tiktok, grant.refreshToken);
  const { oauth } = f.locked;
  // Adopt only the verified grant metadata. The approval is independent.
  Object.assign(oauth, {
    registrationVersion: proof.registrationVersion,
    approvalId: proof.approvalId,
    registrationDigest: account.revisionId,
    appId: account.appId,
    businessId: account.businessId,
    scope: grant.scope,
    expiresAtMs: grant.expiresAtMs,
    refreshTokenExpiresAtMs: grant.refreshTokenExpiresAtMs,
    hasAdvancedAccess: grant.hasAdvancedAccess,
  });
  f.row.oauth = structuredClone(oauth);
  for (const missing of ["consentedScope", "hasAdvancedAccess"]) {
    f.replace({ [missing]: undefined });
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(f.row.refresh_claim_sha256, null);
    assert.deepEqual([f.claims, f.reads, f.requests], [[], [], []]);
  }
  f.replace();
  assert.deepEqual(await f.refresh(), { businessId: oauth.businessId });
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.reads, [
    [
      f.reference,
      { kind: "exact", expectedReference: f.reference },
      { bypassCache: true },
    ],
  ]);
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[0].url, /tt_user\/oauth2\/refresh_token\/$/u);
  assert.deepEqual(JSON.parse(f.requests[0].body), {
    client_id: tiktok.appId,
    client_secret: fixtureSecret,
    grant_type: "refresh_token",
    refresh_token: "fixture-old",
  });
  assert.deepEqual(f.stages, [
    {
      receipt: f.deps.scope,
      pair: { accessToken: "fixture-access", refreshToken: "fixture-refresh" },
    },
  ]);
  assert.deepEqual(f.publications, [
    {
      ...oauth,
      primaryId: uuid(23),
      refreshId: uuid(24),
      expiresAtMs: now + 86400000,
      refreshTokenExpiresAtMs: now + 864000000,
      scope: scope.split(",").sort().join(","),
    },
  ]);
  await assert.rejects(f.refresh(), refreshDenied);
  assert.equal(f.claims.length, 1);
  assert.equal(f.requests.length, 3);
});

test("X refresh claims the exact approved offline grant before any client secret and uses no callback", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const mode of ["public", "confidential"]) {
    const f = rotation(t, { ...offline, mode });
    const { oauth } = f.locked;
    const claims = [],
      commits = [];
    f.deps.bind = (binding) => ({
      async claimRefresh(grant) {
        assert.deepEqual(f.reads, []);
        claims.push(grant);
        assert.equal(binding.evidence().registration.appEntitled, true);
        return {
          ...grant,
          claimId: "c".repeat(43),
          refreshToken: "fixture-old",
        };
      },
      async commit(proof, pair) {
        commits.push({ proof, pair });
        return true;
      },
    });
    assert.deepEqual(await f.refresh(), {
      accountId: oauth.accountId,
      scopes: oauth.scopes,
      expiresAt: now + 3600000,
    });
    assert.deepEqual(claims, [
      {
        tenantId: offline.tenantId,
        connectionId: offline.connectionId,
        revision: oauth.primaryId,
        clientId: offline.clientId,
        mode,
        accountId: oauth.accountId,
        scopes: [...oauth.scopes].sort(),
      },
    ]);
    assert.equal(f.requests.length, 2);
    const [request] = f.requests;
    assert.equal(request.body.get("grant_type"), "refresh_token");
    assert.equal(request.body.get("refresh_token"), "fixture-old");
    assert.equal(request.body.has("code"), false);
    assert.equal(
      request.headers.get("authorization"),
      mode === "public"
        ? null
        : "Basic " +
            Buffer.from(offline.clientId + ":" + fixtureSecret).toString(
              "base64",
            ),
    );
    assert.deepEqual(
      f.reads.map(([ref]) => ref),
      mode === "public" ? [] : [f.reference],
    );
    assert.equal(commits.length, 1);
    assert.match(commits[0].proof.claimId, /^[\w-]{43}$/u);
    assert.equal(commits[0].pair.revision, oauth.primaryId);
    assert.equal(commits[0].pair.refreshToken, "fixture-refresh");
  }
});

test("the real X binder requires an active catalog descriptor before claim and publication", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = rotation(t, offline);
  if (!providerCapabilities.x) {
    await assert.rejects(f.refresh(), refreshDenied);
    assert.deepEqual(
      [f.claims, f.reads, f.requests, f.publications],
      [[], [], [], []],
    );
    return;
  }
  assert.equal((await f.refresh()).accountId, f.locked.oauth.accountId);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.publications, [
    {
      ...f.locked.oauth,
      primaryId: uuid(23),
      refreshId: uuid(24),
      scopes: [...offline.verifiedScopes].sort(),
      expiresAtMs: now + 3600000,
    },
  ]);
});

test("online-only X, unauthorized scopes, wrong principal and stale publication fail before secret or provider I/O", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const online = rotation(t, x);
  delete online.locked.oauth.refreshId;
  let binds = 0;
  online.deps.bind = () => binds++;
  await assert.rejects(online.refresh(), refreshDenied);
  assert.equal(binds, 0);
  assert.deepEqual(online.reads, []);
  for (const app of [offline, tiktok]) {
    for (const change of [
      { tenantId: uuid(7) },
      { actorId: uuid(7) },
      { connectionId: uuid(7) },
      { revisionId: uuid(7) },
      { version: 9 },
      { registrationDigest: "a".repeat(64) },
    ]) {
      const f = rotation(t, app);
      Object.assign(f.locked.scope, change);
      await assert.rejects(f.refresh(), refreshDenied);
      assert.deepEqual([f.reads, f.requests, f.claims], [[], [], []]);
    }
    for (const change of [
      { registrationVersion: 3 },
      { registrationDigest: "0".repeat(64) },
      { approvalId: uuid(8) },
      { primaryId: uuid(20) },
      { refreshId: uuid(20) },
      ...(app === offline
        ? [
            { accountId: "123" },
            { clientId: "other" },
            { mode: "public" },
            { scopes: ["tweet.read", "users.read", "offline.access"] },
          ]
        : [
            { businessId: "other" },
            { appId: "456" },
            { scope: scope + ",extra" },
            { refreshTokenExpiresAtMs: now },
          ]),
    ]) {
      const f = rotation(t, app);
      Object.assign(f.locked.oauth, change);
      f.deps.bind = () => binds++;
      await assert.rejects(f.refresh(), refreshDenied);
      assert.equal(binds, 0);
      assert.deepEqual([f.reads, f.requests], [[], []]);
    }
  }
  for (const change of [
    { tenantId: uuid(7) },
    { userId: uuid(7) },
    { role: "agent" },
  ]) {
    const f = rotation(t, tiktok);
    Object.assign(f.options.principal, change);
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(f.row.refresh_claim_sha256, null);
    assert.deepEqual(f.claims, []);
  }
});

test("TikTok refresh requires independent, current account consent within the registered scope", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const change of [
    null,
    { consentedScope: undefined },
    { consentVerified: false },
    { revoked: true },
    { hasAdvancedAccess: undefined },
    { hasAdvancedAccess: false },
    { validFromMs: now + 1 },
    { validFromMs: now - 1, expiresAtMs: now },
    { signupCountry: "GB" },
    { consentedScope: scope + ",other" },
  ]) {
    const f = rotation(t, tiktok);
    f.replace(change);
    if (change?.consentedScope) {
      f.row.oauth.scope = f.locked.oauth.scope = change.consentedScope;
    }
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(f.row.refresh_claim_sha256, null);
    assert.deepEqual([f.claims, f.reads, f.requests], [[], [], []]);
  }
});

test("revocation, expired approval and stale grants across waits stop the next outbound step", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [boundary, mutate, reads, requests] of [
    ["authorize", (f) => f.replace({ expiresAtMs: now + 700000 }), 0, 0],
    ["resolve", (f) => f.replace({ revoked: true }), 0, 0],
    ["client", (f) => f.replace({}, { ...tiktok, rotationId: uuid(12) }), 1, 0],
    [
      "client",
      (f) => {
        f.deps.authorize = async () => null;
      },
      1,
      0,
    ],
    [
      "client",
      (f) => {
        f.locked.oauth.primaryId = uuid(26);
      },
      1,
      0,
    ],
    [
      "token",
      (f) => {
        f.clock = now + 600000;
      },
      1,
      1,
    ],
    ["token", (f) => f.replace({ consentVerified: false }), 1, 1],
    [
      "profile",
      (f) => {
        f.locked.scope.version++;
      },
      1,
      3,
    ],
    ["stage", (f) => f.replace({ hasAdvancedAccess: false }), 1, 3],
  ]) {
    const f = rotation(t, tiktok);
    f.clock = now;
    f.deps.now = () => f.clock;
    const [obj, key] = {
      authorize: [f.deps, "authorize"],
      resolve: [f.options, "resolve"],
      client: [f.deps.secrets, "resolve"],
      token: [f.deps, "fetchImpl"],
      profile: [f.deps, "fetchImpl"],
      stage: [f.options, "stage"],
    }[boundary];
    const original = obj[key];
    obj[key] = async (...args) => {
      const value = await original(...args);
      if (boundary !== "profile" || f.requests.length === 3) {
        mutate(f);
      }
      return value;
    };
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(f.reads.length, reads, boundary);
    assert.equal(f.requests.length, requests, boundary);
    assert.equal(f.stages.length, Number(boundary === "stage"));
    assert.deepEqual(f.publications, []);
  }
});

test("missing and mismatched X claims or revoked metering never authorize client secret access", async (t) => {
  for (const change of [
    null,
    { revision: uuid(20) },
    { accountId: "321" },
    { tenantId: uuid(7) },
    { claimId: undefined },
    { refreshToken: "secret://unexpected" },
    {},
  ]) {
    const f = rotation(t, offline);
    f.deps.bind = () => ({
      async claimRefresh(expected) {
        if (change === null) return null;
        if (Object.keys(change).length === 0)
          f.replace({ meteredApproved: false });
        return {
          ...expected,
          claimId: "c".repeat(43),
          refreshToken: "fixture-old",
          ...change,
        };
      },
    });
    await assert.rejects(f.refresh(), refreshDenied);
    assert.deepEqual([f.reads, f.requests], [[], []]);
  }
});

test("client secret lookup rejects swapped scopes, reference aliases and unsafe diagnostics", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const result of [
    null,
    { value: "secret://unexpected" },
    { value: "bad secret" },
    { value: fixtureSecret, apiKey: "extra" },
  ]) {
    const f = rotation(t, tiktok);
    const bind = f.deps.bind;
    let rejected = false;
    f.deps.bind = (binding) =>
      bind({
        ...binding,
        async clientSecret(input) {
          await assert.rejects(
            binding.clientSecret({ ...input, tenantId: uuid(7) }),
            unavailable,
          );
          rejected = true;
          return binding.clientSecret(input);
        },
      });
    f.deps.secrets.resolve = async () => {
      if (!result) throw new Error(f.reference + fixtureSecret);
      return result;
    };
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(rejected, true);
    assert.equal(f.claims.length, 1);
    assert.deepEqual([f.requests, f.publications], [[], []]);
  }
});

for (const [change, consent, returned] of [
  ["expanded", scope, scope + ",optional"],
  ["reduced", scope + ",optional", scope],
  ["reordered", scope, scope.split(",").reverse().join(",")],
]) {
  test(`TikTok checks ${change} refresh scope before identity requests`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    const f = rotation(t, {
      ...tiktok,
      authorizationUrl: tiktok.authorizationUrl + "%2Coptional",
    });
    f.replace({ consentedScope: consent });
    f.row.oauth.scope = f.locked.oauth.scope = consent;
    const send = f.deps.fetchImpl;
    f.deps.fetchImpl = async (...args) => {
      const body = await (await send(...args)).json();
      body.data.scope = returned;
      return Response.json(body);
    };
    if (change === "reordered") {
      assert.equal((await f.refresh()).businessId, f.locked.oauth.businessId);
      assert.equal(f.requests.length, 3);
      assert.equal(f.publications.length, 1);
      return;
    }
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(f.requests.length, 1);
    assert.match(f.requests[0].url, /refresh_token\/$/u);
    assert.deepEqual([f.stages, f.publications], [[], []]);
  });
}

for (const [app, count] of [
  [offline, 1],
  [tiktok, 1],
  [tiktok, 2],
]) {
  test(`${app.provider} checks replacement expiry after reauthorization for identity request ${count}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    const f = rotation(t, app);
    const send = f.deps.fetchImpl;
    f.deps.fetchImpl = async (...args) => {
      const response = await send(...args);
      if (f.requests.length !== 1) return response;
      const body = await response.json();
      (body.data ?? body).expires_in = 1;
      return Response.json(body);
    };
    let clock = now;
    f.deps.now = () => clock;
    f.deps.authorize = async () => {
      if (f.requests.length === count) clock = now + 1000;
      return f.locked;
    };
    await assert.rejects(f.refresh(), refreshDenied);
    assert.equal(f.requests.length, count);
    assert.deepEqual([f.stages, f.publications], [[], []]);
  });
}
