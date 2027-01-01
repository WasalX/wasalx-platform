import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { bindChannelOAuthRefresh as bind } from "../services/control-api/dist/channel-oauth-refresh.js";
import { refreshFixture } from "./support/channel-refresh.fixture.mjs";

export async function verifyChannelRefresh(db, principal, other, reserve) {
  const { tenantId } = principal;
  const rows = (sql, args) => db.rows(tenantId, sql, args);
  const denied = /Channel OAuth refresh unavailable/;
  async function setup() {
    const { connectionId } = await reserve();
    const f = refreshFixture(principal, connectionId, Date.now());
    const { scope, oauth, reference, evidence, account, grant } = f;
    async function publish(client, value, initial = false) {
      const id = initial ? scope.revisionId : randomUUID();
      const revision = [
        tenantId,
        connectionId,
        id,
        initial ? 1 : 2,
        { oauth: value },
      ];
      await client.query(
        `INSERT INTO messaging_connection_revisions
          (tenant_id,connection_id,id,revision_no,configuration,capability_snapshot,published_at)
         VALUES ($1,$2,$3,$4,$5,$6,now())`,
        [...revision, providerCapabilities.tiktok],
      );
      await client.query(
        `UPDATE messaging_connections SET version=version+1,active_revision_id=$2,
           provider_connection_id=$3,secret_reference=$4,state='WORKING' WHERE id=$1`,
        [connectionId, id, value.businessId, reference(value.primaryId)],
      );
      if (!initial)
        await client.query(
          "UPDATE messaging_connection_revisions SET state='RETIRED',activated_at=NULL WHERE id=$1",
          [scope.revisionId],
        );
      await client.query(
        "UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=now() WHERE id=$1",
        [id],
      );
      return id;
    }
    await db.withTenant(tenantId, (client) => publish(client, oauth, true));
    const read = () =>
      rows(
        `SELECT version,active_revision_id,state,secret_reference FROM messaging_connections WHERE id=$1`,
        [connectionId],
      );
    const options = {
      principal,
      db,
      requestId: randomUUID(),
      scope,
      evidence: () => evidence,
      async resolve(ref) {
        assert.equal(ref, reference(oauth.refreshId));
        // Independent transaction sees the committed fence before resolution.
        const receipt = await rows(
          "SELECT refresh_claim_sha256 FROM messaging_connection_revisions WHERE id=$1",
          [scope.revisionId],
        );
        assert.match(receipt[0].refresh_claim_sha256, /^[0-9a-f]{64}$/u);
        return { value: "synthetic-old" };
      },
      clientSecret: async () => "synthetic-client",
      stage: async () => ({
        primaryId: randomUUID(),
        refreshId: randomUUID(),
        publish,
      }),
    };
    const start = async (store = bind(options)) => {
      const { claimId } = await store.credentials(account, "refresh");
      return () => store.acceptGrant(account, grant, claimId);
    };
    return { ...f, options, read, start, publish };
  }

  const f = await setup();
  const { scope, options, account } = f;
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      "SELECT * FROM messaging_connection_revisions WHERE id=$1",
      [scope.revisionId],
    ),
    [],
  );
  for (const patch of [
    { version: 4 },
    { revisionId: randomUUID() },
    { registrationDigest: "a".repeat(64) },
  ])
    await assert.rejects(
      f.start(bind({ ...options, scope: { ...scope, ...patch } })),
      denied,
    );
  await assert.rejects(
    bind(options).credentials({ ...account, actorId: other.userId }, "refresh"),
    denied,
  );
  const unverified = { ...principal, authenticationMethods: [] };
  await assert.rejects(
    f.start(bind({ ...options, principal: unverified })),
    denied,
  );
  const attempts = await Promise.allSettled([f.start(), f.start()]);
  const winners = attempts.filter((r) => r.status === "fulfilled");
  assert.equal(winners.length, 1);
  await assert.rejects(f.start(), denied);
  await assert.rejects(
    rows(
      "UPDATE messaging_connection_revisions SET refresh_claim_sha256=NULL,refresh_claim_deadline=NULL WHERE id=$1",
      [scope.revisionId],
    ),
    { code: "23514" },
  );
  const accept = winners[0].value;
  assert.equal(await accept(), true);
  assert.equal(await accept(), false);
  const [active] = await f.read();
  assert.equal(active.version, "4");
  assert.notEqual(active.active_revision_id, scope.revisionId);
  assert.notEqual(active.secret_reference, f.reference(f.oauth.primaryId));
  const audit = await rows(
    "SELECT action,new_value FROM audit_events WHERE request_id=$1 AND action LIKE 'messaging.oauth.refresh.%' ORDER BY action",
    [options.requestId],
  );
  assert.deepEqual(
    audit.map((r) => r.action),
    ["messaging.oauth.refresh.accepted", "messaging.oauth.refresh.claimed"],
  );
  assert.doesNotMatch(JSON.stringify(audit), /synthetic|secret:|claimId/u);

  const expired = await setup();
  expired.evidence.expiresAtMs = expired.evidence.validFromMs;
  await assert.rejects(expired.start(), denied);
  const cases = ["revoked", "paused", "scope", "missing", "wrong", "stale"];
  for (const fail of cases) {
    const x = await setup();
    const finish = await x.start();
    if (fail === "revoked") x.evidence.eligible = false;
    if (fail === "paused")
      await rows(
        "UPDATE messaging_connections SET state='PAUSED',version=version+1 WHERE id=$1",
        [x.scope.connectionId],
      );
    if (fail === "scope") x.grant.scope += ",extra";
    if (fail === "missing" || fail === "wrong")
      x.options.stage = async () => ({
        primaryId: randomUUID(),
        refreshId: randomUUID(),
        async publish(client, next) {
          if (fail === "wrong")
            return x.publish(client, { ...next, refreshId: randomUUID() });
        },
      });
    if (fail === "stale")
      await db.withTenant(tenantId, (client) =>
        x.publish(client, {
          ...x.oauth,
          primaryId: randomUUID(),
          refreshId: randomUUID(),
        }),
      );
    const before = await x.read();
    assert.equal(await finish(), false);
    assert.deepEqual(await x.read(), before);
    await assert.rejects(x.start(), denied);
  }
}
