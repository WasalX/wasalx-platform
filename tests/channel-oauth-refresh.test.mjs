import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ChannelRefresh } from "../packages/core/dist/messaging-providers.js";
import { isOwnedSecretReference } from "../packages/core/dist/secret-reference.js";
import { bindChannelOAuthRefresh as bind } from "../services/control-api/dist/channel-oauth-refresh.js";
import { refreshFixture } from "./support/channel-refresh.fixture.mjs";

const now = 1800000000000;
const principal = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  role: "tenant_owner",
  authenticationMethods: ["mfa"],
  authenticatedAt: now / 1000,
};
function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = refreshFixture(principal, randomUUID(), now);
  const { oauth, scope, reference, evidence, account } = f;
  const row = {
    oauth: structuredClone(oauth),
    provider_connection_id: oauth.businessId,
    secret_reference: reference(oauth.primaryId),
    refresh_claim_sha256: null,
  };
  const db = {
    async withTenant(_, work) {
      return work({
        async query(sql, args) {
          const one = (value) => ({ rows: [value], rowCount: 1 });
          if (sql.includes("lock_current_operator"))
            return one({ role: principal.role });
          if (sql.includes("FROM tenant_memberships"))
            return one({ id: "member" });
          if (sql.includes("privileged_reauth"))
            return one({ privileged_reauth_minutes: 5 });
          if (sql.includes("FOR SHARE OF t,a"))
            return one({ adapter_id: "adapter" });
          if (sql.includes("FOR UPDATE OF c,r")) return one(row);
          if (sql.includes("UPDATE messaging_connection_revisions")) {
            row.refresh_claim_sha256 = args[3];
            row.refresh_claim_deadline = new Date(args[4]);
          }
          if (sql.includes("WHERE clock_timestamp()"))
            return { rowCount: Number(args[0] <= now && now < args[1]) };
          return one({});
        },
      });
    },
  };
  const options = {
    principal,
    scope,
    db,
    requestId: randomUUID(),
    evidence: () => evidence,
    clientSecret: async () => "synthetic-client",
    resolve: async (ref, owner, flags) => {
      assert.equal(ref, reference(oauth.refreshId));
      assert.ok(isOwnedSecretReference(ref, owner));
      assert.equal(flags.bypassCache, true);
      return { value: "synthetic-old" };
    },
  };
  const store = bind(options);
  const claim = () => store.credentials(account, "refresh");
  return { ...f, options, store, claim, row };
}

test("X binds refresh slots to offline.access without inventing a lifetime", () => {
  const { oauth: base } = refreshFixture(principal, randomUUID(), now);
  delete base.refreshTokenExpiresAtMs;
  for (const field of ["appId", "businessId", "scope", "hasAdvancedAccess"])
    delete base[field];
  const x = {
    ...base,
    provider: "x",
    clientId: "demo",
    mode: "public",
    accountId: "123",
    scopes: ["users.read", "tweet.read", "offline.access"],
  };
  assert.deepEqual(ChannelRefresh.oauth.parse(x).scopes, [...x.scopes].sort());
  const online = { ...x, scopes: x.scopes.slice(0, 2) };
  delete online.refreshId;
  assert.ok(!("refreshId" in ChannelRefresh.oauth.parse(online)));
  for (const change of [
    { refreshTokenExpiresAtMs: now + 5000 },
    { refreshId: undefined },
    { scopes: online.scopes },
    { scopes: [...x.scopes, "dm.write"] },
    { registrationDigest: randomUUID() },
    { refreshId: x.primaryId },
    { refreshId: "secret://caller" },
    { accountId: null },
  ]) {
    const result = ChannelRefresh.oauth.safeParse({ ...x, ...change });
    assert.equal(result.success, false);
  }
});

test("a mismatched or denied request leaves the revision available", async (t) => {
  const { options, claim, row, account, store, evidence } = fixture(t);
  assert.throws(() =>
    bind({
      ...options,
      scope: { ...options.scope, secretReference: "secret://caller" },
    }),
  );
  await assert.rejects(store.credentials(account, "exchange"));
  for (const change of [
    { businessId: "other" },
    { actorId: randomUUID() },
    { revisionId: options.scope.revisionId },
    { revisionId: options.scope.registrationDigest },
  ]) {
    await assert.rejects(
      store.credentials({ ...account, ...change }, "refresh"),
    );
  }
  const saved = structuredClone(evidence);
  for (const change of [
    { eligible: false },
    { expiresAtMs: now },
    { oauth: { ...saved.oauth, scope: saved.oauth.scope + ",extra" } },
  ]) {
    Object.assign(evidence, saved, change);
    await assert.rejects(claim());
    assert.equal(row.refresh_claim_sha256, null);
  }
  Object.assign(evidence, saved);
  assert.equal((await claim()).refreshToken, "synthetic-old");
});

test("a lost sidecar response leaves a durable fence and safe diagnostics", async (t) => {
  const { options, claim, row, account } = fixture(t);
  const resolve = options.resolve;
  options.resolve = () => {
    throw new Error("private diagnostic");
  };
  await assert.rejects(claim(), {
    message: "Channel OAuth refresh unavailable",
  });
  assert.match(row.refresh_claim_sha256, /^[a-f0-9]{64}$/u);
  await assert.rejects(
    bind({ ...options, resolve }).credentials(account, "refresh"),
  );
});

test("revocation during staging prevents publication and repeated completion", async (t) => {
  const { options, claim, evidence, store, grant, account } = fixture(t);
  const { claimId } = await claim();
  let staged = 0,
    published = 0;
  options.stage = async () => {
    staged++;
    evidence.eligible = false;
    return {
      primaryId: randomUUID(),
      refreshId: randomUUID(),
      publish: () => published++,
    };
  };
  for (const proof of ["wrong", claimId, claimId])
    assert.equal(await store.acceptGrant(account, grant, proof), false);
  assert.equal(staged, 1);
  assert.equal(published, 0);
});
