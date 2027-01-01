import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual as equal } from "node:util";
import {
  authorizeChannelGrant,
  resolveChannelInbound,
} from "../services/connector-worker/dist/services/connector-worker/src/channel-active-grants.js";
import { createXRegistryFactory } from "../services/connector-worker/dist/services/connector-worker/src/x-registry.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { isOwnedSecretReference } from "../services/connector-worker/dist/packages/core/src/secret-reference.js";
import { providerCapabilities } from "../services/connector-worker/dist/packages/core/src/messaging-providers.js";
import { loadChannelOAuthApps } from "../services/connector-worker/dist/services/connector-worker/src/channel-oauth-apps.js";
import { createXInboundRuntime } from "../services/connector-worker/dist/packages/connectors/src/x/runtime.js";
import { binding as tikTokBinding } from "../services/connector-worker/dist/packages/connectors/src/tiktok/reply.js";
import { createTikTokRuntime } from "../services/connector-worker/dist/packages/connectors/src/tiktok/runtime.js";

const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const now = Date.UTC(2026, 0, 1);
const deployment = "https://webhooks.example.test";
const secret = "synthetic-webhook-key";
const denied = { message: "Channel subscription unavailable" };
const requested =
  "message.list.read,message.list.send,message.list.manage,user.account.type";

function fixture(t, provider, options = {}) {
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
  const scopes = options.scopes ?? ["tweet.read", "users.read", "dm.read"];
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
    expiresAtMs: now + (options.lifetime ?? 60000),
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
          events: (options.events ?? ["post.reply.create", "dm.received"]).map(
            (type, i) => event(type, String(777 + i * 111)),
          ),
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
  const binding = {
    ...tikTokBinding.required().parse({
      ...owner,
      appId,
      businessId,
      version: 3,
      routeVersion: expected.context.routeVersion,
    }),
    provider,
  };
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

const grantDenied = { message: "Channel grant unavailable" };

function worker(t, provider, options) {
  const { apps, activate, rows, save } = fixture(t, provider, options);
  const { expected, deps } = activate();
  const { context, ...configuration } = expected;
  const { oauth, routeTokenHash } = configuration;
  // Publication stores the canonical scope order, unlike a provider response.
  if (provider === "tiktok")
    oauth.scope = requested.split(",").sort().join(",");
  const { tenantId, connectionId, revisionId, connectionVersion, channelType } =
    context;
  const target = {
    tenantId,
    connectionId,
    revisionId,
    connectionVersion,
    provider,
    channelType,
  };
  const primaryReference = `secret://${tenantId}/connections/${connectionId}/${provider}/${oauth.primaryId}`;
  const linkedId = oauth.accountId ?? oauth.businessId;
  const proof = apps.subscriptionProof(expected);
  const active = {
    ...context,
    configuration,
    linkedId,
    primaryReference,
    routeTokenHash,
    capabilities: proof.capabilities,
    channelId: uuid(20),
    adapterId: uuid(21),
  };
  const db = {
    transaction: "T",
    admitted: true,
    entries: [active],
    owned: true,
    catalog: true,
    calls: [],
  };
  let pending = false;
  const client = {
    getTransactionStatus: () => db.transaction,
    async query(sql, values) {
      if (pending) throw new Error("Overlapping queries");
      pending = true;
      db.calls.push({ sql, values });
      await Promise.resolve();
      pending = false;
      if (sql.includes("pg_try_advisory_xact_lock_shared"))
        return { rows: [{ acquired: db.admitted }] };
      if (sql.includes("app.lock_automation_channel"))
        return { rows: structuredClone(db.entries) };
      if (sql.includes("app.lock_confirmed_messaging_identity"))
        return { rows: db.catalog ? [{ owned: db.owned }] : [] };
      throw new Error("Unexpected SQL");
    },
  };
  const { signal } = deps;
  const authorize = (scope = target, abort = signal) =>
    authorizeChannelGrant(client, apps, scope, abort);
  const inbound = (secrets = deps.secrets, scope = context) =>
    resolveChannelInbound(client, apps, scope, secrets, signal);
  const revoke = () => save({ accounts: [{ ...rows.account, revoked: true }] });
  return {
    client,
    authorize,
    inbound,
    revoke,
    db,
    active,
    target,
    context,
    apps,
    expected,
    signal,
    proof,
  };
}

for (const provider of ["x", "tiktok"]) {
  test(`${provider} checks the published grant, current route, catalog and original installation claim in order`, async (t) => {
    const { authorize, db, active, expected, proof } = worker(t, provider);
    const { primaryReference, linkedId, channelId, adapterId } = active;
    const {
      tenantId,
      connectionId,
      revisionId,
      connectionVersion,
      channelType,
    } = expected.context;
    assert.deepEqual(await authorize(), { expected, proof, primaryReference });
    const [admission, grant, claim] = db.calls;
    assert.equal(db.calls.length, 3);
    assert.deepEqual(admission.values, [tenantId]);
    assert.match(admission.sql, /app.current_tenant_id\(\)=\$1/u);
    assert.match(admission.sql, /read committed/u);
    assert.match(
      admission.sql,
      /app.lock_current_active_tenant_for_event_admission/u,
    );
    assert.deepEqual(grant.values, [
      tenantId,
      connectionId,
      revisionId,
      connectionVersion,
      provider,
      channelType,
    ]);
    for (const clause of [
      "c.tenant_id=app.current_tenant_id()",
      "c.id=$2",
      "c.version::text=$4",
      "c.state='WORKING'",
      "r.id=c.active_revision_id",
      "r.connection_id=c.id",
      "r.id=$3",
      "r.state='ACTIVE'",
      "r.published_at IS NOT NULL",
      "w.tenant_id=c.tenant_id",
      "w.connection_id=c.id",
      "w.revision_id=r.id",
      "w.connection_version=c.version",
      "w.state='ACTIVE'",
      "w.provider_key=$5",
      "w.channel_key=$6",
      "w.provider_path=$5",
      "privacy_jobs",
      "privacy_job_targets",
      "MESSAGING_WEBHOOK_ROUTE",
      "FOR SHARE OF c,r,w",
    ])
      assert.ok(grant.sql.includes(clause), clause);
    const key =
      provider === "x"
        ? ["x", linkedId]
        : ["tiktok", expected.oauth.appId, linkedId];
    const digest = createHash("sha256")
      .update(JSON.stringify(key))
      .digest("hex");
    assert.deepEqual(claim.values, [
      tenantId,
      connectionId,
      "2",
      provider,
      digest,
      expected.claimId,
      channelId,
      adapterId,
      channelType,
      providerCapabilities[provider],
    ]);
    assert.match(claim.sql, /a.capability_snapshot=\$10/u);
    assert.match(claim.sql, /t.default_capabilities='\{\}'/u);
    assert.match(claim.sql, /a.configuration_schema='\{\}'/u);
    if (provider === "x")
      assert.notDeepEqual(proof.capabilities, providerCapabilities.x);
    assert.deepEqual(await authorize(expected.context), {
      expected,
      proof,
      primaryReference,
    });
  });

  test(`${provider} refuses mismatched tenants, active revisions, linked accounts, snapshots and route pins`, async (t) => {
    const { authorize, inbound, active, db, target, context } = worker(
      t,
      provider,
    );
    const { configuration } = active;
    await assert.rejects(inbound(undefined, target), grantDenied);
    await assert.rejects(authorize({ ...target, configuration }), grantDenied);
    await assert.rejects(
      authorize({ ...context, routeVersion: undefined }),
      grantDenied,
    );
    assert.equal(db.calls.length, 0);
    for (const change of [
      { tenantId: uuid(50) },
      { connectionId: uuid(50) },
      { revisionId: uuid(50) },
      { connectionVersion: "4" },
      { routeId: uuid(50) },
      { routeVersion: "2" },
      { provider: "other" },
      { channelType: "OTHER" },
      { routeTokenHash: "e".repeat(64) },
      { linkedId: "123" },
      { primaryReference: active.primaryReference.replace(uuid(6), uuid(50)) },
      { capabilities: { ...active.capabilities, text: false } },
      { configuration: { ...configuration, claimId: uuid(50) } },
      {
        configuration: { ...configuration, subscriptionDigest: "0".repeat(64) },
      },
      { configuration: { ...configuration, routeTokenHash: "f".repeat(64) } },
      { configuration: { ...configuration, approved: true } },
      {
        configuration: {
          ...configuration,
          oauth: { ...configuration.oauth, accessToken: secret },
        },
      },
    ]) {
      db.entries = [{ ...active, ...change }];
      await assert.rejects(authorize(context), grantDenied);
    }
    for (const entries of [[], [active, active]]) {
      db.entries = entries;
      await assert.rejects(authorize(), grantDenied);
    }
    db.entries = [active];
    for (const field of ["admitted", "catalog", "owned"]) {
      db[field] = false;
      await assert.rejects(authorize(), grantDenied);
      db[field] = true;
    }
    await assert.rejects(authorize(target, AbortSignal.abort()), grantDenied);
    db.transaction = null;
    await assert.rejects(authorize(), grantDenied);
  });

  test(`${provider} discards an uncached signing key on lost ownership, late revision changes or withdrawal`, async (t) => {
    const { inbound, db, active, signal, apps, expected, revoke } = worker(
      t,
      provider,
    );
    const reference = apps.subscriptionReference(expected);
    for (const change of [
      () => {
        db.owned = false;
      },
      () => {
        db.entries = [{ ...active, revisionId: uuid(53) }];
      },
      () => {
        db.transaction = null;
      },
      revoke,
    ]) {
      const reads = [];
      const secrets = {
        resolve: async (...args) => {
          reads.push(args);
          change();
          return { value: secret };
        },
      };
      if (provider === "x") {
        const { options } = await inbound(secrets);
        assert.equal(
          await options.resolveEvidence(options.binding, signal),
          null,
        );
      } else {
        await assert.rejects(inbound(secrets), grantDenied);
      }
      assert.deepEqual(reads, [
        [
          reference,
          { kind: "exact", expectedReference: reference },
          { bypassCache: true, signal },
        ],
      ]);
      db.owned = true;
      db.entries = [active];
      db.transaction = "T";
    }
    await assert.rejects(inbound(), grantDenied);
  });
}

test("X inbound options authorize each operation without reading an OAuth token", async (t) => {
  const { inbound, proof, db, signal, revoke } = worker(t, "x");
  const { options } = await inbound();
  assert.equal(options.binding.grant.revision, uuid(6));
  assert.equal(
    await options.resolveEvidence(
      { ...options.binding, routeId: uuid(40) },
      signal,
    ),
    null,
  );
  const runtime = await createXInboundRuntime(options);
  assert.equal(runtime.status, "READY");
  assert.deepEqual((await runtime.health()).capabilities, proof.capabilities);
  assert.equal(
    db.calls.filter(({ sql }) =>
      sql.includes("lock_confirmed_messaging_identity"),
    ).length,
    5,
  );
  revoke();
  assert.equal((await runtime.health()).status, "BLOCKED");
});

test("TikTok inbound binds the approved business and exact uncached primary to the existing runtime", async (t) => {
  const { inbound, active, apps, expected, signal, proof } = worker(
    t,
    "tiktok",
  );
  const reads = [];
  const { binding, evidence } = await inbound({
    resolve: async (...args) => {
      reads.push(args);
      return reads.length === 1
        ? { value: secret }
        : { accessToken: "synthetic-token" };
    },
  });
  assert.equal(reads.length, 2);
  assert.equal(reads[0][0], apps.subscriptionReference(expected));
  const [reference, owner, options] = reads[1];
  assert.equal(reference, active.primaryReference);
  assert.deepEqual(
    { ...owner },
    {
      kind: "messaging-connection",
      tenantId: active.tenantId,
      connectionId: active.connectionId,
      provider: "tiktok",
      revisionId: active.revisionId,
      secretReference: reference,
    },
  );
  assert.deepEqual(options, { bypassCache: true, signal });
  assert.equal(binding.businessId, active.linkedId);
  assert.equal(binding.routeId, active.routeId);
  assert.equal(binding.version, Number(active.connectionVersion));
  assert.equal(evidence.grant.expiresAtMs, proof.expiresAtMs);
  assert.equal(
    evidence.grant.tokenExpiresAtMs,
    active.configuration.oauth.expiresAtMs,
  );
  assert.equal(evidence.grant.value.accessToken, "synthetic-token");
  assert.equal(evidence.grant.value.appSecret, secret);
  assert.equal(
    createTikTokRuntime(binding, evidence, { reserveReply: async () => null })
      .status,
    "TIKTOK_READY",
  );
});

test("TikTok fails closed on an ambiguous, stale or withdrawn primary grant", async (t) => {
  const { inbound, revoke, active, db } = worker(t, "tiktok");
  for (const payload of [
    { value: secret },
    { accessToken: secret },
    { accessToken: "synthetic-token", value: "other" },
    { accessToken: active.primaryReference },
    () => {
      db.owned = false;
      return { accessToken: "synthetic-token" };
    },
    () => {
      revoke();
      return { accessToken: "synthetic-token" };
    },
  ]) {
    let reads = 0;
    await assert.rejects(
      inbound({
        resolve: async () => {
          if (++reads === 1) return { value: secret };
          return typeof payload === "function" ? payload() : payload;
        },
      }),
      grantDenied,
    );
    assert.equal(reads, 2);
    db.owned = true;
  }
});

const xScopes = [
  "tweet.read",
  "users.read",
  "dm.read",
  "dm.write",
  "tweet.write",
];
const xBlocked = {
  code: "X_SEND_BLOCKED",
  retryable: false,
  outcomeKnown: true,
};
const xAddress = (value) => ({ type: "EXTERNAL_ID", value });
const xToken = "synthetic-user-token";

function xDispatch(t, options = {}) {
  const w = worker(t, "x", { scopes: xScopes, ...options });
  const { active, target, apps, db } = w;
  const {
    configuration,
    primaryReference: secretReference,
    linkedId: account,
  } = active;
  const binding = { ...target, providerConnectionId: account };
  const job = { id: uuid(40), lease: uuid(41), attempts: 1 };
  const sourceRecordId = uuid(42);
  const projected = {
    ...binding,
    sourceId: "33",
    sourceTime: new Date(now - 1000).toISOString(),
    conversationId: "x:444:dm:22",
    direction: "INBOUND",
    sender: xAddress("22"),
    recipients: [xAddress(account)],
    messageType: "TEXT",
    commentId: null,
    threadExternalId: null,
  };
  const route = { ...projected, messageId: job.id, sourceRecordId };
  const controller = new AbortController();
  const scope = {
    ...binding,
    configuration,
    secretReference,
    signal: controller.signal,
    authorizeSend: async () => false,
  };
  const message = {
    id: job.id,
    externalId: job.id,
    provider: "x",
    direction: "OUTBOUND",
    sender: xAddress(account),
    recipients: [xAddress("22")],
    conversationId: projected.conversationId,
    type: "TEXT",
    text: "أهلا & hello",
    sentAt: new Date(now).toISOString(),
    threadExternalId: undefined,
    replyToExternalId: undefined,
  };
  const pinned = structuredClone({
    route: { ...projected, configuration, secretReference },
    message_body: "<span>أهلا &amp; hello</span>",
    content_type: "text/html",
    created_at: new Date(now),
  });
  const reads = [],
    requests = [],
    locks = [];
  const io = {
    rows: [pinned],
    token: () => ({ accessToken: xToken }),
    reply: () =>
      Response.json(
        { data: { dm_event_id: "55", dm_conversation_id: "22-444" } },
        { status: 201 },
      ),
  };
  let running = false;
  let outside = 0;
  const client = {
    getTransactionStatus() {
      if (!running) outside++;
      return running ? db.transaction : null;
    },
    async query(sql, values) {
      if (!running) outside++;
      if (sql.includes("app.lock_canonical_delivery_route")) {
        locks.push({ sql, values });
        const expected = [
          target.tenantId,
          job.id,
          job.lease,
          job.attempts,
          sourceRecordId,
        ];
        return {
          rows: equal(values, expected) ? structuredClone(io.rows) : [],
        };
      }
      return w.client.query(sql, values);
    },
  };
  const factory = createXRegistryFactory({
    apps,
    secrets: {
      async resolve(...args) {
        reads.push({ args, locks: locks.length, queries: db.calls.length });
        return io.token();
      },
    },
    async fetchImpl(url, init) {
      requests.push({
        url,
        init,
        locks: locks.length,
        queries: db.calls.length,
      });
      return io.reply();
    },
  });
  async function prepare(changes = {}) {
    const registry = await factory(
      { ...scope, ...changes.scope },
      {
        client,
        job: { ...job, ...changes.job },
        route: { ...route, ...changes.route },
      },
    );
    assert.ok(registry instanceof MessagingAdapterRegistry);
    assert.equal(outside, 0);
    return registry.getCanonical("x");
  }
  async function send(adapter, patch = {}) {
    running = true;
    try {
      return await adapter.sendCanonicalMessage({ ...message, ...patch });
    } finally {
      running = false;
    }
  }
  return {
    ...w,
    scope,
    route,
    message,
    controller,
    io,
    pinned,
    reads,
    requests,
    locks,
    prepare,
    send,
  };
}

for (const events of [
  ["dm.received"],
  ["dm.received", "post.mention.create"],
]) {
  test(
    "X sends one locked private reply with " + events.join(" and "),
    async (t) => {
      const f = xDispatch(t, { events });
      const adapter = await f.prepare();
      assert.deepEqual(adapter.capabilities, f.proof.capabilities);
      assert.equal(
        adapter.capabilities.publicCommentReplies,
        events.length === 2,
      );
      assert.equal(
        await adapter.verifyWebhook(new Uint8Array(), new Headers()),
        false,
      );
      await assert.rejects(
        adapter.normalizeWebhookEvents({}, new Headers()),
        xBlocked,
      );
      assert.equal(
        f.reads.length + f.requests.length + f.db.calls.length + f.locks.length,
        0,
      );
      const ack = await f.send(adapter);
      assert.deepEqual(ack, {
        ...f.message,
        externalId: "55",
        metadata: { rate: {} },
      });
      await assert.rejects(f.send(adapter), xBlocked);
      assert.equal(f.reads.length, 1);
      const [{ args, locks, queries }] = f.reads;
      assert.deepEqual([locks, queries], [1, 3]);
      const [reference, owner, options] = args;
      assert.equal(reference, f.active.primaryReference);
      assert.equal(isOwnedSecretReference(reference, owner), true);
      assert.equal(owner.revisionId, f.target.revisionId);
      assert.deepEqual(options, {
        bypassCache: true,
        signal: f.controller.signal,
      });
      assert.equal(f.requests.length, 1);
      const [request] = f.requests;
      assert.deepEqual([request.locks, request.queries], [2, 6]);
      assert.equal(
        request.url,
        "https://api.x.com/2/dm_conversations/with/22/messages",
      );
      assert.equal(request.init.method, "POST");
      assert.equal(request.init.redirect, "error");
      assert.equal(
        request.init.headers.get("authorization"),
        "Bearer " + xToken,
      );
      assert.deepEqual(JSON.parse(request.init.body), { text: f.message.text });
      for (const fragment of [
        "d.canonical_route_digest=pinned.binding",
        "d.delivery_origin='TICKET'",
        "d.bot_content IS NULL",
        "d.lease_expires_at>clock_timestamp()",
        "a.state='SENDING'",
        "prior.state<>'FAILED_RETRYABLE'",
        "m.id=$5",
        "m.direction='INBOUND'",
        "m.content='{}'",
        "FOR UPDATE OF d,a FOR SHARE OF m",
      ])
        assert.ok(f.locks[0].sql.includes(fragment), fragment);
    },
  );
}

for (const [reason, options] of [
  [
    "read-only DM grants with identical flags",
    { scopes: xScopes.filter((s) => s !== "dm.write") },
  ],
  ["public subscriptions with DM scopes", { events: ["post.mention.create"] }],
])
  test("X rejects " + reason, async (t) => {
    const f = xDispatch(t, options);
    assert.equal(await f.prepare(), undefined);
    assert.equal(f.reads.length + f.requests.length, 0);
  });

test("X rejects public, ambiguous, unsolicited and foreign routes before reading a token", async (t) => {
  const f = xDispatch(t);
  for (const route of [
    { direction: "OUTBOUND" },
    { sender: xAddress("444") },
    { sender: xAddress("23") },
    { recipients: [xAddress("445")] },
    { recipients: [xAddress("444"), xAddress("22")] },
    { conversationId: "x:444:mention:22:33" },
    { messageType: "COMMENT" },
    { commentId: "33" },
    { threadExternalId: "33" },
    { sourceId: "post:33" },
    { messageId: uuid(44) },
    { tenantId: uuid(44) },
    { connectionId: uuid(44) },
    { revisionId: uuid(44) },
    { connectionVersion: "4" },
    { channelType: "SMS" },
    { provider: "other" },
    { providerConnectionId: "445" },
    { intent: "dm" },
  ])
    assert.equal(await f.prepare({ route }), undefined);
  for (const patch of [
    { id: uuid(44) },
    { externalId: uuid(44) },
    { conversationId: "x:444:dm:23" },
    { direction: "INBOUND" },
    { sender: xAddress("445") },
    { recipients: [xAddress("23")] },
    { provider: "other" },
    { commentId: "33" },
    { threadExternalId: "33" },
    { replyToExternalId: "33" },
    { type: "COMMENT" },
    { metadata: { intent: "dm" } },
    { interactive: {} },
    { mediaAttachments: [] },
    { text: "changed" },
    { sentAt: new Date(now - 1000).toISOString() },
  ])
    await assert.rejects(f.send(await f.prepare(), patch), xBlocked);
  assert.equal(f.reads.length + f.requests.length, 0);
});

test("X verifies the exact locked projection and active primary before secret resolution", async (t) => {
  const f = xDispatch(t);
  for (const change of [
    { job: { lease: uuid(70) } },
    { job: { attempts: 2 } },
    { route: { sourceRecordId: uuid(70) } },
    { route: { sourceId: "34" } },
    { route: { sourceTime: new Date(now).toISOString() } },
    {
      scope: {
        secretReference: f.active.primaryReference.replace(uuid(6), uuid(70)),
      },
    },
  ])
    await assert.rejects(f.send(await f.prepare(change)), xBlocked);
  for (const patch of [
    { direction: "OUTBOUND" },
    { messageType: "COMMENT" },
    { sender: xAddress("23") },
    { recipients: [xAddress("445")] },
    { tenantId: uuid(70) },
    { revisionId: uuid(70) },
    { channelType: "SMS" },
    { conversationId: "x:444:mention:22:33" },
    { sourceId: "34" },
    { commentId: "33" },
  ]) {
    f.io.rows = [{ ...f.pinned, route: { ...f.pinned.route, ...patch } }];
    await assert.rejects(f.send(await f.prepare()), xBlocked);
  }
  for (const rows of [[], [f.pinned, f.pinned]]) {
    f.io.rows = rows;
    await assert.rejects(f.send(await f.prepare()), xBlocked);
  }
  f.io.rows = [f.pinned];
  f.db.entries = [
    {
      ...f.active,
      primaryReference: f.active.primaryReference.replace(uuid(6), uuid(70)),
    },
  ];
  await assert.rejects(f.send(await f.prepare()), xBlocked);
  assert.equal(f.reads.length + f.requests.length, 0);
});

for (const [reason, change] of [
  ["cancelled", (f) => f.controller.abort()],
  [
    "out of transaction",
    (f) => {
      f.db.transaction = null;
    },
  ],
  [
    "a lost attempt",
    (f) => {
      f.io.rows = [];
    },
  ],
  [
    "a replaced source",
    (f) => {
      f.pinned.route.sourceId = "34";
    },
  ],
  ["a revoked approval", (f) => f.revoke()],
  [
    "a different route",
    (f) => {
      f.active.routeId = uuid(47);
    },
  ],
  ["an expired token", (_, t) => t.mock.timers.tick(1000)],
  [
    "a lost account claim",
    (f) => {
      f.db.owned = false;
    },
  ],
  [
    "a missing write scope",
    (f) => {
      f.active.configuration.oauth.scopes = xScopes.filter(
        (s) => s !== "dm.write",
      );
    },
  ],
])
  test("X discards the primary after " + reason, async (t) => {
    const f = xDispatch(t, { lifetime: 1000 });
    f.io.token = () => {
      change(f, t);
      return { accessToken: xToken };
    };
    await assert.rejects(f.send(await f.prepare()), xBlocked);
    assert.equal(f.reads.length, 1);
    assert.equal(f.requests.length, 0);
  });

test("X rejects ambiguous or substituted sidecar results and expired grants", async (t) => {
  const f = xDispatch(t, { lifetime: 1000 });
  for (const result of [
    { value: secret },
    { accessToken: xToken, refreshToken: "other" },
    { accessToken: "client" },
    { accessToken: f.active.primaryReference },
    { accessToken: "bad token" },
  ]) {
    f.io.token = () => result;
    await assert.rejects(f.send(await f.prepare()), xBlocked);
  }
  const adapter = await f.prepare();
  t.mock.timers.tick(1000);
  await assert.rejects(f.send(adapter), xBlocked);
  assert.equal(await f.prepare(), undefined);
  assert.equal(f.reads.length, 5);
  assert.equal(f.requests.length, 0);
});

test("X never retries an ambiguous POST or schedules an early rate-limit retry", async (t) => {
  const f = xDispatch(t);
  const rate = { "x-rate-limit-remaining": "0", "retry-after": "1000" };
  for (const [index, reply] of [
    () => {
      throw new Error("sensitive");
    },
    () => Response.json({}, { status: 503 }),
    () =>
      Response.json(
        { data: { dm_event_id: "55", dm_conversation_id: "22-445" } },
        { status: 201 },
      ),
    () =>
      Response.json(
        {
          type: "about:blank",
          status: 429,
          limit_scope: "user",
          limit_window: "24h",
          remaining: 0,
          retry_after: 1000,
        },
        { status: 429, headers: rate },
      ),
  ].entries()) {
    f.io.reply = reply;
    const adapter = await f.prepare();
    await assert.rejects(
      f.send(adapter),
      index === 3
        ? {
            retryable: false,
            outcomeKnown: true,
            code: "X_RATE_LIMIT",
            rate: { "x-rate-limit-remaining": 0, "retry-after": 1000 },
          }
        : {
            retryable: false,
            outcomeKnown: false,
            code: index === 1 ? "X_SEND_FAILED" : "X_UNKNOWN_OUTCOME",
          },
    );
    await assert.rejects(f.send(adapter), xBlocked);
    assert.equal(f.requests.length, index + 1);
  }
});
