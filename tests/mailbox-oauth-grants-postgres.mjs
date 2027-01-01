import {
  mailboxGrant,
  assertRedacted,
} from "./support/mailbox-grant.fixture.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import {
  mailboxOAuthGrants,
  mailboxOAuthSlot,
} from "../services/control-api/dist/mailbox-oauth-grants.js";
import { refreshMailboxOAuth } from "../services/control-api/dist/mailbox-oauth.js";

export async function verifyMailboxOAuthGrants({
  admin,
  owner,
  racer,
  database,
  target,
  principal,
  now,
  f,
  foreign,
  instanceId,
}) {
  const { tenantId, ownerId } = f;
  const { scope } = target;
  const grant = mailboxGrant(now());
  const secret = randomBytes(32).toString("base64url");
  let current = target;
  const asOwner = database(owner).withTenant;
  const snapshot = (selection = target) =>
    mailboxOAuthSlot(
      {
        rows: async (id, sql, params) =>
          (await asOwner(id, (c) => c.query(sql, params))).rows,
      },
      selection,
    );
  const empty = await snapshot();
  assert.equal(empty.replaces, null);
  const store = (client, pins = empty, actor = principal, selection = target) =>
    mailboxOAuthGrants({
      target: selection,
      database: database(client),
      principal: actor,
      ...pins,
      requestId: randomUUID(),
      secrets: { resolveHmac: async () => secret },
      resolveTarget: async () => current,
    });
  const lookup = "SELECT * FROM mailbox_oauth_grants WHERE tenant_id=$1";
  const read = async (id = tenantId) => {
    const result = await asOwner(id, (c) => c.query(lookup, [tenantId]));
    return result.rows[0];
  };
  const rotated = {
    status: "refreshed",
    grant: {
      ...grant,
      refreshToken: "second-refresh",
      accessToken: "second-access",
    },
  };
  const first = store(owner),
    second = store(racer);
  const saves = await Promise.allSettled([
    first.saveGrant(scope, grant),
    second.saveGrant(scope, grant),
  ]);
  assert.deepEqual(saves.map((s) => s.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(
    saves.find((s) => s.status === "rejected").reason.message,
    "Mailbox grant is unavailable",
  );
  const firstPin = await snapshot();
  assert.notEqual(firstPin.slotVersion, empty.slotVersion);
  const service = store(
    owner,
    { retentionDays: firstPin.retentionDays, replaces: firstPin.replaces },
    null,
  );
  const access = () =>
    service.resolveAccess(async () => ({ target, expiresAt: now() + 300000 }));
  assert.deepEqual(await access(), {
    status: "active",
    accessToken: grant.accessToken,
    expiresAt: grant.expiresAt,
  });
  const initial = await read();
  const v1 = { grantId: initial.grant_id, generation: 1 };
  assert.deepEqual(firstPin.replaces, v1);
  assert.equal(initial.generation, 1);
  assert.equal(initial.expires_at.getTime(), grant.expiresAt);
  assert.equal(initial.binding_digest.length, 32);
  assert.ok(initial.sealed_grant);
  assert.equal(await read(foreign.tenantId), undefined);
  const slots = async (id = tenantId) =>
    (
      await asOwner(id, (c) =>
        c.query(
          "SELECT * FROM mailbox_oauth_slots WHERE tenant_id=$1 ORDER BY mailbox_id",
          [tenantId],
        ),
      )
    ).rows;
  assert.deepEqual(await slots(foreign.tenantId), []);
  assert.deepEqual(Object.keys((await slots())[0]).sort(), [
    "instance_id",
    "mailbox_id",
    "retain_until",
    "slot_version",
    "tenant_id",
  ]);
  const insertSlot = (tenant, instance) =>
    asOwner(tenant, (c) =>
      c.query(
        "INSERT INTO mailbox_oauth_slots (tenant_id,instance_id,mailbox_id,retain_until) VALUES ($1,$2,'99',now())",
        [tenantId, instance],
      ),
    );
  await assert.rejects(insertSlot(foreign.tenantId, instanceId), {
    code: "42501",
  });
  await assert.rejects(insertSlot(tenantId, randomUUID()), { code: "23503" });
  await assert.rejects(
    asOwner(tenantId, (c) => c.query("DELETE FROM mailbox_oauth_slots")),
    { code: "42501" },
  );
  const denied = await admin.query(`SELECT rolname FROM pg_roles
    WHERE rolname IN ('wasalx_connector_worker','wasalx_provisioner','wasalx_tenant_admin_writer')
      AND NOT has_column_privilege(rolname,'mailbox_oauth_grants','sealed_grant','SELECT')`);
  assert.equal(denied.rowCount, 3);
  const insertAs = (tenant, actor) =>
    asOwner(tenant, (c) =>
      c.query(
        `INSERT INTO mailbox_oauth_grants (tenant_id,actor_id,instance_id,mailbox_id,grant_id,generation,binding_digest,retain_until)
         VALUES($1,$2,$3,'11',gen_random_uuid(),1,$4,now())`,
        [tenantId, actor, instanceId, initial.binding_digest],
      ),
    );
  // Same foreign-tenant refusal for active, suspended and absent members.
  for (const actor of [ownerId, f.memberId, foreign.ownerId]) {
    await assert.rejects(insertAs(foreign.tenantId, actor), {
      code: "42501",
      message:
        'new row violates row-level security policy for table "mailbox_oauth_grants"',
    });
    if (actor !== ownerId)
      await assert.rejects(insertAs(tenantId, actor), { code: "23503" });
  }
  await assert.rejects(first.saveGrant(scope, grant));
  assert.equal(await first.commitRefresh(scope, v1, rotated), false);
  current = { ...target, teamId: "88" };
  assert.equal(await first.loadGrant(scope, v1), null);
  await assert.rejects(store(owner, firstPin).saveGrant(scope, grant));
  current = target;
  assert.equal((await read()).sealed_grant, initial.sealed_grant);

  const workers = [first, second];
  const results = await Promise.all(
    workers.map((worker) => worker.loadGrant(scope, v1)),
  );
  assert.deepEqual(results.filter(Boolean), [
    { ...v1, scope, refreshToken: grant.refreshToken },
  ]);
  const winner = workers[results.findIndex(Boolean)],
    loser = workers[results.indexOf(null)];
  assert.equal((await read()).sealed_grant, null);
  assert.equal(await loser.loadGrant(scope, v1), null);
  assert.equal(await loser.commitRefresh(scope, v1, rotated), false);
  current = { ...target, configurationRevision: "revision-2" };
  assert.equal(await winner.commitRefresh(scope, v1, rotated), false);
  current = target;
  assert.equal(await winner.commitRefresh(scope, v1, rotated), true);
  assert.equal(await winner.commitRefresh(scope, v1, rotated), false);
  assert.equal(await first.disconnect(scope, v1), false);
  await assert.rejects(store(owner, firstPin).saveGrant(scope, grant));
  const v2 = { ...v1, generation: 2 };
  const refreshed = await read();
  assert.equal(refreshed.generation, 2);
  assert.ok(refreshed.sealed_grant);
  assert.notEqual(refreshed.sealed_grant, initial.sealed_grant);
  const renewed = await first.loadGrant(scope, v2);
  assert.equal(renewed.refreshToken, rotated.grant.refreshToken);
  const revoked = { status: "reauthorization_required" };
  assert.equal(await first.commitRefresh(scope, v2, revoked), true);
  const v3 = { ...v1, generation: 3 };
  assert.equal((await read()).generation, 3);
  assert.equal((await read()).sealed_grant, null);
  assert.equal(await second.loadGrant(scope, v3), null);
  const thirdPin = await snapshot();
  assert.deepEqual(thirdPin.replaces, v3);
  assert.equal(thirdPin.slotVersion, firstPin.slotVersion);
  // A failed insert must restore both the previous grant and its slot version.
  await assert.rejects(
    store(owner, thirdPin).saveGrant(scope, { ...grant, expiresAt: now() - 1 }),
  );
  assert.deepEqual(await snapshot(), thirdPin);
  await store(owner, thirdPin).saveGrant(scope, grant);
  const replacement = { grantId: (await read()).grant_id, generation: 1 };
  assert.notEqual(replacement.grantId, v1.grantId);
  assert.equal(await second.loadGrant(scope, v1), null);
  const connected = await snapshot();
  assert.notEqual(connected.slotVersion, thirdPin.slotVersion);
  assert.deepEqual(connected.replaces, replacement);
  await first.loadGrant(scope, replacement);
  assert.equal(await second.disconnect(scope, replacement), true);
  assert.equal(await first.commitRefresh(scope, replacement, rotated), false);
  assert.equal(await read(), undefined);

  const disconnected = await snapshot();
  assert.equal(disconnected.replaces, null);
  assert.notEqual(disconnected.slotVersion, connected.slotVersion);
  assert.notEqual(disconnected.slotVersion, empty.slotVersion);
  await assert.rejects(first.saveGrant(scope, grant));
  await assert.rejects(store(owner, connected).saveGrant(scope, grant));
  await store(owner, disconnected).saveGrant(scope, grant);
  const lost = { grantId: (await read()).grant_id, generation: 1 };
  const abandoned = store(owner);
  let calls = 0;
  const refresh = () =>
    refreshMailboxOAuth(scope, lost, {
      ...abandoned,
      now,
      clientSecret: async () => "synthetic-secret",
      fetch: async () => {
        calls++;
        throw new Error("response lost");
      },
    });
  assert.equal(await refresh(), "exchange_failed");
  assert.equal(await refresh(), "stale_grant");
  assert.equal(calls, 1);
  assert.deepEqual(await access(), { status: "refreshing" });
  await admin.query(
    "UPDATE mailbox_oauth_grants SET updated_at=now()-interval '1 minute' WHERE tenant_id=$1",
    [tenantId],
  );
  assert.deepEqual(await access(), { status: "reauthorization_required" });
  assert.equal(await abandoned.commitRefresh(scope, lost, rotated), false);
  const audit = (
    await admin.query(
      `SELECT actor_id,action,new_value FROM audit_events WHERE tenant_id=$1
     AND target_type='mailbox_grant' ORDER BY chain_seq`,
      [tenantId],
    )
  ).rows;
  const actions = audit.map((r) => r.action);
  assert.deepEqual(
    actions,
    [
      "connected accessed refresh_claimed refreshed refresh_claimed reauthorization_required",
      "connected refresh_claimed disconnected connected refresh_claimed",
    ]
      .join(" ")
      .split(" ")
      .map((event) => "workspace_email.oauth_" + event),
  );
  const records = [initial, refreshed, audit, await slots()];
  assertRedacted(records, secret, scope, grant, rotated.grant);
  await admin.query(
    "UPDATE mailbox_oauth_grants SET retain_until=now()-interval '1 day' WHERE tenant_id=$1",
    [tenantId],
  );
  const tick = () =>
    admin.query(
      "UPDATE retention_policies SET next_sweep_at=next_sweep_at+interval '1 hour' WHERE tenant_id=$1",
      [tenantId],
    );
  const beforeSweep = await snapshot();
  await tick();
  assert.equal(await read(), undefined);
  const afterSweep = await snapshot();
  assert.notEqual(afterSweep.slotVersion, beforeSweep.slotVersion);
  assert.equal(afterSweep.replaces, null);
  await assert.rejects(store(owner, disconnected).saveGrant(scope, grant));

  // The same native mailbox has one authorization history across providers.
  const microsoft = {
    ...target,
    scope: {
      ...scope,
      provider: "microsoft_365",
      clientId: randomUUID(),
      directoryId: randomUUID(),
      accountId: randomUUID(),
    },
  };
  assert.deepEqual(await snapshot(microsoft), afterSweep);
  current = microsoft;
  const entra = store(owner, afterSweep, principal, microsoft);
  await entra.saveGrant(microsoft.scope, grant);
  const live = await snapshot(microsoft);
  assert.equal(await entra.disconnect(microsoft.scope, live.replaces), true);
  current = target;
  await assert.rejects(store(owner, afterSweep).saveGrant(scope, grant));
  current = microsoft;
  await assert.rejects(entra.saveGrant(microsoft.scope, grant));
  current = target;

  // A stale actor must fail even if the native projection is still ready at
  // the exact same revision and both role and identity match again.
  const oldActor = await snapshot();
  await admin.query(
    "UPDATE tenant_memberships SET version=version+1 WHERE tenant_id=$1 AND user_id=$2",
    [tenantId, ownerId],
  );
  const newActor = await snapshot();
  assert.deepEqual(newActor, {
    ...oldActor,
    membershipVersion: String(BigInt(oldActor.membershipVersion) + 1n),
  });
  await assert.rejects(store(owner, oldActor).saveGrant(scope, grant));
  await assert.rejects(
    store(owner, { ...newActor, membershipId: randomUUID() }).saveGrant(
      scope,
      grant,
    ),
  );
  assert.equal(await read(), undefined);

  await assert.rejects(
    store(owner, {
      ...newActor,
      retentionDays: newActor.retentionDays === 1 ? 2 : 1,
    }).saveGrant(scope, grant),
  );
  assert.deepEqual(await snapshot(), newActor);
  const other = await snapshot({
    ...target,
    scope: { ...scope, mailboxId: "24" },
  });
  assert.notEqual(other.slotVersion, newActor.slotVersion);
  await assert.rejects(store(owner, other).saveGrant(scope, grant));
  await admin.query(
    "UPDATE mailbox_oauth_slots SET retain_until=now()-interval '1 minute' WHERE tenant_id=$1 AND mailbox_id=$2",
    [tenantId, scope.mailboxId],
  );
  await assert.rejects(store(owner, newActor).saveGrant(scope, grant));
  await tick();
  assert.deepEqual(
    (await slots()).map((s) => s.mailbox_id),
    ["24"],
  );
  const recreated = await snapshot();
  assert.notEqual(recreated.slotVersion, newActor.slotVersion);
  await assert.rejects(store(owner, newActor).saveGrant(scope, grant));
  await store(owner, recreated).saveGrant(scope, grant);
  const beforeRemoval = await snapshot();
  await admin.query(
    `UPDATE native_membership_projections SET revision=revision+1,applied_revision=revision+1
    WHERE tenant_id=$1 AND user_id=$2`,
    [tenantId, ownerId],
  );
  assert.equal(await read(), undefined);
  assert.notEqual((await slots())[0].slot_version, beforeRemoval.slotVersion);
  await assert.rejects(store(owner, recreated).saveGrant(scope, grant));
  await assert.rejects(first.saveGrant(scope, grant));
}
