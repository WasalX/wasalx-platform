import { verifyMetaSocialSetup } from "./meta-social-setup-postgres.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import {
  stageMessagingConnection,
  reserveMessagingConnection,
} from "../services/control-api/dist/messaging-provisioning.js";
import {
  bindChannelOAuthAttempts,
  claimChannelOAuthProof,
} from "../services/control-api/dist/channel-oauth-attempts.js";
import { bindSlackOAuthAttempts } from "../services/control-api/dist/messaging-oauth-attempts.js";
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

    await verifySlackAttempts({
      admin,
      db,
      stage,
      claim,
      rows,
      owner,
      peer,
      other,
      bot: d.value,
      one: winner.value,
    });
    await verifyChannelAttempts(
      admin,
      db,
      peer,
      other,
      await claim(peer, await stage(peer, "tiktok")),
    );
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
    return { reserved: 6 };
  } finally {
    await Promise.all([db.onModuleDestroy(), admin.end()]);
  }
}

async function verifySlackAttempts({
  admin,
  db,
  stage,
  claim,
  rows,
  owner,
  peer,
  other,
  bot,
  one,
}) {
  const { tenantId } = owner;
  const bind = (actor, row) =>
    bindSlackOAuthAttempts(db, actor, randomUUID(), {
      connectionId: row.connectionId,
      expectedVersion: row.version,
    });
  await assert.rejects(bind(other, one), status(409));
  await assert.rejects(bind(peer, one), status(409));
  await assert.rejects(bind(peer, bot), status(409));
  await assert.rejects(bind(owner, await stage(owner)), status(409));

  const first = await bind(owner, one);
  const callback = await bind(owner, one);
  const attempt = { ...first.context, stateHash: "a".repeat(64) };
  const expiresAt = Date.now() + 120000;
  const issue = () => first.issue({ ...attempt, expiresAt });
  const issued = await Promise.allSettled([issue(), issue()]);
  assert.equal(issued.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(
    issued.find((x) => x.status === "rejected").reason.getStatus(),
    409,
  );
  const key = [one.connectionId];
  const lookup =
    "SELECT consumed FROM messaging_oauth_attempts WHERE connection_id=$1";
  assert.deepEqual(await rows(lookup, key), [{ consumed: false }]);
  assert.deepEqual(await db.rows(other.tenantId, lookup, key), []);
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      "UPDATE messaging_oauth_attempts SET consumed=true WHERE connection_id=$1 RETURNING connection_id",
      key,
    ),
    [],
  );
  assert.equal(
    await callback.consume({ ...attempt, stateHash: "b".repeat(64) }),
    null,
  );

  const results = await Promise.all([
    first.consume(attempt),
    callback.consume(attempt),
  ]);
  assert.deepEqual(results.sort(), [expiresAt, null]);
  assert.equal(await first.consume(attempt), null);
  await assert.rejects(issue(), status(409));
  await assert.rejects(
    rows(
      "UPDATE messaging_oauth_attempts SET consumed=false WHERE connection_id=$1",
      key,
    ),
    { code: "55000" },
  );
  await assert.rejects(
    rows("DELETE FROM messaging_oauth_attempts WHERE connection_id=$1", key),
    { code: "42501" },
  );
  assert.deepEqual(
    await rows(
      `SELECT action,previous_value,new_value FROM audit_events
      WHERE target_id=$1 AND action LIKE 'messaging.oauth.%' ORDER BY action`,
      key,
    ),
    ["messaging.oauth.consumed", "messaging.oauth.issued"].map((action) => ({
      action,
      previous_value: null,
      new_value: null,
    })),
  );

  const expire = () =>
    withFixtureTenant(admin, tenantId, () =>
      admin.query(
        "UPDATE messaging_oauth_attempts SET expires_at=clock_timestamp()-interval '1 second' WHERE connection_id=$1",
        key,
      ),
    );
  await expire();
  const retry = { ...attempt, stateHash: "c".repeat(64) };
  await first.issue({ ...retry, expiresAt });
  await expire();
  assert.equal(await first.consume(retry), null);
  await rows(
    "UPDATE retention_policies SET next_sweep_at=next_sweep_at+interval '1 hour' WHERE tenant_id=$1",
    [tenantId],
  );
  assert.deepEqual(await rows(lookup, key), []);

  // The provider may only receive the workspace from the exact live revision.
  const installation = { teamId: "T123", appId: "A123", botUserId: "U123" };
  const revisionId = randomUUID();
  await db.withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO messaging_connection_revisions
    (tenant_id,connection_id,id,revision_no,configuration,capability_snapshot,state,activated_at)
    VALUES ($1,$2,$3,1,$4,$5,'ACTIVE',now())`,
      [
        tenantId,
        one.connectionId,
        revisionId,
        { installation },
        providerCapabilities.slack,
      ],
    );
    await client.query(
      `UPDATE messaging_connections SET version=version+1,active_revision_id=$2,
    secret_reference='secret://synthetic/credential',state='WORKING' WHERE id=$1`,
      [one.connectionId, revisionId],
    );
  });
  await assert.rejects(first.issue({ ...attempt, expiresAt }), status(409));
  const active = { ...one, version: one.version + 1 };
  const reconnect = await bind(peer, active);
  assert.deepEqual(reconnect.context.previous, installation);
  assert.deepEqual(reconnect.binding, {
    tenantId,
    connectionId: one.connectionId,
    connectionVersion: "3",
    revisionId,
  });
  const pending = { ...reconnect.context, stateHash: "d".repeat(64) };
  await reconnect.issue({ ...pending, expiresAt });
  const another = await bind(owner, active);
  assert.equal(
    await another.consume({ ...another.context, stateHash: pending.stateHash }),
    null,
  );
  await withFixtureTenant(admin, tenantId, () =>
    admin.query(
      "UPDATE tenant_memberships SET id=gen_random_uuid() WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, peer.userId],
    ),
  );
  await assert.rejects(reconnect.consume(pending), status(409));
  assert.equal(await (await bind(peer, active)).consume(pending), null);

  // A committed child insert between context resolution and callback prevents exchange.
  const reserved = await claim(owner, await stage(owner));
  const late = await bind(owner, reserved);
  const stale = { ...late.context, stateHash: "e".repeat(64) };
  await late.issue({ ...stale, expiresAt });
  await rows(
    `INSERT INTO messaging_webhook_routes
    (tenant_id,connection_id,route_token_hash,provider_path,state)
    VALUES ($1,$2,repeat('e',64),'slack','PAUSED')`,
    [tenantId, reserved.connectionId],
  );
  await assert.rejects(late.consume(stale), status(409));
  assert.deepEqual(await rows(lookup, [reserved.connectionId]), [
    { consumed: false },
  ]);
}

async function verifyChannelAttempts(admin, db, principal, other, receipt) {
  const { tenantId, connectionId, actorId } = receipt;
  const app = {
    provider: "tiktok",
    revisionId: "d".repeat(64),
    appId: "123",
    businessId: null,
    authorizationUrl: "https://www.tiktok.com/v2/auth/authorize",
    redirectUri: "https://portal.example.test/tiktok/",
  };
  const key = { tenantId, connectionId, actorId, ...app };
  const scope = { ...receipt, revisionId: app.revisionId };
  const options = {
    db,
    scope,
    principal,
    requestId: randomUUID(),
    registration: () => app,
  };
  const bind = (changes = {}) =>
    bindChannelOAuthAttempts({ ...options, ...changes });
  const issue = () => bind().issueState(key, 600);
  const issued = await Promise.allSettled([issue(), issue()]);
  assert.equal(issued.filter((r) => r.status === "fulfilled").length, 1);
  const state = issued.find((r) => r.status === "fulfilled").value;
  const execute = (sql) => db.rows(tenantId, sql, [connectionId]);
  const read =
    "SELECT consumed,sealed_state,callback_hash FROM messaging_oauth_attempts WHERE connection_id=$1";
  assert.deepEqual(await db.rows(other.tenantId, read, [connectionId]), []);
  assert.deepEqual(await execute(read), [
    { consumed: false, sealed_state: null, callback_hash: null },
  ]);
  const stale = [
    { principal: { ...principal, authenticationMethods: [] } },
    { principal: { ...principal, role: "tenant_owner" } },
    { scope: { ...scope, version: 3 } },
    { registration: () => null },
  ];
  for (const change of stale)
    await assert.rejects(bind(change).consumeState(key, state), status(409));
  const stores = [bind(), bind()];
  const results = await Promise.all(
    stores.map((s) => s.consumeState(key, state)),
  );
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(stores[results.indexOf(false)].takeProof(key), null);
  const proof = stores[results.indexOf(true)].takeProof(key);
  const [row] = await execute(read);
  assert.equal(row.consumed, true);
  assert.match(row.callback_hash, /^[a-f0-9]{64}$/u);
  assert.notEqual(row.callback_hash, proof.claimId);
  const claim = (input, changes = {}) =>
    db.withTenant(tenantId, (client) =>
      claimChannelOAuthProof(client, { ...options, ...changes }, input),
    );
  for (const change of stale)
    await assert.rejects(claim(proof, change), status(409));
  const changedAccount = () => ({ ...app, businessId: "changed" });
  await assert.rejects(
    claim(proof, { registration: changedAccount }),
    status(409),
  );
  await assert.rejects(
    claim({ ...proof, claimId: "b".repeat(43) }),
    status(409),
  );
  await assert.rejects(
    db.withTenant(tenantId, async (client) => {
      await claimChannelOAuthProof(client, options, proof);
      throw new Error("adoption rolled back");
    }),
    /adoption rolled back/u,
  );
  const claims = await Promise.allSettled([claim(proof), claim(proof)]);
  assert.equal(claims.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(await execute(read), [
    { consumed: true, sealed_state: null, callback_hash: null },
  ]);
  await assert.rejects(
    execute(
      "UPDATE messaging_oauth_attempts SET callback_hash=repeat('a',64) WHERE connection_id=$1",
    ),
    { code: "55000" },
  );
  await assert.rejects(
    execute(
      "UPDATE messaging_oauth_attempts SET sealed_state='bad' WHERE connection_id=$1",
    ),
    { code: "42501" },
  );
  const expire = () =>
    withFixtureTenant(admin, tenantId, () =>
      admin.query(
        "UPDATE messaging_oauth_attempts SET expires_at=clock_timestamp()-interval '1 second' WHERE connection_id=$1",
        [connectionId],
      ),
    );
  const replacement = async () => {
    const store = bind();
    assert.equal(await store.consumeState(key, await issue()), true);
    return store.takeProof(key);
  };
  await expire();
  const unused = await issue();
  await expire();
  assert.equal(await bind().consumeState(key, unused), false);
  const expired = await replacement();
  await expire();
  await assert.rejects(claim(expired), status(409));
  const current = await replacement();
  await assert.rejects(claim(expired), status(409));
  await assert.rejects(
    claim({ ...current, claimId: expired.claimId }),
    status(409),
  );
  await claim(current);
  await expire();
  const pending = await issue();
  await withFixtureTenant(admin, tenantId, () =>
    admin.query(
      "UPDATE tenant_memberships SET id=gen_random_uuid() WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, actorId],
    ),
  );
  await assert.rejects(bind().consumeState(key, pending), status(409));
}
