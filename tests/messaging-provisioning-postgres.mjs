import { verifyMetaSocialSetup } from "./meta-social-setup-postgres.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import {
  stageMessagingConnection,
  reserveMessagingConnection,
  withReservedMessagingConnection,
} from "../services/control-api/dist/messaging-provisioning.js";
import {
  stageMessagingCredentials as stageSet,
  adoptMessagingCredentials as adoptSet,
  registerTelegramWebhook,
} from "../services/control-api/dist/messaging-credentials.js";
import {
  claimRouteProof,
  stageArgs,
} from "../services/control-api/dist/messaging-route-preissuance.js";
import { reserveMessagingProviderIdentity } from "../services/control-api/dist/messaging-provider-identity.js";
import { SecretCleanupRepository } from "../services/control-api/dist/secret-cleanup.repository.js";
import { pollFor } from "./support/poll-for.mjs";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

async function operator(admin, existing) {
  const tenantId = existing ?? randomUUID();
  const userId = randomUUID(),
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

    const obsolete = await stage(peer);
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
        VALUES ($1,$2,repeat('b',64),'slack','PAUSED')`,
    ]) {
      const staged = await stage(owner);
      let pending;
      await withFixtureTenant(admin, owner.tenantId, async () => {
        await admin.query(insert, [owner.tenantId, staged.connectionId]);
        pending = Promise.allSettled([claim(owner, staged)]);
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
          "Reservation must wait for the child insert",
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

    const actors = { owner, peer, other };
    const reserve = async () => claim(owner, await stage(owner));
    await verifyCredentialStages(
      { db, admin, rows, cleanupUrl },
      actors,
      reserve,
    );

    await verifyTelegramRegistration({
      db,
      admin,
      owner,
      other,
      stage,
      claim,
      requestId,
      rows,
    });

    const sms = { channelType: "SMS" };
    const voice = { channelType: "VOICE" };
    const custom = await stage(owner, "custom_http", sms);
    await stage(owner, "custom_http", voice);
    await assert.rejects(claim(owner, custom, voice), status(409));
    assert.equal((await claim(owner, custom, sms)).version, 2);

    for (const change of [
      "capability_snapshot=capability_snapshot-'threads'",
      "capability_snapshot=capability_snapshot||'{\"groups\":false}'",
      "configuration_schema='{\"unknown\":true}'",
      "state='RETIRED'",
    ]) {
      await rows(
        `UPDATE messaging_provider_adapters SET ${change} WHERE provider_key='slack'`,
      );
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
    const fresh = await stage(owner);
    await rows(
      "UPDATE messaging_channel_types SET state='RETIRED' WHERE channel_key='SLACK'",
    );
    await assert.rejects(claim(owner, fresh), status(409));
    await assert.rejects(stage(owner), status(409));
    return { reserved: 5 };
  } finally {
    await Promise.all([db.onModuleDestroy(), admin.end()]);
  }
}

async function verifyCredentialStages(
  { db, admin, rows, cleanupUrl },
  { owner, peer, other },
  reserveConnection,
) {
  const previous = process.env.SECRET_CLEANUP_DATABASE_URL;
  process.env.SECRET_CLEANUP_DATABASE_URL = cleanupUrl;
  const cleanup = new SecretCleanupRepository();
  if (previous === undefined) delete process.env.SECRET_CLEANUP_DATABASE_URL;
  else process.env.SECRET_CLEANUP_DATABASE_URL = previous;
  try {
    const requestId = randomUUID();
    const reserve = async () => {
      const { provider, connectionId, version } = await reserveConnection();
      return { provider, connectionId, expectedVersion: version };
    };
    const values = {
      primary: { accessToken: "synthetic-messaging-token" },
      signing: { hmacKey: "synthetic-signing-key" },
    };
    const writes = [];
    const writer = {
      async storeMessagingCredential(ref, value, deadline) {
        writes.push({ ref, value, deadline });
      },
    };
    const store = (reservation, actor = owner, secrets = writer) =>
      stageSet(db, secrets, actor, requestId, reservation, values);
    const adopt = (reservation, id, activate, actor = owner) =>
      adoptSet(db, actor, requestId, reservation, id, activate);
    const state = async (id) =>
      (
        await rows(
          "SELECT state FROM messaging_credential_stages WHERE id=$1",
          [id],
        )
      )[0]?.state;
    const expire = (id) =>
      admin.query(
        "UPDATE messaging_credential_stages SET expires_at='-infinity' WHERE id=$1",
        [id],
      );
    const claimCleanup = () => cleanup.claimMessagingCredentials(100);
    await verifyRouteProofClaims(
      { db, rows, owner, other, requestId, expire, claimCleanup, cleanup },
      await reserve(),
    );
    const binding = await reserve();
    for (const actor of [peer, other])
      await assert.rejects(store(binding, actor), status(409));
    await assert.rejects(
      store(binding, { ...owner, authenticationMethods: [] }),
      status(403),
    );
    for (const change of [{ expectedVersion: 3 }, { provider: "telegram" }])
      await assert.rejects(store({ ...binding, ...change }), status(409));
    await assert.rejects(
      store({ ...binding, secretReference: "secret://invalid" }),
      status(400),
    );
    assert.deepEqual(writes, []);

    const receipt = await store(binding);
    const { stageId } = receipt;
    assert.deepEqual(receipt, { stageId, version: binding.expectedVersion });
    const [locked] = await rows(
      "SELECT expires_at - interval '1 minute' AS deadline FROM messaging_credential_stages WHERE id=$1",
      [stageId],
    );
    assert.deepEqual(
      writes.map((w) => w.deadline),
      [locked.deadline.toISOString(), locked.deadline.toISOString()],
    );
    assert.equal(await state(stageId), "READY");
    await assert.rejects(store(binding), status(409));
    assert.deepEqual(
      writes.map((w) => w.value),
      Object.values(values),
    );
    const prefix = `secret://${owner.tenantId}/connections/${binding.connectionId}/slack/`;
    assert.notEqual(writes[0].ref, writes[1].ref);
    for (const { ref } of writes) {
      assert.ok(ref.startsWith(prefix));
      assert.match(
        ref.slice(prefix.length),
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u,
      );
    }
    assert.deepEqual(
      await db.rows(
        other.tenantId,
        "SELECT id FROM messaging_credential_stages WHERE id=$1",
        [stageId],
      ),
      [],
    );
    const denied = (error) => error.code === "42501";
    for (const sql of [
      "UPDATE messaging_credential_stages SET credential_ids=ARRAY[gen_random_uuid()]",
      "DELETE FROM messaging_credential_stages",
      "SELECT * FROM app.claim_messaging_credential_cleanup(1)",
      "SELECT app.complete_messaging_credential_cleanup(gen_random_uuid())",
    ])
      await assert.rejects(rows(sql), denied);
    await cleanup.completeMessagingCredentials(stageId);
    assert.equal(await state(stageId), "READY");
    assert.deepEqual(await claimCleanup(), []);
    for (const actor of [peer, other])
      await assert.rejects(
        adopt(binding, stageId, assert.fail, actor),
        status(409),
      );
    await assert.rejects(
      adopt(await reserve(), stageId, assert.fail),
      status(409),
    );
    await assert.rejects(
      adopt(binding, stageId, async () => {}),
      status(409),
    );

    const activate = async (client, refs) => {
      assert.deepEqual(refs, {
        primary: writes[0].ref,
        signing: writes[1].ref,
      });
      const {
        rows: [revision],
      } = await client.query(
        `INSERT INTO messaging_connection_revisions
           (tenant_id,connection_id,revision_no,state,capability_snapshot,activated_at,configuration)
         VALUES ($1,$2,1,'ACTIVE',$3,now(),$4) RETURNING id`,
        [
          owner.tenantId,
          binding.connectionId,
          providerCapabilities.slack,
          { stageId },
        ],
      );
      await client.query(
        `UPDATE messaging_connections SET state='WORKING',active_revision_id=$2,
           version=version+1,secret_reference=$3 WHERE id=$1`,
        [binding.connectionId, revision.id, refs.primary],
      );
    };
    await assert.rejects(
      adopt(binding, stageId, async (...args) => {
        await activate(...args);
        throw new Error("synthetic rollback");
      }),
      /synthetic rollback/,
    );
    assert.equal(await state(stageId), "READY");
    await adopt(binding, stageId, async (client, refs) => {
      await activate(client, refs);
      assert.deepEqual(await claimCleanup(), []);
    });
    // The active revision can point to the full set without publishing a
    // control-only reference to the worker. Join through the exact parent.
    const bound = await rows(
      `SELECT c.secret_reference AS primary_ref,
              s.credential_ids[array_position(s.fields,'signing')] AS signing_id
         FROM messaging_connections c
         JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
           AND r.connection_id=c.id AND r.id=c.active_revision_id AND r.state='ACTIVE'
         JOIN messaging_credential_stages s ON s.tenant_id=c.tenant_id
           AND s.owner_id=c.id AND s.id::text=r.configuration->>'stageId'
        WHERE c.id=$1 AND s.state='BOUND' AND s.connection_version=c.version-1`,
      [binding.connectionId],
    );
    assert.deepEqual(bound, [
      {
        primary_ref: writes[0].ref,
        signing_id: writes[1].ref.slice(prefix.length),
      },
    ]);
    await expire(stageId);
    assert.equal(await state(stageId), "BOUND");
    assert.deepEqual(await claimCleanup(), []);
    await assert.rejects(adopt(binding, stageId, assert.fail), status(409));

    const stale = await reserve();
    const expired = await store(stale);
    await expire(expired.stageId);
    await assert.rejects(
      adopt(stale, expired.stageId, assert.fail),
      status(409),
    );
    // A competing locker wins. The expired row must remain unclaimed.
    await db.withTenant(owner.tenantId, async (client) => {
      await client.query(
        "SELECT id FROM messaging_credential_stages WHERE id=$1 FOR UPDATE",
        [expired.stageId],
      );
      assert.deepEqual(await claimCleanup(), []);
    });
    const [task] = await claimCleanup();
    assert.equal(task.id, expired.stageId);
    assert.deepEqual(
      task.credential_ids.map((id) =>
        writes.some((w) => w.ref.endsWith("/" + id)),
      ),
      [true, true],
    );
    assert.deepEqual(await claimCleanup(), []);
    await admin.query(
      "UPDATE messaging_credential_stages SET retry_at='-infinity',expires_at='infinity' WHERE id=$1",
      [task.id],
    );
    await assert.rejects(adopt(stale, task.id, assert.fail), status(409));
    assert.deepEqual(await claimCleanup(), [task]);
    await cleanup.completeMessagingCredentials(task.id);
    assert.equal(await state(task.id), undefined);

    // The other session must see the durable set before any store, even if
    // the process loses the response and the writer's transaction rolls back.
    const partial = await reserve();
    const observed = [];
    const fail = {
      async storeMessagingCredential(ref, value) {
        const result = await admin.query(
          "SELECT id,state FROM messaging_credential_stages WHERE connection_id=$1",
          [partial.connectionId],
        );
        observed.push(result.rows[0]);
        if (value.hmacKey) throw new Error(ref + value.hmacKey);
      },
    };
    await assert.rejects(
      store(partial, owner, fail),
      (error) =>
        status(503)(error) &&
        !/secret:|synthetic-/u.test(JSON.stringify(error)),
    );
    assert.equal(observed.length, 2);
    assert.deepEqual(observed[0], observed[1]);
    assert.equal(observed[0].state, "WRITING");
    const lost = observed[0].id;
    assert.equal(await state(lost), "WRITING");
    await assert.rejects(adopt(partial, lost, assert.fail), status(409));
    await expire(lost);
    const [abandoned] = await claimCleanup();
    assert.equal(abandoned.id, lost);
    assert.equal(abandoned.credential_ids.length, 2);
    await cleanup.completeMessagingCredentials(lost);

    const changed = await reserve();
    const ready = await store(changed);
    await rows(
      "UPDATE messaging_connections SET version=version+1 WHERE id=$1",
      [changed.connectionId],
    );
    await assert.rejects(
      adopt(changed, ready.stageId, assert.fail),
      status(409),
    );
    await admin.query("DELETE FROM messaging_connections WHERE id=$1", [
      changed.connectionId,
    ]);
    assert.deepEqual(
      (await claimCleanup()).map((row) => row.id),
      [ready.stageId],
    );
    await cleanup.completeMessagingCredentials(ready.stageId);
    const audit = await rows("SELECT * FROM audit_events WHERE target_id=$1", [
      stageId,
    ]);
    assert.equal(audit.length, 3);
    assert.doesNotMatch(
      JSON.stringify(audit),
      /secret:\/\/|synthetic-|credential_ids|binding_sha256/u,
    );
  } finally {
    await cleanup.onModuleDestroy();
  }
}

// Exercise the storage boundary against an actual reservation independently
// of the set of SMS adapters enabled in the catalog.
async function verifyRouteProofClaims(
  { db, rows, owner, other, requestId, expire, claimCleanup, cleanup },
  reservation,
) {
  const token = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(token).digest("hex");
  let args, stageId;
  await withReservedMessagingConnection(
    db,
    owner,
    requestId,
    reservation,
    async (client, binding, current) => {
      args = stageArgs(owner, current, binding);
      const result = await client.query(
        `INSERT INTO messaging_credential_stages
           (tenant_id,connection_id,connection_version,provider,binding_sha256,fields,route_token_sha256)
         VALUES ($1,$2,$3,$4,$5,ARRAY['primary'],$6) RETURNING id`,
        [...args, digest],
      );
      stageId = result.rows[0].id;
    },
  );
  const claim = (scope = args, secret = token, tenant = owner.tenantId) =>
    db.withTenant(tenant, async (client) => {
      const claim = await claimRouteProof(client, scope, secret);
      return claim ? [claim] : [];
    });
  const read = () =>
    rows(
      "SELECT route_id,route_token_sha256,state FROM messaging_credential_stages WHERE id=$1",
      [stageId],
    );
  assert.deepEqual(await claim(args, token, other.tenantId), []);
  assert.deepEqual(
    await claim(args, randomBytes(32).toString("base64url")),
    [],
  );
  for (const [i, value] of [
    other.tenantId,
    randomUUID(),
    3,
    "telegram",
    "0".repeat(64),
  ].entries())
    assert.deepEqual(await claim(args.with(i, value)), []);
  assert.deepEqual(await read(), [
    { route_id: null, route_token_sha256: digest, state: "WRITING" },
  ]);
  await assert.rejects(
    rows(
      "UPDATE messaging_credential_stages SET route_token_sha256=NULL WHERE id=$1",
      [stageId],
    ),
    { code: "42501" },
  );
  await assert.rejects(
    rows("UPDATE messaging_credential_stages SET state='READY' WHERE id=$1", [
      stageId,
    ]),
    { code: "23514" },
  );
  const results = await Promise.all([claim(), claim()]);
  assert.deepEqual(results.flat(), [{ id: stageId }]);
  const [claimed] = await read();
  assert.ok(claimed.route_id);
  assert.equal(claimed.state, "WRITING");
  await assert.rejects(
    rows("UPDATE messaging_credential_stages SET route_id=NULL WHERE id=$1", [
      stageId,
    ]),
    { code: "40001" },
  );
  assert.deepEqual(await claim(), []);
  assert.deepEqual(
    await rows(
      "SELECT id FROM messaging_webhook_routes WHERE connection_id=$1",
      [reservation.connectionId],
    ),
    [],
  );
  const audit = await rows("SELECT * FROM audit_events WHERE target_id=$1", [
    stageId,
  ]);
  assert.equal(audit.length, 1);
  for (const sensitive of [token, digest, claimed.route_id])
    assert.ok(!JSON.stringify(audit).includes(sensitive));
  await expire(stageId);
  const [task] = await claimCleanup();
  assert.equal(task.id, stageId);
  await cleanup.completeMessagingCredentials(task.id);
  assert.deepEqual(await read(), []);
}

async function verifyTelegramRegistration({
  db,
  admin,
  owner,
  other,
  stage,
  claim,
  requestId,
  rows,
}) {
  const { tenantId, userId: actorId } = owner;
  const prepare = async (botId) => {
    const { connectionId, version, provider } = await claim(
      owner,
      await stage(owner, "telegram"),
    );
    const reservation = { connectionId, expectedVersion: version, provider };
    let claimId, reference;
    // Seed the retained getMe identity independently of the controller.
    await withReservedMessagingConnection(
      db,
      owner,
      requestId,
      reservation,
      async (client) => {
        const pending = await reserveMessagingProviderIdentity(
          client,
          {
            tenantId,
            connectionId,
            connectionVersion: String(version),
            revisionId: null,
          },
          { provider, botId },
          { action: "BIND" },
        );
        assert.equal(pending.status, "STARTED");
        claimId = pending.claimId;
      },
    );
    const primary = {
      accessToken: botId + ":synthetic_registration",
      hmacKey: "s".repeat(43),
    };
    const store = () =>
      stageSet(
        db,
        {
          async storeMessagingCredential(ref, value) {
            assert.deepEqual(value, primary);
            reference = ref;
          },
        },
        owner,
        requestId,
        reservation,
        { primary },
      );
    const { stageId } = await store();
    const scope = {
      tenantId,
      actorId,
      connectionId,
      version,
      botId,
      claimId,
      stageId,
    };
    const run = (callback, input = scope, actor = owner) =>
      registerTelegramWebhook(
        db,
        actor,
        requestId,
        input,
        { groupId: "45" },
        callback,
      );
    const read = async () =>
      (
        await rows(
          `SELECT s.state,s.route_id,s.route_token_sha256,c.active_revision_id,c.version,c.secret_reference
         FROM messaging_credential_stages s
         JOIN messaging_connections c ON c.tenant_id=s.tenant_id AND c.id=s.owner_id
        WHERE s.id=$1`,
          [stageId],
        )
      )[0];
    return { scope, reference, run, read, store };
  };
  const { scope, reference, run, read } = await prepare("803731912");
  const { connectionId, stageId, botId } = scope;
  let calls = 0,
    token;
  const register = async (claim) => {
    calls++;
    token = claim.routeToken;
    const committed = await read();
    assert.equal(claim.secretReference, reference);
    assert.equal(committed.state, "READY");
    assert.ok(committed.route_id);
    assert.equal(
      committed.route_token_sha256,
      createHash("sha256").update(token).digest("hex"),
    );
    assert.equal(committed.active_revision_id, null);
    return { registered: true };
  };
  for (const change of [
    { stageId: randomUUID() },
    { claimId: randomUUID() },
    { botId: "803731913" },
    { version: 3 },
  ])
    await assert.rejects(run(register, { ...scope, ...change }), status(409));
  await assert.rejects(
    run(
      register,
      { ...scope, actorId: other.userId, tenantId: other.tenantId },
      other,
    ),
    status(409),
  );
  assert.equal(calls, 0);
  assert.equal((await read()).route_token_sha256, null);

  const outcomes = await Promise.allSettled([run(register), run(register)]);
  assert.equal(calls, 1);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(status(409)(outcomes.find((r) => r.status === "rejected").reason));
  const bound = await read();
  assert.equal(bound.state, "BOUND");
  assert.equal(bound.version, "3");
  assert.equal(bound.secret_reference, reference);
  assert.deepEqual(
    await rows(
      `SELECT c.provider_connection_id,r.configuration,w.id,w.route_token_hash
       FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.id=c.active_revision_id
       JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
        AND w.revision_id=r.id AND w.connection_version=c.version
      WHERE c.id=$1 AND c.state='WORKING' AND r.state='ACTIVE' AND w.state='ACTIVE'`,
      [connectionId],
    ),
    [
      {
        provider_connection_id: botId,
        configuration: {
          stageId,
          installation: { botId },
          zammadHandoff: { groupId: "45" },
        },
        id: bound.route_id,
        route_token_hash: bound.route_token_sha256,
      },
    ],
  );
  const audit = await rows(
    "SELECT * FROM audit_events WHERE target_id=ANY($1::text[])",
    [[stageId, connectionId, bound.route_id, bound.active_revision_id]],
  );
  assert.equal(audit.filter((r) => r.target_id === stageId).length, 4);
  for (const secret of [token, reference, bound.route_token_sha256])
    assert.ok(!JSON.stringify(audit).includes(secret));
  await assert.rejects(run(register), status(409));
  assert.equal(calls, 1);

  const lost = await prepare("803731914");
  let attempts = 0;
  const fail = async () => {
    attempts++;
    throw new Error("uncertain");
  };
  await assert.rejects(lost.run(fail), status(409));
  const pending = await lost.read();
  assert.equal(pending.state, "READY");
  assert.ok(pending.route_id && pending.route_token_sha256);
  assert.equal(pending.active_revision_id, null);
  await assert.rejects(lost.run(fail), status(409));
  assert.equal(attempts, 1);
  assert.deepEqual(await lost.read(), pending);
  // Even removal of an expired cleanup row cannot reset the pending claim.
  await admin.query("DELETE FROM messaging_credential_stages WHERE id=$1", [
    lost.scope.stageId,
  ]);
  const replacement = await lost.store();
  await assert.rejects(
    lost.run(fail, { ...lost.scope, ...replacement }),
    status(409),
  );
  assert.equal(attempts, 1);

  // Simulate a collision outside the caller's RLS view before adoption.
  const collision = await prepare("803731915");
  const foreign = await stage(other, "telegram");
  await assert.rejects(
    collision.run(async (claim) => {
      await db.rows(
        other.tenantId,
        `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,provider_path,route_token_hash)
       VALUES($1,$2,'telegram',$3)`,
        [
          other.tenantId,
          foreign.connectionId,
          createHash("sha256").update(claim.routeToken).digest("hex"),
        ],
      );
      return { registered: true };
    }),
    status(409),
  );
  const foreignRoute = await db.rows(
    other.tenantId,
    "SELECT route_token_hash FROM messaging_webhook_routes WHERE connection_id=$1",
    [foreign.connectionId],
  );
  const rejected = await collision.read();
  assert.deepEqual(foreignRoute, [
    { route_token_hash: rejected.route_token_sha256 },
  ]);
  assert.ok(rejected.route_id);
  assert.equal(rejected.state, "READY");
  assert.equal(rejected.active_revision_id, null);
  const identity = await admin.query(
    "SELECT confirmed FROM messaging_provider_identities WHERE id=$1",
    [collision.scope.connectionId],
  );
  assert.deepEqual(identity.rows, [{ confirmed: false }]);
}
