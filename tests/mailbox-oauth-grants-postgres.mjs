import {
  mailboxGrant,
  assertRedacted,
} from "./support/mailbox-grant.fixture.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mailboxOAuthGrants } from "../services/control-api/dist/mailbox-oauth-grants.js";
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
  const store = (client, replaces = null, actor = principal) =>
    mailboxOAuthGrants({
      target,
      retentionDays: 30,
      database: database(client),
      principal: actor,
      replaces,
      requestId: randomUUID(),
      secrets: { resolveHmac: async () => secret },
      resolveTarget: async () => current,
    });
  const asOwner = database(owner).withTenant;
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
  await first.saveGrant(scope, grant);
  const service = store(owner, null, null);
  const access = () =>
    service.resolveAccess(async () => ({ target, expiresAt: now() + 300000 }));
  assert.deepEqual(await access(), {
    status: "active",
    accessToken: grant.accessToken,
    expiresAt: grant.expiresAt,
  });
  const initial = await read();
  const v1 = { grantId: initial.grant_id, generation: 1 };
  assert.equal(initial.generation, 1);
  assert.equal(initial.expires_at.getTime(), grant.expiresAt);
  assert.equal(initial.binding_digest.length, 32);
  assert.ok(initial.sealed_grant);
  assert.equal(await read(foreign.tenantId), undefined);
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
  await assert.rejects(store(owner, v1).saveGrant(scope, grant));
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
  // The operator shortens retention after the claim, during the provider exchange.
  const previous = await admin.query(
    "SELECT connection_operation_days FROM retention_policies WHERE tenant_id=$1",
    [tenantId],
  );
  const setDays = (days) =>
    admin.query(
      `UPDATE retention_policies SET connection_operation_days=$2 WHERE tenant_id=$1
     RETURNING (clock_timestamp()+interval '1 day')::timestamptz(3) AS deadline`,
      [tenantId, days],
    );
  const before = await setDays(1);
  assert.equal(await winner.commitRefresh(scope, v1, rotated), true);
  const after = await setDays(previous.rows[0].connection_operation_days);
  const { retain_until } = await read();
  assert.ok(retain_until >= before.rows[0].deadline);
  assert.ok(retain_until <= after.rows[0].deadline);
  assert.equal(await winner.commitRefresh(scope, v1, rotated), false);
  assert.equal(await first.disconnect(scope, v1), false);
  await assert.rejects(store(owner, v1).saveGrant(scope, grant));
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
  await store(owner, v3).saveGrant(scope, grant);
  const replacement = { grantId: (await read()).grant_id, generation: 1 };
  assert.notEqual(replacement.grantId, v1.grantId);
  assert.equal(await second.loadGrant(scope, v1), null);
  await first.loadGrant(scope, replacement);
  assert.equal(await second.disconnect(scope, replacement), true);
  assert.equal(await first.commitRefresh(scope, replacement, rotated), false);
  assert.equal(await read(), undefined);

  await first.saveGrant(scope, grant);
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
  const records = [initial, refreshed, audit];
  assertRedacted(records, secret, scope, grant, rotated.grant);
  await admin.query(
    "UPDATE mailbox_oauth_grants SET retain_until=now()-interval '1 day' WHERE tenant_id=$1",
    [tenantId],
  );
  await admin.query(
    "UPDATE retention_policies SET next_sweep_at=next_sweep_at+interval '1 hour' WHERE tenant_id=$1",
    [tenantId],
  );
  assert.equal(await read(), undefined);
  await first.saveGrant(scope, grant);
  await admin.query(
    `UPDATE native_membership_projections SET revision=revision+1,applied_revision=revision+1
    WHERE tenant_id=$1 AND user_id=$2`,
    [tenantId, ownerId],
  );
  assert.equal(await read(), undefined);
  await assert.rejects(first.saveGrant(scope, grant));
}
