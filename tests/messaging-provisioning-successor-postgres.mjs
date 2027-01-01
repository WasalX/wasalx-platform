import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { bindMessagingCredentialSuccessor as bind } from "../services/control-api/dist/messaging-credential-successor.js";
import {
  stageMessagingCredentials,
  adoptMessagingCredentials,
} from "../services/control-api/dist/messaging-credentials.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyCredentialSuccessor(
  { db, admin, cleanup },
  { owner, peer, other },
  reserve,
) {
  const { tenantId, userId: actorId } = owner;
  const requestId = randomUUID();
  const rows = (sql, args) => db.rows(tenantId, sql, args);
  const pair = {
    accessToken: "synthetic-new-access",
    refreshToken: "synthetic-new-refresh",
  };
  const conflict = (error) => error.getStatus?.() === 409;
  const collect = async (connectionId, expected) => {
    const tasks = (await cleanup.claimMessagingCredentials(100)).filter(
      (row) => row.connection_id === connectionId,
    );
    assert.deepEqual(
      tasks
        .map((row) => row.credential_ids)
        .flat()
        .sort(),
      [...expected].sort(),
    );
    for (const task of tasks)
      await cleanup.completeMessagingCredentials(task.id);
  };
  async function setup() {
    const { connectionId, version, provider } = await reserve();
    const reservation = { connectionId, expectedVersion: version, provider };
    const writes = [];
    const writer = {
      async storeMessagingCredential(ref, value) {
        writes.push({ ref, value });
      },
    };
    const { stageId } = await stageMessagingCredentials(
      db,
      writer,
      owner,
      requestId,
      reservation,
      {
        primary: { accessToken: "synthetic-original-access" },
        refresh: { value: "synthetic-original-refresh" },
      },
    );
    const reference = (id) =>
      `secret://${tenantId}/connections/${connectionId}/${provider}/${id}`;
    const registrationDigest = "a".repeat(64);
    const oauth = {
      provider,
      registrationDigest,
      primaryId: writes[0].ref.split("/").at(-1),
      refreshId: writes[1].ref.split("/").at(-1),
    };
    const scope = {
      tenantId,
      actorId,
      provider,
      connectionId,
      version: version + 1,
      revisionId: randomUUID(),
      registrationDigest,
    };
    const account = randomUUID();
    let fault;
    async function publish(client, value, initial = false) {
      const id = initial ? scope.revisionId : randomUUID();
      if (fault === "refresh") value.refreshId = oauth.refreshId;
      await client.query(
        `INSERT INTO messaging_connection_revisions
           (tenant_id,connection_id,id,revision_no,configuration,capability_snapshot,published_at)
         VALUES ($1,$2,$3,$4,$5,$6,now())`,
        [
          tenantId,
          connectionId,
          id,
          initial ? 1 : 2,
          { oauth: value },
          providerCapabilities[provider],
        ],
      );
      await client.query(
        `UPDATE messaging_connections SET state='WORKING',version=version+1,
           active_revision_id=$2,provider_connection_id=$3,secret_reference=$4 WHERE id=$1`,
        [
          connectionId,
          id,
          account,
          reference(fault === "primary" ? oauth.primaryId : value.primaryId),
        ],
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
      if (fault === "version")
        await client.query(
          "UPDATE messaging_connections SET version=version+1 WHERE id=$1",
          [connectionId],
        );
      if (fault === "throw" || fault === "caught")
        throw new Error(pair.refreshToken);
      return fault === "revision" ? scope.revisionId : id;
    }
    await adoptMessagingCredentials(
      db,
      owner,
      requestId,
      reservation,
      stageId,
      async (client) => {
        await publish(client, oauth, true);
      },
    );
    writes.length = 0;
    const options = { db, writer, principal: owner, requestId, publish };
    const stages = () =>
      rows(
        `SELECT id,owner_id,state,credential_ids FROM messaging_credential_stages WHERE connection_id=$1 ORDER BY connection_version`,
        [connectionId],
      );
    const adopt = (receipt, failure, actor = owner) =>
      db.withTenant(actor.tenantId, async (client) => {
        fault = failure;
        await client.query(
          "SELECT set_config('app.actor_id',$1,true),set_config('app.request_id',$2,true)",
          [actor.userId, requestId],
        );
        const { primaryId, refreshId } = receipt;
        if (failure === "caught") {
          await assert.rejects(
            receipt.publish(client, { ...oauth, primaryId, refreshId }),
            conflict,
          );
          return;
        }
        const id = await receipt.publish(client, {
          ...oauth,
          primaryId,
          refreshId,
        });
        await collect(connectionId, []);
        if (failure === "rollback") throw new Error("outer rejection");
        return id;
      });
    const revoke = () =>
      rows(
        "UPDATE messaging_connections SET state='REVOKED',version=version+1 WHERE id=$1",
        [connectionId],
      );
    return {
      scope,
      options,
      stages,
      adopt,
      writes,
      reference,
      revoke,
      stage: bind(options),
    };
  }
  const f = await setup();
  const { connectionId, revisionId } = f.scope;
  for (const change of [
    { version: 4 },
    { revisionId: randomUUID() },
    { provider: "slack" },
    { registrationDigest: "b".repeat(64) },
  ])
    await assert.rejects(f.stage({ ...f.scope, ...change }, pair), conflict);
  await assert.rejects(
    bind({
      ...f.options,
      principal: { ...owner, authenticationMethods: [] },
    })(f.scope, pair),
    { status: 403 },
  );
  assert.deepEqual(f.writes, []);
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "privacy:" + tenantId,
    ]);
    await assert.rejects(f.stage(f.scope, pair), conflict);
  });
  const results = await Promise.allSettled([
    f.stage(f.scope, pair),
    f.stage(f.scope, pair),
  ]);
  const [win] = results.filter((r) => r.status === "fulfilled");
  assert.equal(
    results.filter((r) => r.status === "rejected" && conflict(r.reason)).length,
    1,
  );
  const receipt = win.value;
  const { primaryId, refreshId } = receipt;
  const before = await f.stages();
  const [old, next] = before;
  assert.deepEqual(
    before.map((r) => r.state),
    ["BOUND", "READY"],
  );
  assert.deepEqual(next.credential_ids, [primaryId, refreshId]);
  assert.equal(
    new Set([...old.credential_ids, ...next.credential_ids]).size,
    4,
  );
  assert.deepEqual(f.writes, [
    { ref: f.reference(primaryId), value: { accessToken: pair.accessToken } },
    { ref: f.reference(refreshId), value: { value: pair.refreshToken } },
  ]);
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      "SELECT id FROM messaging_credential_stages WHERE connection_id=$1",
      [connectionId],
    ),
    [],
  );
  await assert.rejects(
    rows("UPDATE messaging_credential_stages SET owner_id=NULL WHERE id=$1", [
      old.id,
    ]),
    { code: "42501" },
  );
  await assert.rejects(receipt.publish(admin, {}), conflict);
  await assert.rejects(
    f.adopt({ ...receipt, refreshId: old.credential_ids[1] }),
    conflict,
  );
  await f.adopt(receipt, "caught");
  assert.deepEqual(await f.stages(), before);
  for (const actor of [other, peer])
    await assert.rejects(f.adopt(receipt, undefined, actor), conflict);
  for (const failure of [
    "primary",
    "refresh",
    "revision",
    "version",
    "throw",
    "rollback",
  ]) {
    await assert.rejects(
      f.adopt(receipt, failure),
      (error) =>
        (failure === "rollback"
          ? error.message === "outer rejection"
          : conflict(error)) &&
        !JSON.stringify(error).includes(pair.refreshToken),
    );
    assert.deepEqual(await f.stages(), before);
    await collect(connectionId, []);
  }
  const id = await f.adopt(receipt);
  assert.notEqual(id, revisionId);
  await assert.rejects(f.adopt(receipt), conflict);
  assert.deepEqual(
    await rows(
      "SELECT version,active_revision_id,secret_reference FROM messaging_connections WHERE id=$1",
      [connectionId],
    ),
    [
      {
        version: "4",
        active_revision_id: id,
        secret_reference: f.reference(primaryId),
      },
    ],
  );
  assert.deepEqual(await f.stages(), [
    { ...old, owner_id: null },
    { ...next, state: "BOUND" },
  ]);
  await collect(connectionId, old.credential_ids);
  const audit = await rows(
    "SELECT * FROM audit_events WHERE target_id=$1 AND request_id=$2",
    [next.id, requestId],
  );
  assert.equal(audit.length, 3);
  assert.ok(audit.every((row) => row.actor_id === actorId));
  for (const slot of next.credential_ids)
    assert.ok(!JSON.stringify(audit).includes(slot));
  assert.doesNotMatch(
    JSON.stringify(audit),
    /synthetic-|secret:\/\/|credential_ids|binding_sha256/u,
  );
  await f.revoke();
  await collect(connectionId, next.credential_ids);

  const stale = await setup();
  const staged = await stale.stage(stale.scope, pair);
  const [original, unused] = await stale.stages();
  await admin.query(
    "UPDATE messaging_credential_stages SET expires_at='-infinity' WHERE id=$1",
    [unused.id],
  );
  await assert.rejects(stale.adopt(staged), conflict);
  await collect(stale.scope.connectionId, unused.credential_ids);
  assert.deepEqual(await stale.stages(), [original]);
  const pending = await stale.stage(stale.scope, pair);
  await stale.revoke();
  await assert.rejects(stale.adopt(pending), conflict);
  await collect(stale.scope.connectionId, [
    ...original.credential_ids,
    pending.primaryId,
    pending.refreshId,
  ]);

  const lost = await setup();
  const fail = bind({
    ...lost.options,
    writer: {
      async storeMessagingCredential(ref, value) {
        if (value.value) throw new Error(ref + value.value);
      },
    },
  });
  await assert.rejects(
    fail(lost.scope, pair),
    (error) =>
      error.getStatus?.() === 503 &&
      !JSON.stringify(error).includes(pair.refreshToken),
  );
  const [prior, partial] = await lost.stages();
  assert.equal(partial.state, "WRITING");
  await lost.revoke();
  await collect(lost.scope.connectionId, prior.credential_ids);
  await admin.query(
    "UPDATE messaging_credential_stages SET expires_at='-infinity' WHERE id=$1",
    [partial.id],
  );
  await collect(lost.scope.connectionId, partial.credential_ids);

  const replaced = await setup();
  const reserveAsPeer = bind({ ...replaced.options, principal: peer });
  const waiting = await reserveAsPeer(
    { ...replaced.scope, actorId: peer.userId },
    pair,
  );
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, peer.userId],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES ($1,$2,$3,'ACTIVE')",
      [tenantId, peer.userId, peer.role],
    );
  });
  await assert.rejects(replaced.adopt(waiting, undefined, peer), conflict);
  assert.deepEqual(
    (await replaced.stages()).map((r) => r.state),
    ["BOUND", "READY"],
  );
}
