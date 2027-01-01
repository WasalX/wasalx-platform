import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  beginMailboxOAuth,
  completeMailboxOAuth,
} from "../services/control-api/dist/mailbox-oauth.js";
import { mailboxOAuthAttempts } from "../services/control-api/dist/mailbox-oauth-attempts.js";

// Reuse the isolated native membership scenario's owner, projection and two independent app transactions.
export async function verifyMailboxOAuthAttempts({
  admin,
  owner,
  racer,
  begin,
  f,
  foreign,
  instanceId,
}) {
  const { tenantId, ownerId } = f;
  const { revision, issued } = (
    await admin.query(
      `UPDATE native_membership_projections
    SET zammad_instance_id=$3,native_user_id='501',sync_state='READY',applied_revision=revision
    WHERE tenant_id=$1 AND user_id=$2
    RETURNING revision::int,floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS issued`,
      [tenantId, ownerId, instanceId],
    )
  ).rows[0];
  const now = () => Number(issued);
  const principal = {
    tenantId,
    userId: ownerId,
    role: "tenant_owner",
    subject: `subject-${ownerId}`,
    email: `${ownerId}@example.invalid`,
    authenticatedAt: Math.floor(now() / 1000),
    authenticationMethods: ["mfa"],
  };
  const scope = {
    tenantId,
    actorId: ownerId,
    mailboxId: "23",
    provider: "google_workspace",
    mailboxAddress: "office@example.test",
    accountId: "123459876",
    directoryId: "example.test",
    clientId: "test.apps.googleusercontent.com",
    redirectUri: "https://portal.example.test/oauth/google",
  };
  const target = {
    scope,
    instanceId,
    teamId: "87",
    configurationRevision: "version-1",
    membershipRevision: revision,
  };
  const key = randomBytes(32).toString("base64url");
  const database = (client) => ({
    withTenant: async (id, work) => {
      await begin(client, id, true);
      try {
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
  });
  const store = (client, options = {}) =>
    mailboxOAuthAttempts({
      principal,
      requestId: randomUUID(),
      database: database(client),
      secrets: { resolveHmac: async () => key },
      resolveTarget: async () => target,
      ...options,
    });
  const first = store(owner),
    second = store(racer);
  const asOwner = database(owner).withTenant;
  const start = async () => {
    let record;
    const result = await beginMailboxOAuth(scope, {
      now,
      issue: async (value) => {
        record = value;
        await first.issue(value);
      },
    });
    assert.equal(result.status, "redirect");
    return { record, raw: new URL(result.url).searchParams.get("state") };
  };
  const { record, raw } = await start();
  const { stateDigest } = record;
  const read = () =>
    asOwner(
      tenantId,
      async (client) =>
        (
          await client.query(
            "SELECT * FROM mailbox_oauth_attempts WHERE state_digest=$1",
            [stateDigest],
          )
        ).rows[0],
    );
  const row = await read();
  assert.equal(row.state_digest, stateDigest);
  assert.equal(row.binding_digest.length, 32);
  assert.ok(row.sealed_state);
  for (const sensitive of [
    scope.mailboxAddress,
    scope.accountId,
    scope.directoryId,
    scope.redirectUri,
    raw,
    key,
    record.verifier,
    record.nonce,
  ])
    assert.equal(JSON.stringify(row).includes(sensitive), false);

  assert.equal(
    (
      await asOwner(foreign.tenantId, (c) =>
        c.query("SELECT * FROM mailbox_oauth_attempts"),
      )
    ).rowCount,
    0,
  );
  const copy = (id, actor, instance) =>
    asOwner(id, (c) =>
      c.query(
        `INSERT INTO mailbox_oauth_attempts
    (tenant_id,actor_id,instance_id,state_digest,binding_digest,issued_at,expires_at,sealed_state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          tenantId,
          actor,
          instance,
          randomBytes(32).toString("base64url"),
          row.binding_digest,
          row.issued_at,
          row.expires_at,
          row.sealed_state,
        ],
      ),
    );
  // The owner is active, the other local member suspended, and the foreign owner absent.
  for (const actor of [ownerId, f.memberId, foreign.ownerId]) {
    await assert.rejects(copy(foreign.tenantId, actor, instanceId), {
      code: "42501",
      message:
        'new row violates row-level security policy for table "mailbox_oauth_attempts"',
    });
    if (actor !== ownerId)
      await assert.rejects(copy(tenantId, actor, instanceId), {
        code: "23503",
      });
  }
  await assert.rejects(copy(tenantId, ownerId, randomUUID()), {
    code: "23503",
  });
  await assert.rejects(first.issue(record));
  await assert.rejects(
    first.issue({
      ...record,
      stateDigest: randomBytes(32).toString("base64url"),
      issuedAt: now() - 600_000,
      expiresAt: now() - 300_000,
    }),
  );
  for (const change of [
    { teamId: "88" },
    { configurationRevision: "version-2" },
    { membershipRevision: revision + 1 },
    { instanceId: randomUUID() },
    { scope: { ...scope, redirectUri: "https://portal.example.test/other" } },
    { scope: { ...scope, mailboxId: "24" } },
  ]) {
    const altered = { ...target, ...change };
    const mismatch = store(owner, { resolveTarget: async () => altered });
    assert.equal(await mismatch.consume(altered.scope, stateDigest), null);
  }
  assert.equal((await read()).sealed_state, row.sealed_state);
  const pauseDuringRead = store(owner, {
    resolveTarget: async () => {
      await admin.query(
        "UPDATE zammad_instances SET state='PAUSED' WHERE id=$1",
        [instanceId],
      );
      return target;
    },
  });
  assert.equal(await pauseDuringRead.consume(scope, stateDigest), null);
  await assert.rejects(
    first.issue({
      ...record,
      stateDigest: randomBytes(32).toString("base64url"),
    }),
  );
  await admin.query("UPDATE zammad_instances SET state='WORKING' WHERE id=$1", [
    instanceId,
  ]);
  const results = await Promise.all([
    first.consume(scope, stateDigest),
    second.consume(scope, stateDigest),
  ]);
  assert.deepEqual(results.filter(Boolean), [record]);
  assert.equal((await read()).sealed_state, null);
  assert.equal(await second.consume(scope, stateDigest), null);
  await assert.rejects(second.issue(record));
  await assert.rejects(
    asOwner(tenantId, (c) =>
      c.query(
        "UPDATE mailbox_oauth_attempts SET sealed_state=$1 WHERE state_digest=$2",
        [row.sealed_state, stateDigest],
      ),
    ),
    { code: "55000" },
  );
  const audit = (
    await admin.query(
      `SELECT actor_id,action,target_id,new_value FROM audit_events
    WHERE tenant_id=$1 AND action LIKE 'workspace_email.oauth_%' ORDER BY action`,
      [tenantId],
    )
  ).rows;
  assert.deepEqual(
    audit,
    ["consumed", "issued"].map((event) => ({
      actor_id: ownerId,
      action: `workspace_email.oauth_${event}`,
      target_id: instanceId,
      new_value: { provider: scope.provider },
    })),
  );

  const denied = await start();
  const callback = new URLSearchParams({
    state: denied.raw,
    error: "access_denied",
  });
  assert.equal(
    await completeMailboxOAuth(scope, callback, { now, ...second }),
    "denied",
  );
  assert.equal(
    await completeMailboxOAuth(scope, callback, { now, ...first }),
    "invalid_state",
  );

  const stale = await start();
  await admin.query(
    `UPDATE native_membership_projections SET revision=revision+1,applied_revision=revision+1
    WHERE tenant_id=$1 AND user_id=$2`,
    [tenantId, ownerId],
  );
  assert.equal(await first.consume(scope, stale.record.stateDigest), null);
  await assert.rejects(
    first.issue({
      ...record,
      stateDigest: randomBytes(32).toString("base64url"),
    }),
  );
  target.membershipRevision++;
  assert.equal(await first.consume(scope, stale.record.stateDigest), null);
  const expiring = await start();
  const digest = expiring.record.stateDigest;
  // Advance only the SQL clock to the exact deadline, first at lookup and
  // then between lookup and consumption. Observe both real statement results.
  for (const [phase, expected] of [
    ["SELECT", [0]],
    ["UPDATE", [1, 0]],
  ]) {
    const counts = [];
    const atDeadline = store({
      async query(sql, values) {
        if (!sql.includes("mailbox_oauth_attempts"))
          return owner.query(sql, values);
        if (sql.trimStart().startsWith(phase))
          sql = sql.replaceAll("clock_timestamp()", "expires_at");
        const result = await owner.query(sql, values);
        counts.push(result.rowCount);
        return result;
      },
    });
    assert.equal(await atDeadline.consume(scope, digest), null);
    assert.deepEqual(counts, expected);
  }
  assert.deepEqual(await first.consume(scope, digest), expiring.record);
  // Age the spent row only for cleanup. The application cannot edit either timestamp.
  await assert.rejects(
    asOwner(tenantId, (c) =>
      c.query("UPDATE mailbox_oauth_attempts SET issued_at=issued_at"),
    ),
    { code: "42501" },
  );
  await admin.query(
    `UPDATE mailbox_oauth_attempts SET issued_at=issued_at-interval '1 hour',
    expires_at=expires_at-interval '1 hour' WHERE tenant_id=$1 AND state_digest=$2`,
    [tenantId, digest],
  );
  const tick = () =>
    admin.query(
      "UPDATE retention_policies SET next_sweep_at=next_sweep_at+interval '1 hour' WHERE tenant_id=$1",
      [tenantId],
    );
  await tick();
  assert.equal(
    (
      await admin.query(
        "SELECT 1 FROM mailbox_oauth_attempts WHERE tenant_id=$1 AND state_digest=$2",
        [tenantId, digest],
      )
    ).rowCount,
    0,
  );
  // One maintenance tick has a ceiling, even with a backlog of unused attempts.
  await admin.query(
    `INSERT INTO mailbox_oauth_attempts
    SELECT tenant_id,actor_id,instance_id,lpad(i::text,43,'0'),binding_digest,issued_at,expires_at,sealed_state
    FROM mailbox_oauth_attempts CROSS JOIN generate_series(1,101) i
    WHERE tenant_id=$1 AND state_digest=$2`,
    [tenantId, stale.record.stateDigest],
  );
  await admin.query(
    `UPDATE mailbox_oauth_attempts SET issued_at=issued_at-interval '1 hour',
    expires_at=expires_at-interval '1 hour' WHERE tenant_id=$1 AND state_digest LIKE repeat('0',40)||'%'`,
    [tenantId],
  );
  await tick();
  const backlog = async () =>
    (
      await admin.query(
        "SELECT 1 FROM mailbox_oauth_attempts WHERE tenant_id=$1 AND expires_at<=clock_timestamp()",
        [tenantId],
      )
    ).rowCount;
  assert.equal(await backlog(), 1);
  await start();
  assert.equal(await backlog(), 0);
  return { database, target, principal, now };
}
