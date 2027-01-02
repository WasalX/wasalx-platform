import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadChannelOAuthApps } from "../services/connector-worker/dist/services/connector-worker/src/channel-oauth-apps.js";
import { createXInboundRuntime } from "../services/connector-worker/dist/packages/connectors/src/x/runtime.js";
import { createTikTokRuntime } from "../services/connector-worker/dist/packages/connectors/src/tiktok/runtime.js";

const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const now = Date.UTC(2026, 0, 1);
const deployment = "https://webhooks.example.test";
const secret = "synthetic-webhook-key";
const denied = { message: "Channel subscription unavailable" };
const requested =
  "message.list.read,message.list.send,message.list.manage,user.account.type";

function fixture(t, provider) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const dir = mkdtempSync(join(tmpdir(), "subscription-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "apps.json");
  const owner = { tenantId: uuid(1), connectionId: uuid(2), provider };
  const channel = { ...owner, channelType: provider.toUpperCase() };
  const stage = {
    ...channel,
    actorId: uuid(3),
    version: 2,
    state: "PROVISIONING",
  };
  const redirectUri = "https://portal.example.test/oauth/";
  const x = provider === "x";
  const appId = "333";
  const accountId = "444";
  const businessId = "synthetic-business";
  const scopes = ["tweet.read", "users.read", "dm.read"];
  const app = {
    ...owner,
    enabled: true,
    version: 2,
    accountApprovalId: uuid(4),
    rotationId: uuid(5),
    appId,
    redirectUri,
    ...(x
      ? {
          clientId: "client",
          mode: "confidential",
          verifiedScopes: scopes,
          accountId: null,
          meteredApproved: true,
        }
      : {
          authorizationUrl:
            "https://www.tiktok.com/v2/auth/authorize?" +
            new URLSearchParams({
              client_key: "client",
              response_type: "code",
              redirect_uri: redirectUri,
              scope: requested,
            }),
          businessId: null,
          businessMessagingApproved: true,
          privacyReviewPassed: true,
          accountsApiApproved: true,
          regionalEligibilityVerified: true,
        }),
  };
  const file = { schemaVersion: 1, apps: [app] };
  const save = (change = {}) =>
    writeFileSync(path, JSON.stringify({ ...file, ...change }));
  save();
  const apps = loadChannelOAuthApps(path, deployment);
  const scope = { ...stage, ...apps.registration(stage) };
  const registration = {
    registrationDigest: scope.revisionId,
    registrationVersion: 2,
    approvalId: app.accountApprovalId,
  };
  const identity = x ? { accountId } : { businessId };
  const account = {
    ...owner,
    ...identity,
    version: 2,
    revisionId: scope.revisionId,
    approvalId: app.accountApprovalId,
    consentVerified: true,
    validFromMs: now - 10,
    expiresAtMs: now + 30000,
    revoked: false,
    ...(x
      ? { scopes, meteredApproved: true, appEntitled: true }
      : {
          consentedScope: requested,
          hasAdvancedAccess: true,
          signupCountry: "SA",
          signupRegion: "REST_OF_WORLD",
          ownerOver18: true,
        }),
  };
  const oauth = {
    ...registration,
    ...identity,
    provider,
    primaryId: uuid(6),
    expiresAtMs: now + 60000,
    ...(x
      ? {
          clientId: app.clientId,
          mode: app.mode,
          scopes: [...scopes].reverse(),
        }
      : {
          appId,
          scope: requested,
          hasAdvancedAccess: true,
          refreshId: uuid(7),
          refreshTokenExpiresAtMs: now + 120000,
        }),
  };
  const ownership = { claimId: uuid(8), routeTokenHash: "a".repeat(64) };
  const webhookId = "555";
  const event = (eventType, subscriptionId) => ({
    eventType,
    subscriptionId,
    userId: accountId,
    webhookId,
  });
  const subscription = {
    ...owner,
    ...identity,
    ...registration,
    ...ownership,
    appId,
    webhookBaseUrl: deployment,
    verifiedAtMs: now,
    expiresAtMs: now + 40000,
    revoked: false,
    signingKeySha256: createHash("sha256").update(secret).digest("hex"),
    ...(x
      ? {
          model: "XAA",
          signingKind: "oauth2",
          webhookId,
          events: [
            event("post.reply.create", "777"),
            event("dm.received", "888"),
          ],
        }
      : { level: "APP", eventType: "DIRECT_MESSAGE" }),
  };
  file.accounts = [account];
  file.subscriptions = [subscription];
  save();
  const initial = { scope, oauth, ...ownership };
  function activate() {
    const { subscriptionDigest } = apps.subscriptionProof(initial);
    subscription.active = {
      revisionId: uuid(9),
      connectionVersion: "3",
      routeId: uuid(10),
      routeVersion: "1",
    };
    save();
    const expected = {
      ...ownership,
      oauth,
      context: { ...channel, ...subscription.active },
      subscriptionDigest,
    };
    const signal = new AbortController().signal;
    const deps = {
      expected,
      signal,
      authorize: async () => expected,
      secrets: { resolve: async () => ({ value: secret }) },
    };
    return { expected, deps };
  }
  function rejectRow(field, changes) {
    for (const change of changes) {
      save({ [field]: [{ ...file[field][0], ...change }] });
      assert.throws(() => apps.subscriptionProof(initial), denied);
    }
    save();
  }
  function rejectGrant(changes) {
    for (const change of changes) {
      const input = { ...initial, oauth: { ...oauth, ...change } };
      assert.throws(() => apps.subscriptionProof(input), denied);
    }
  }
  const rows = { account, subscription };
  return { apps, rows, initial, activate, save, path, rejectRow, rejectGrant };
}

for (const provider of ["x", "tiktok"]) {
  test(`${provider} requires matching authority for publication`, (t) => {
    const f = fixture(t, provider);
    const { apps, initial, save, path, rejectRow, rejectGrant } = f;
    const { account, subscription } = f.rows;
    const proof = apps.subscriptionProof(initial);
    assert.equal(proof.expiresAtMs, account.expiresAtMs);
    assert.equal(proof.provider, provider);
    assert.match(proof.subscriptionDigest, /^[0-9a-f]{64}$/u);
    assert.doesNotMatch(
      JSON.stringify(proof),
      /accountId|businessId|secret|routeToken|signingKey|claimId|approvalId|tenantId/iu,
    );
    const reject = (req = initial) =>
      assert.throws(() => apps.subscriptionProof(req), denied);
    for (const change of [
      { tenantId: uuid(11) },
      { connectionId: uuid(11) },
      { version: 3 },
      { revisionId: "f".repeat(64) },
      { provider: "other" },
      { channelType: "other" },
      { state: "WORKING" },
    ])
      reject({ ...initial, scope: { ...initial.scope, ...change } });
    rejectGrant([
      { registrationVersion: 3 },
      { registrationDigest: "b".repeat(64) },
      { approvalId: uuid(11) },
      { expiresAtMs: now },
      { approved: true },
      { accessToken: secret },
    ]);
    for (const change of [
      { claimId: uuid(11) },
      { routeTokenHash: "e".repeat(64) },
      { subscriptionVerified: true },
    ])
      reject({ ...initial, ...change });
    const other = loadChannelOAuthApps(path, "https://other.example.test");
    assert.throws(() => other.subscriptionProof(initial), denied);
    rejectRow("accounts", [
      { revoked: true },
      { expiresAtMs: now },
      { consentVerified: false },
      { validFromMs: now + 1 },
      { approvalId: uuid(11) },
      { revisionId: "b".repeat(64) },
      { version: 3 },
    ]);
    rejectRow("apps", [{ enabled: false }, { rotationId: uuid(11) }]);
    rejectRow("subscriptions", [
      { revoked: true },
      { verifiedAtMs: now + 1 },
      { verifiedAtMs: now - 11 },
      { expiresAtMs: now },
      { registrationVersion: 3 },
      { registrationDigest: "a".repeat(64) },
      { approvalId: uuid(11) },
      { appId: "334" },
      { tenantId: uuid(11) },
      { connectionId: uuid(11) },
      { claimId: uuid(11) },
      { webhookBaseUrl: "http://example.test" },
      { signingKeySha256: undefined },
    ]);
    for (const subscriptions of [[], [subscription, subscription]]) {
      save({ subscriptions });
      reject();
    }
    save();
    assert.deepEqual(apps.subscriptionProof(initial), proof);
    t.mock.timers.tick(30000);
    reject();
  });

  test(`${provider} rejects replay across stages, routes and key reads`, async (t) => {
    const { apps, initial, activate, rows, save } = fixture(t, provider);
    const { subscription, account } = rows;
    const { expected, deps } = activate();
    assert.throws(() => apps.subscriptionProof(initial), denied);
    assert.equal(
      apps.subscriptionProof(expected).subscriptionDigest,
      expected.subscriptionDigest,
    );
    const rejectProof = (change) =>
      assert.throws(
        () => apps.subscriptionProof({ ...expected, ...change }),
        denied,
      );
    for (const change of [
      { routeId: uuid(90) },
      { routeVersion: "2" },
      { connectionVersion: "4" },
      { revisionId: uuid(99) },
      { tenantId: uuid(92) },
      { connectionId: uuid(93) },
    ])
      rejectProof({ context: { ...expected.context, ...change } });
    rejectProof({ subscriptionDigest: "f".repeat(64) });
    rejectProof({ claimId: uuid(99) });
    rejectProof({ routeTokenHash: "b".repeat(64) });
    const reject = async (options = {}) =>
      assert.rejects(apps.subscriptionKey({ ...deps, ...options }), denied);
    save({ subscriptions: [{ ...subscription, active: undefined }] });
    await reject();
    save({
      subscriptions: [{ ...subscription, signingKeySha256: "e".repeat(64) }],
    });
    await reject();
    save();
    let reads = 0;
    const resolve = (fn) => reject({ secrets: { resolve: fn } });
    await reject({
      authorize: async () => null,
      secrets: { resolve: () => reads++ },
    });
    assert.equal(reads, 0);
    const changed = {
      ...expected,
      oauth: { ...expected.oauth, primaryId: uuid(11) },
    };
    await reject({
      authorize: async () => (++reads === 1 ? expected : changed),
    });
    await resolve(async () => ({ value: "wrong-key" }));
    await resolve(async () => {
      throw new Error(secret);
    });
    await resolve(async () => {
      save({ accounts: [{ ...account, revoked: true }] });
      return { value: secret };
    });
    save();
    await resolve(async () => {
      t.mock.timers.tick(30000);
      return { value: secret };
    });
  });
}

test("XAA binds every event to the verified account and webhook and requires independent metering", (t) => {
  const { apps, rows, save, activate, rejectRow, rejectGrant } = fixture(
    t,
    "x",
  );
  const { subscription } = rows;
  const [a, b] = subscription.events;
  rejectRow("subscriptions", [
    { model: "AAA" },
    { model: undefined },
    { signingKind: undefined },
    { signingKind: "oauth1" },
    { webhookId: "666" },
    { accountId: "666" },
    ...[
      [],
      [a, a],
      [a, { ...b, eventType: a.eventType }],
      [a, { ...b, subscriptionId: a.subscriptionId }],
      [{ ...a, userId: "666" }],
      [{ ...b, webhookId: "666" }],
      [{ ...a, eventType: "chat.received" }],
    ].map((events) => ({ events })),
  ]);
  rejectRow("accounts", [
    { appEntitled: false },
    { meteredApproved: false },
    { accountId: "666" },
    { scopes: ["tweet.read", "users.read"] },
  ]);
  rejectGrant([
    { clientId: "wrong" },
    { accountId: "666" },
    { mode: "public" },
    { scopes: ["tweet.read", "users.read"] },
  ]);
  const { expected } = activate();
  const events = [{ ...a, eventType: "post.mention.create" }, b];
  save({ subscriptions: [{ ...subscription, events }] });
  assert.throws(() => apps.subscriptionProof(expected), denied);
});

test("X runtime consumes the independently scoped key and rechecks on each use", async (t) => {
  const { apps, activate, rows, save, path } = fixture(t, "x");
  const { subscription } = rows;
  const { deps, expected } = activate();
  const proof = apps.subscriptionProof(expected);
  assert.deepEqual(proof.subscription, {
    model: "XAA",
    events: ["dm.received", "post.reply.create"],
  });
  const reference = apps.subscriptionReference(expected);
  const oauthApps = loadChannelOAuthApps(path, deployment);
  assert.equal(oauthApps.trustedExactReferences().has(reference), false);
  const { context, oauth } = expected;
  const { tenantId, connectionId, ...route } = context;
  const { accountId, mode, clientId, scopes, primaryId: revision } = oauth;
  const owner = { tenantId, connectionId };
  const grant = { ...owner, accountId, mode, clientId, scopes, revision };
  const binding = {
    ...route,
    appId: "333",
    signingKind: "oauth2",
    subscription: proof.subscription,
    grant,
  };
  let reads = 0;
  const { signal } = deps;
  deps.secrets.resolve = async (slot, owner, options) => {
    assert.equal(slot, reference);
    assert.match(reference, /\/x\/webhook\//u);
    assert.deepEqual(owner, { kind: "exact", expectedReference: reference });
    assert.deepEqual(options, { bypassCache: true, signal });
    reads++;
    return { value: secret };
  };
  const runtime = await createXInboundRuntime({
    binding,
    signal,
    resolveEvidence: async () => (await apps.subscriptionKey(deps)).evidence,
  });
  assert.equal(runtime.status, "READY");
  assert.deepEqual((await runtime.health()).capabilities, proof.capabilities);
  save({ subscriptions: [{ ...subscription, revoked: true }] });
  assert.equal((await runtime.health()).status, "BLOCKED");
  assert.equal(reads, 2);
});

test("TikTok app DM route requires the approved business and grants no peer permission", async (t) => {
  const { apps, activate, rejectRow, rejectGrant } = fixture(t, "tiktok");
  rejectRow("subscriptions", [
    { businessId: "other" },
    { appId: "111" },
    { level: "USER" },
    { eventType: "other" },
    { peerRegionAllowed: true },
  ]);
  rejectRow("accounts", [
    { hasAdvancedAccess: false },
    { consentedScope: requested + ",other" },
    { signupCountry: "GB" },
    { businessId: "other" },
    { signupRegion: "US" },
  ]);
  rejectGrant([
    { hasAdvancedAccess: false },
    { appId: "111" },
    { scope: requested + ",other" },
    { refreshTokenExpiresAtMs: now },
    { businessId: "other" },
  ]);
  const { deps, expected } = activate();
  const { route, approval, region, appSecret } =
    await apps.subscriptionKey(deps);
  assert.equal(appSecret, secret);
  assert.equal(route.level, "APP");
  assert.equal(route.eventType, "DIRECT_MESSAGE");
  assert.equal("peerRegionAllowed" in route, false);
  const { appId, businessId } = expected.oauth;
  const { tenantId, connectionId, revisionId, routeId, provider } =
    expected.context;
  const owner = { tenantId, connectionId, revisionId, routeId, provider };
  const binding = { ...owner, appId, businessId, version: 3 };
  const grant = {
    binding,
    verifiedAtMs: now,
    expiresAtMs: now + 10000,
    tokenExpiresAtMs: now + 20000,
    kind: "DELEGATED",
    active: true,
    value: {
      appSecret,
      accessToken: "synthetic-token",
      scope: requested,
      hasAdvancedAccess: true,
    },
  };
  const runtime = createTikTokRuntime(
    binding,
    { route, approval, region, grant },
    { reserveReply: async () => null },
  );
  assert.equal(runtime.status, "TIKTOK_READY");
});
