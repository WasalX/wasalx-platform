import { verifyMetaSocialSetup } from "./meta-social-setup-postgres.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import {
  recoverMessagingConnectionStage,
  stageMessagingConnection,
  reserveMessagingConnection,
} from "../services/control-api/dist/messaging-provisioning.js";
import { pollFor } from "./support/poll-for.mjs";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

async function operator(admin, existing) {
  // Guarantee a case-changing hex digit even in a randomly seeded UUID.
  const tenantId = existing ?? "a" + randomUUID().slice(1);
  const userId = "b" + randomUUID().slice(1),
    email = userId + "@example.invalid";
  const role = existing ? "tenant_admin" : "tenant_owner";
  if (!existing)
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic setup',$2,'ACTIVE')",
      [tenantId, "setup-" + tenantId],
    );
  await admin.query(
    "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Synthetic operator')",
    [userId, userId, email],
  );
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO tenant_settings(tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [tenantId],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES ($1,$2,$3,'ACTIVE')",
      [tenantId, userId, role],
    );
  });
  return {
    tenantId,
    userId,
    subject: userId,
    email,
    role,
    authenticationMethods: ["mfa"],
    authenticatedAt: Math.floor(Date.now() / 1000),
  };
}

const status = (code) => (error) => error.getStatus?.() === code;
export async function verifyMessagingProvisioning(
  adminUrl,
  appUrl,
  cleanupUrl,
) {
  const admin = new Client({ connectionString: adminUrl });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  const db = new DatabaseService();
  if (previous === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous;
  await admin.connect();
  try {
    const owner = await operator(admin);
    const peer = await operator(admin, owner.tenantId);
    const other = await operator(admin);
    const requestId = randomUUID();
    const stage = (actor, provider = "slack", extra = {}) =>
      stageMessagingConnection(db, actor, requestId, {
        provider,
        name: "Synthetic setup",
        ...extra,
      });
    const claim = (actor, row, extra = {}) =>
      reserveMessagingConnection(db, actor, requestId, {
        connectionId: row.connectionId,
        provider: row.provider,
        expectedVersion: row.version,
        ...extra,
      });
    const rows = (sql, args = []) => db.rows(owner.tenantId, sql, args);
    for (const change of [
      { role: "tenant_admin" },
      { subject: peer.subject },
      { tenantId: other.tenantId },
    ])
      await assert.rejects(stage({ ...owner, ...change }), status(403));

    const [one, two, foreign, bot] = await Promise.all([
      stage(owner),
      stage(owner),
      stage(other),
      stage(peer, "telegram"),
    ]);
    assert.equal(
      new Set([one, two, foreign, bot].map((r) => r.connectionId)).size,
      4,
    );
    assert.deepEqual(one, {
      connectionId: one.connectionId,
      provider: "slack",
      channelType: "SLACK",
      version: 1,
      state: "PROVISIONING",
    });
    assert.deepEqual(
      await rows("SELECT id FROM messaging_connections WHERE id=$1", [
        foreign.connectionId,
      ]),
      [],
    );
    assert.deepEqual(
      await rows(
        "SELECT capability_snapshot FROM messaging_provider_adapters WHERE provider_key='slack'",
      ),
      [{ capability_snapshot: providerCapabilities.slack }],
    );
    await assert.rejects(claim(other, one), status(409));
    await assert.rejects(claim(peer, one), status(409));
    for (const change of [{ provider: "telegram" }, { expectedVersion: 2 }])
      await assert.rejects(claim(owner, one, change), status(409));
    const unverified = { ...owner, authenticationMethods: [] };
    await assert.rejects(claim(unverified, one), status(403));
    const [a, b, c, d] = await Promise.allSettled([
      claim(owner, one),
      claim(owner, one),
      claim(other, foreign),
      claim(peer, bot),
    ]);
    const winner = [a, b].find((r) => r.status === "fulfilled");
    const loser = [a, b].find((r) => r.status === "rejected");
    assert.equal(loser.reason.getStatus(), 409);
    assert.deepEqual(winner.value, {
      ...one,
      version: 2,
      tenantId: owner.tenantId,
      actorId: owner.userId,
    });
    assert.equal(c.value.tenantId, other.tenantId);
    assert.equal(d.value.actorId, peer.userId);
    await assert.rejects(
      claim(owner, one, { expectedVersion: 2 }),
      status(409),
    );
    await assert.rejects(
      rows(
        "UPDATE messaging_connections SET state='WORKING',version=version+1 WHERE id=$1",
        [one.connectionId],
      ),
      (error) => error.code === "23514",
    );
    await assert.rejects(stage(unverified, "x"), status(403));
    const x = await stage(owner, "x");
    assert.deepEqual(x, {
      connectionId: x.connectionId,
      provider: "x",
      channelType: "X",
      version: 1,
      state: "PROVISIONING",
    });
    await stage(other, "x");
    assert.deepEqual(
      await rows(
        "SELECT capability_snapshot FROM messaging_provider_adapters WHERE provider_key='x'",
      ),
      [{ capability_snapshot: providerCapabilities.x }],
    );
    await assert.rejects(claim(unverified, x), status(403));
    await assert.rejects(claim(other, x), status(409));
    await assert.rejects(claim(peer, x), status(409));
    await assert.rejects(claim(owner, x, { expectedVersion: 2 }), status(409));
    await assert.rejects(claim(owner, x, { provider: "slack" }), status(409));
    assert.deepEqual(await claim(owner, x), {
      ...x,
      version: 2,
      tenantId: owner.tenantId,
      actorId: owner.userId,
    });
    await assert.rejects(claim(owner, x), status(409));
    await assert.rejects(claim(owner, x, { expectedVersion: 2 }), status(409));

    for (const { connectionId } of [one, x]) {
      const stored = await rows(
        `SELECT state,version,secret_reference,active_revision_id,legacy_connection_id,provider_connection_id,
        (SELECT count(*) FROM messaging_connection_revisions WHERE connection_id=$1) AS revisions,
        (SELECT count(*) FROM messaging_webhook_routes WHERE connection_id=$1) AS routes
       FROM messaging_connections WHERE id=$1`,
        [connectionId],
      );
      assert.deepEqual(stored, [
        {
          state: "PROVISIONING",
          version: "2",
          secret_reference: null,
          active_revision_id: null,
          legacy_connection_id: null,
          provider_connection_id: null,
          revisions: "0",
          routes: "0",
        },
      ]);
    }

    const pendingX = await stage(owner, "x");
    await rows(
      `UPDATE messaging_provider_adapters
          SET capability_snapshot=capability_snapshot||'{"text":true,"direct":true}'
        WHERE provider_key='x'`,
    );
    await assert.rejects(claim(owner, pendingX), status(409));
    await assert.rejects(stage(owner, "x"), status(409));

    await verifyMetaSocialSetup({
      db,
      owner,
      other,
      stage,
      claim,
      admin,
      cleanupUrl,
    });
    const audit = await rows(
      `SELECT actor_id,new_value FROM audit_events
      WHERE target_id=$1 AND request_id=$2 AND action='messaging.connection.reserved'`,
      [one.connectionId, requestId],
    );
    assert.deepEqual(audit, [
      { actor_id: owner.userId, new_value: { ...one, version: 2 } },
    ]);

    const recover = (actor, operationId, extra = {}) =>
      recoverMessagingConnectionStage(db, actor, randomUUID(), {
        provider: "slack",
        name: "Synthetic setup",
        operationId,
        ...extra,
      });
    const operationId = randomUUID();
    await assert.rejects(recover(owner, operationId), status(409));
    const mixed = {
      ...owner,
      tenantId: owner.tenantId.toUpperCase(),
      userId: owner.userId.toUpperCase(),
    };
    const count = async () =>
      (
        await rows(
          "SELECT count(*)::int AS n FROM messaging_connections WHERE tenant_id=$1",
          [owner.tenantId],
        )
      )[0].n;
    const before = await count();
    const concurrent = await Promise.allSettled([
      stage(owner, "slack", { operationId }),
      stage(mixed, "slack", { operationId }),
    ]);
    assert.equal(await count(), before + 1);
    const original = concurrent.find(
      (result) => result.status === "fulfilled",
    ).value;
    assert.equal(
      concurrent
        .find((result) => result.status === "rejected")
        .reason.getStatus(),
      409,
    );
    const receipt = { connectionId: original.connectionId, version: 1 };
    const newer = await stage(owner, "slack", { operationId: randomUUID() });
    assert.notEqual(newer.connectionId, receipt.connectionId);
    for (const actor of [other, peer])
      await assert.rejects(recover(actor, operationId), status(409));
    await assert.rejects(recover(unverified, operationId), status(403));
    await assert.rejects(
      recover({ ...owner, subject: peer.subject }, operationId),
      status(403),
    );
    for (const change of [{ name: "Other" }, { provider: "telegram" }]) {
      await assert.rejects(recover(owner, operationId, change), status(409));
      await assert.rejects(
        stage(owner, "slack", { operationId, ...change }),
        status(409),
      );
    }
    await assert.rejects(stage(peer, "slack", { operationId }), status(409));
    const independent = await stage(other, "slack", { operationId });
    assert.deepEqual(await recover(other, operationId), {
      connectionId: independent.connectionId,
      version: 1,
    });
    assert.deepEqual(
      await Promise.all([
        recover(owner, operationId),
        recover(mixed, operationId),
      ]),
      [receipt, receipt],
    );
    assert.deepEqual(
      await rows(
        `SELECT c.version,c.secret_reference,c.stage_recover_until-c.created_at =
               make_interval(mins => s.privileged_reauth_minutes) AS bounded,
              (SELECT count(*) FROM audit_events WHERE target_id=c.id::text
                 AND action='messaging.connection.staged') AS staged
         FROM messaging_connections c JOIN tenant_settings s USING(tenant_id) WHERE c.id=$1`,
        [receipt.connectionId],
      ),
      [{ version: "1", secret_reference: null, bounded: true, staged: "1" }],
    );
    const recoveredAudit = await rows(
      "SELECT new_value FROM audit_events WHERE target_id=$1 AND action='messaging.connection.stage_recovered'",
      [receipt.connectionId],
    );
    assert.deepEqual(recoveredAudit, [
      { new_value: original },
      { new_value: original },
    ]);
    assert.equal((await claim(mixed, original)).version, 2);
    await assert.rejects(recover(owner, operationId), status(409));
    await assert.rejects(stage(owner, "slack", { operationId }), status(409));

    // A stage created before upgrade used the tenant header verbatim.
    const legacyId = randomUUID();
    const [legacy] = await rows(
      `SELECT t.id AS channel, t.version AS cv, a.id AS adapter, a.version AS av, m.id AS membership
         FROM messaging_channel_types t JOIN messaging_provider_adapters a
           ON a.tenant_id=t.tenant_id AND a.channel_type_id=t.id
         JOIN tenant_memberships m ON m.tenant_id=t.tenant_id
        WHERE t.tenant_id=$1 AND m.user_id=$2 AND a.provider_key='slack'`,
      [owner.tenantId, owner.userId],
    );
    const oldBinding = createHash("sha256")
      .update(
        JSON.stringify([
          mixed.tenantId,
          owner.userId,
          legacy.membership,
          owner.role,
          legacyId,
          1,
          "slack",
          "SLACK",
          legacy.channel,
          legacy.cv,
          legacy.adapter,
          legacy.av,
          providerCapabilities.slack,
        ]),
      )
      .digest("hex");
    await rows(
      `INSERT INTO messaging_connections
        (tenant_id,id,channel_type_id,provider_adapter_id,provisioning_binding_sha256,name)
        VALUES ($1,$2,$3,$4,$5,'Synthetic legacy')`,
      [owner.tenantId, legacyId, legacy.channel, legacy.adapter, oldBinding],
    );
    const prior = { connectionId: legacyId, provider: "slack", version: 1 };
    await assert.rejects(
      claim({ ...peer, tenantId: mixed.tenantId }, prior),
      status(409),
    );
    assert.equal(
      (await claim({ ...owner, tenantId: mixed.tenantId }, prior)).version,
      2,
    );

    // Seed a past deadline without touching a committed row or advancing its version.
    const expiredId = randomUUID();
    await db.withTenant(owner.tenantId, async (client) => {
      await client.query("SAVEPOINT fresh_stage");
      const fresh = await stageMessagingConnection(
        { withTenant: (_, work) => work(client) },
        owner,
        requestId,
        { provider: "slack", name: "Synthetic setup", operationId: expiredId },
      );
      const {
        rows: [row],
      } = await client.query(
        `SELECT channel_type_id,provider_adapter_id,provisioning_binding_sha256,stage_operation_sha256
         FROM messaging_connections WHERE id=$1`,
        [fresh.connectionId],
      );
      await client.query("ROLLBACK TO fresh_stage");
      await client.query(
        `INSERT INTO messaging_connections
           (tenant_id,id,channel_type_id,provider_adapter_id,provisioning_binding_sha256,
            stage_operation_sha256,name,created_at,stage_recover_until)
         VALUES ($1,$2,$3,$4,$5,$6,'Synthetic setup',now()-interval '2 hours',now()-interval '1 hour')`,
        [
          owner.tenantId,
          fresh.connectionId,
          row.channel_type_id,
          row.provider_adapter_id,
          row.provisioning_binding_sha256,
          row.stage_operation_sha256,
        ],
      );
    });
    await assert.rejects(recover(owner, expiredId), status(409));
    await assert.rejects(
      stage(owner, "slack", { operationId: expiredId }),
      status(409),
    );

    const obsoleteId = randomUUID();
    const obsolete = await stage(peer, "slack", { operationId: obsoleteId });
    assert.deepEqual(await recover(peer, obsoleteId), {
      connectionId: obsolete.connectionId,
      version: 1,
    });
    const sameRole = await operator(admin, owner.tenantId);
    await assert.rejects(recover(sameRole, obsoleteId), status(409));
    let reservation;
    await withFixtureTenant(admin, peer.tenantId, async () => {
      // Pause the principal's first FOR SHARE after the outer snapshot starts.
      // NOWAIT applies to row locks, so use a conflicting table lock here.
      await admin.query("LOCK TABLE tenant_settings IN EXCLUSIVE MODE");
      reservation = Promise.allSettled([claim(peer, obsolete)]);
      await pollFor(
        async () => {
          const wait = await admin.query(
            `SELECT FROM pg_locks
              WHERE relation='tenant_settings'::regclass AND mode='RowShareLock'
                AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
          );
          return wait.rowCount === 1;
        },
        "Reservation must reach the principal lock before replacement",
        10_000,
        25,
      );
      const removed = await admin.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2 RETURNING id",
        [peer.tenantId, peer.userId],
      );
      const added = await admin.query(
        `INSERT INTO tenant_memberships(tenant_id,user_id,role,state)
         VALUES ($1,$2,$3,'ACTIVE') RETURNING id`,
        [peer.tenantId, peer.userId, peer.role],
      );
      assert.notEqual(removed.rows[0].id, added.rows[0].id);
    });
    const [denied] = await reservation;
    assert.equal(denied.status, "rejected");
    assert.equal(denied.reason.getStatus(), 409);
    assert.deepEqual(
      await rows(
        `SELECT version, EXISTS (SELECT FROM audit_events
          WHERE target_id=c.id::text AND action='messaging.connection.reserved') AS reserved
         FROM messaging_connections c WHERE id=$1`,
        [obsolete.connectionId],
      ),
      [{ version: "1", reserved: false }],
    );
    await assert.rejects(recover(peer, obsoleteId), status(409));
    await assert.rejects(
      stage(peer, "slack", { operationId: obsoleteId }),
      status(409),
    );
    const replacement = await stage(peer);
    assert.deepEqual(await claim(peer, replacement), {
      ...replacement,
      version: 2,
      tenantId: peer.tenantId,
      actorId: peer.userId,
    });

    for (const insert of [
      `INSERT INTO messaging_connection_revisions
        (tenant_id,connection_id,revision_no,capability_snapshot) VALUES ($1,$2,1,'{}')`,
      `INSERT INTO messaging_webhook_routes
        (tenant_id,connection_id,route_token_hash,provider_path,state)
        VALUES ($1,$2,encode(sha256(uuid_send($2)),'hex'),'slack','PAUSED')`,
    ]) {
      await raceChildInsert(insert, "reserve");
      await raceChildInsert(insert, "recover");
    }

    async function raceChildInsert(insert, operation) {
      const childAttempt = randomUUID();
      const staged = await stage(owner, "slack", {
        operationId: childAttempt,
      });
      let pending;
      await withFixtureTenant(admin, owner.tenantId, async () => {
        await admin.query(insert, [owner.tenantId, staged.connectionId]);
        pending = Promise.allSettled([
          operation === "reserve"
            ? claim(owner, staged)
            : recover(owner, childAttempt),
        ]);
        await pollFor(
          async () => {
            await admin.query("SELECT pg_stat_clear_snapshot()");
            const wait = await admin.query(
              `SELECT FROM pg_stat_activity WHERE datname=current_database()
                AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
                AND wait_event_type='Lock' AND query LIKE '%FROM messaging_connections%'`,
            );
            return wait.rowCount === 1;
          },
          `${operation} must wait for the child insert`,
          10_000,
          25,
        );
      });
      const [result] = await pending;
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.getStatus(), 409);
      const sql = "SELECT version,state FROM messaging_connections WHERE id=$1";
      assert.deepEqual(await rows(sql, [staged.connectionId]), [
        { version: "1", state: "PROVISIONING" },
      ]);
    }

    const sms = { channelType: "SMS" };
    const voice = { channelType: "VOICE" };
    const customId = randomUUID();
    const custom = await stage(owner, "custom_http", {
      ...sms,
      operationId: customId,
    });
    await stage(owner, "custom_http", voice);
    await assert.rejects(
      recover(owner, customId, { provider: "custom_http", ...voice }),
      status(409),
    );
    assert.deepEqual(
      await recover(owner, customId, { provider: "custom_http", ...sms }),
      { connectionId: custom.connectionId, version: 1 },
    );
    await assert.rejects(claim(owner, custom, voice), status(409));
    assert.equal((await claim(owner, custom, sms)).version, 2);

    const policyId = randomUUID();
    await stage(owner, "slack", { operationId: policyId });
    for (const change of [
      "capability_snapshot=capability_snapshot-'threads'",
      "capability_snapshot=capability_snapshot||'{\"groups\":false}'",
      "configuration_schema='{\"unknown\":true}'",
      "state='RETIRED'",
    ]) {
      await rows(
        `UPDATE messaging_provider_adapters SET ${change} WHERE provider_key='slack'`,
      );
      await assert.rejects(recover(owner, policyId), status(409));
      await assert.rejects(claim(owner, two), status(409));
      await assert.rejects(stage(owner), status(409));
      await rows(
        "UPDATE messaging_provider_adapters SET capability_snapshot=$1,configuration_schema='{}',state='ACTIVE' WHERE provider_key='slack'",
        [providerCapabilities.slack],
      );
    }
    await rows(
      "UPDATE messaging_provider_adapters SET version=version+1 WHERE provider_key='slack'",
    );
    await assert.rejects(claim(owner, two), status(409));
    await assert.rejects(recover(owner, policyId), status(409));
    const fresh = await stage(owner);
    await rows(
      "UPDATE messaging_channel_types SET state='RETIRED' WHERE channel_key='SLACK'",
    );
    await assert.rejects(claim(owner, fresh), status(409));
    await assert.rejects(stage(owner), status(409));
    return { reserved: 8 };
  } finally {
    await Promise.all([db.onModuleDestroy(), admin.end()]);
  }
}
