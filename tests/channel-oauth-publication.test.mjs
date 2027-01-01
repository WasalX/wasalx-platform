import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  ChannelRefresh,
  providerCapabilities,
} from "../packages/core/dist/messaging-providers.js";
import { bindChannelOAuthPublication as bind } from "../services/control-api/dist/channel-oauth-publication.js";
import { publicationFixture } from "./support/channel-publication.fixture.mjs";

const now = 1800000000000;
const principal = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  role: "tenant_owner",
};
const denied = /Channel publication unavailable/;

function fixture(provider = "tiktok", offline = false) {
  const { tenantId, userId: actorId } = principal;
  const connectionId = randomUUID(),
    revisionId = randomUUID();
  const owner = {
    tenantId,
    connectionId,
    provider,
    channelType: provider.toUpperCase(),
  };
  const receipt = { ...owner, actorId, state: "PROVISIONING", version: 2 };
  const f = publicationFixture(principal, receipt, now, offline);
  const { options, publication } = f;
  const live = {
    transaction: "T",
    refs: publication.refs,
    receipt: { claimId: options.claimId, status: "CONFIRMED" },
    route: {
      routeTokenHash: options.routeTokenHash,
      context: {
        ...owner,
        revisionId,
        connectionVersion: "3",
        routeVersion: "1",
        routeId: randomUUID(),
      },
    },
  };
  const client = {
    getTransactionStatus: () => live.transaction,
    async query(sql, args) {
      const one = (row) => ({ rows: [row], rowCount: 1 });
      if (live.block && sql.includes(live.block))
        return { rows: [], rowCount: 0 };
      if (sql.includes("pg_try_advisory_xact_lock_shared")) {
        assert.deepEqual(args, [
          tenantId,
          actorId,
          options.requestId,
          "privacy:" + tenantId,
        ]);
      } else if (sql.includes("privacy_job_targets")) {
        assert.deepEqual(args, [tenantId, connectionId, 2]);
      } else if (sql.includes("transition_messaging_identity")) {
        assert.deepEqual(args.slice(0, 5), [
          tenantId,
          connectionId,
          "2",
          null,
          provider,
        ]);
        assert.deepEqual(args.slice(6), ["BIND", null, options.claimId]);
        live.confirmed = true;
        return one(live.receipt);
      } else if (sql.includes("INSERT INTO messaging_connection_revisions")) {
        assert.equal(live.confirmed, true);
        live.draft = args;
        return one({ id: revisionId });
      } else if (sql.includes("UPDATE messaging_connections")) {
        live.parent = args;
        return one({ version: live.version ?? "3" });
      } else if (sql.includes("UPDATE messaging_connection_revisions")) {
        live.active = args;
      } else {
        assert.match(sql, /INSERT INTO audit_events/u);
        live.audit = args;
      }
      return one({});
    },
  };
  const db = { withTenant: (_, work) => work(client) };
  options.adoptMessagingCredentials = async (...args) => {
    const [database, actor, request, target, stage, activate] = args;
    assert.equal(request, options.requestId);
    assert.deepEqual(target, f.reservation);
    assert.equal(stage, f.stageId);
    await database.withTenant(actor.tenantId, async (tx) => {
      await activate(tx, live.refs);
      live.afterAdoption?.();
    });
  };
  options.bindRoute = async (tx, binding, hash) => {
    assert.equal(tx, client);
    assert.equal(hash, options.routeTokenHash);
    assert.deepEqual(live.active.slice(0, 3), [
      tenantId,
      connectionId,
      binding.revisionId,
    ]);
    live.binding = binding;
    live.onRoute?.();
    return true;
  };
  options.inspectMessagingWebhookRoute = async (tx, binding) => {
    assert.equal(tx, client);
    assert.equal(binding, live.binding);
    return live.route;
  };
  return { ...f, live, db, client, run: () => f.start(db) };
}

for (const [provider, offline] of [
  ["x", false],
  ["x", true],
  ["tiktok", true],
]) {
  test(`${provider} publishes exact verified revision with refresh=${offline}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now });
    const { live, options, publication, proof, db, start } = fixture(
      provider,
      offline,
    );
    const ports = bind(options);
    await start(db, ports);
    const { oauth, refs, scope } = publication;
    const { tenantId, connectionId, actorId, channelType } = scope;
    const { revisionId } = live.binding;
    const { claimId, routeTokenHash } = options;
    const config = {
      oauth,
      claimId,
      routeTokenHash,
      subscriptionDigest: proof.subscriptionDigest,
    };
    assert.deepEqual(live.draft, [
      tenantId,
      connectionId,
      config,
      proof.capabilities,
      actorId,
    ]);
    assert.deepEqual(ChannelRefresh.oauth.parse(live.draft[2].oauth), oauth);
    assert.doesNotMatch(
      JSON.stringify(live.draft),
      /secret:|accessToken|refreshToken"/u,
    );
    if (provider === "x") {
      assert.notDeepEqual(live.draft[3], providerCapabilities.x);
      assert.equal(live.draft[3].direct, true);
      assert.equal(providerCapabilities.x.direct, false);
    }
    assert.deepEqual(live.parent, [
      tenantId,
      connectionId,
      2,
      revisionId,
      oauth.accountId ?? oauth.businessId,
      refs.primary,
    ]);
    assert.deepEqual(live.audit, [
      tenantId,
      actorId,
      "messaging.connection.activated",
      "messaging_connection",
      connectionId,
      null,
      { provider, channelType, revisionId, connectionVersion: "3" },
      options.requestId,
    ]);
    await assert.rejects(start(db, ports), denied);
  });
}

test("only the exact authorized adoption client, principal, reservation and locked references can publish", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = fixture();
  const ports = bind(f.options);
  await assert.rejects(ports.publish(f.client, f.publication), denied);
  for (const change of [
    (publish, client, p) => publish({ ...client }, p),
    (publish, client, p) =>
      publish(client, { ...p, refs: Object.freeze({ ...p.refs }) }),
  ]) {
    const g = fixture();
    const bound = bind(g.options);
    await assert.rejects(
      g.start(g.db, bound, change.bind(null, bound.publish)),
      denied,
    );
  }
  for (const mutate of [
    (f) => (f.live.transaction = "I"),
    (f) => (f.options.principal = { ...principal, userId: randomUUID() }),
    (f) => f.reservation.expectedVersion++,
    (f) =>
      (f.live.refs = Object.freeze({
        ...f.publication.refs,
        refresh: f.publication.refs.primary,
      })),
    (f) =>
      (f.live.refs = Object.freeze({
        ...f.publication.refs,
        extra: "unknown",
      })),
    (f) =>
      (f.live.refs = Object.freeze({ primary: f.publication.refs.primary })),
    (f) => (f.live.block = "pg_try_advisory_xact_lock_shared"),
    (f) => (f.live.block = "privacy_job_targets"),
  ]) {
    const g = fixture();
    mutate(g);
    await assert.rejects(g.run(), denied);
    assert.equal(g.live.confirmed, undefined);
  }
});

test("refuse stale registration, grant, entitlement, installation or identity before drafting", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const mutate of [
    (f) => (f.app.revisionId = "c".repeat(64)),
    (f) => (f.app.appId = "678"),
    (f) => (f.consent.approvalId = randomUUID()),
    (f) => (f.consent.expiresAtMs = now),
    (f) => (f.publication.identity.businessId = "other"),
    (f) => (f.publication.oauth.expiresAtMs = now),
    (f) => delete f.publication.oauth.refreshId,
    (f) => (f.publication.oauth.refreshTokenExpiresAtMs = now),
    (f) => f.publication.oauth.registrationVersion++,
    (f) => (f.publication.oauth.approvalId = randomUUID()),
    (f) => (f.publication.oauth.accessToken = "synthetic"),
    (f) => (f.proof.expiresAtMs = now),
    (f) => (f.proof.level = "USER"),
    (f) => (f.proof.appId = "999"),
    (f) => (f.proof.capabilities = providerCapabilities.x),
    (f) => (f.proof.subscriptionDigest = ""),
    (f) => (f.live.receipt.status = "PENDING"),
    (f) => (f.live.receipt.claimId = randomUUID()),
    (f) => (f.live.block = "transition_messaging_identity"),
    (f) =>
      (f.options.subscriptionProof = () => {
        throw new Error("revoked");
      }),
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.run(), /unavailable|revoked/u);
    assert.equal(f.live.draft, undefined);
  }
  for (const mutate of [
    (f) => (f.proof.subscription = { model: "AAA" }),
    (f) => (f.proof.capabilities = providerCapabilities.x),
    (f) => (f.proof.subscription.events = ["post.reply.create"]),
    (f) => (f.proof.signingKind = "oauth1"),
    (f) => (f.publication.oauth.mode = "public"),
  ]) {
    const f = fixture("x");
    mutate(f);
    await assert.rejects(f.run(), denied);
    assert.equal(f.live.draft, undefined);
  }
});

test("reject publication, binding, resolver or authority drift through the last adoption wait", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const mutate of [
    (f) => (f.live.version = "4"),
    (f) => (f.live.block = "UPDATE messaging_connection_revisions"),
    (f) => (f.options.bindRoute = async () => false),
    (f) => (f.live.route = null),
    (f) => (f.live.route.routeTokenHash = "d".repeat(64)),
    ...[
      "routeVersion",
      "connectionVersion",
      "revisionId",
      "tenantId",
      "provider",
      "channelType",
      "connectionId",
    ].map((key) => (f) => (f.live.route.context[key] = "wrong")),
    (f) =>
      (f.live.onRoute = () => (f.proof.subscriptionDigest = "b".repeat(64))),
    (f) => (f.live.afterAdoption = () => (f.consent.approvalId = randomUUID())),
    (f) => (f.live.afterAdoption = () => f.proof.expiresAtMs--),
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.run(), denied);
    assert.ok(f.live.draft);
  }
});
