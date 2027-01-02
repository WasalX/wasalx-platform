import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import {
  recordSmsOptOut,
  smsSendingAllowed,
} from "../services/connector-worker/dist/services/connector-worker/src/sms-suppression.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { pollFor } from "./support/poll-for.mjs";

const recipient = "+12025550124";
const another = "+12025550125";
const observedAt = new Date("2026-02-01T12:00:00Z");

async function seedGateways(admin, tenantId, channel = "SMS") {
  const channelId = randomUUID();
  const ids = [randomUUID(), randomUUID()];
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
       VALUES ($1,$2,$3,'Synthetic channel')`,
      [channelId, tenantId, channel],
    );
    for (const connectionId of ids) {
      const adapterId = randomUUID();
      await admin.query(
        `INSERT INTO messaging_provider_adapters
          (id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
         VALUES ($1,$2,$3,$4,'Synthetic gateway','{}')`,
        [adapterId, tenantId, channelId, `gateway-${adapterId}`],
      );
      await admin.query(
        `INSERT INTO messaging_connections
          (id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
         VALUES ($1,$2,$3,$4,'Synthetic gateway','secret://synthetic/sms')`,
        [connectionId, tenantId, channelId, adapterId],
      );
    }
  });
  return ids;
}

// Exercise the foundation's leased deletion boundary even before a worker
// discovers neutral messaging conversations during retention.
async function expireConversation(admin, tenantId, connectionId) {
  const conversationId = randomUUID();
  const jobId = randomUUID();
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `INSERT INTO messaging_conversations
         (id,tenant_id,connection_id,channel_type_id,external_conversation_id,retention_expires_at)
       SELECT $1,tenant_id,id,channel_type_id,'expired-sms', $4
         FROM messaging_connections WHERE tenant_id=$2 AND id=$3`,
      [conversationId, tenantId, connectionId, observedAt],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses
         (tenant_id,conversation_id,address_type,address_value,address_sha256)
       VALUES ($1,$2,'PHONE',$3,encode(digest($3::text,'sha256'),'hex'))`,
      [tenantId, conversationId, recipient],
    );
    await admin.query(
      `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,
         idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token,
         unmatched_diagnostic_hours_snapshot)
       VALUES ($1::uuid,$2::uuid,'RETENTION_SWEEP','TENANT',$2::text,'RETENTION_DELETE',
         $1::text,'RUNNING','DISCOVER',1,$3,clock_timestamp()+interval '10 minutes',1,24)`,
      [jobId, tenantId, randomUUID()],
    );
    await admin.query(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
       VALUES ($1,$2,'MESSAGING_CONVERSATION',$3,encode(digest($3::text,'sha256'),'hex'))`,
      [tenantId, jobId, conversationId],
    );
    await admin.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
      jobId,
    ]);
    const address = await admin.query(
      "DELETE FROM messaging_participant_addresses WHERE conversation_id=$1",
      [conversationId],
    );
    assert.equal(address.rowCount, 1);
    const conversation = await admin.query(
      "DELETE FROM messaging_conversations WHERE id=$1 AND retention_expires_at<=$2",
      [conversationId, observedAt],
    );
    assert.equal(conversation.rowCount, 1);
    await admin.query(
      "UPDATE privacy_job_targets SET state='COMPLETE',completed_at=now() WHERE job_id=$1",
      [jobId],
    );
    await finishJob(admin, jobId);
  });
}

function finishJob(admin, id) {
  return admin.query(
    `UPDATE privacy_jobs SET state='SUCCEEDED',stage='DONE',completed_at=clock_timestamp(),
       lease_id=NULL,lease_expires_at=NULL WHERE id=$1`,
    [id],
  );
}

export async function privacyOperation(
  admin,
  privacy,
  tenantId,
  jobType,
  participant,
  list = "smsSuppressions",
  { createdAt, beforeDiscover, external } = {},
) {
  const id = randomUUID();
  const leaseId = randomUUID();
  const scopeValue = participant ?? tenantId;
  const scopeType = participant ? "PARTICIPANT" : "TENANT";
  const disposition = {
    EXPORT: "EXPORT_ONLY",
    DELETE: "DELETE_TICKETS",
    RETENTION_SWEEP: "RETENTION_DELETE",
  }[jobType];
  const result = await withFixtureTenant(admin, tenantId, () =>
    admin.query(
      `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,
         idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token,
         unmatched_diagnostic_hours_snapshot,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'RUNNING','DISCOVER',1,$8,clock_timestamp()+interval '10 minutes',1,$9,COALESCE($10,now()))
       RETURNING created_at`,
      [
        id,
        tenantId,
        jobType,
        scopeType,
        scopeValue,
        disposition,
        `sms-${id}`,
        leaseId,
        jobType === "RETENTION_SWEEP" ? 24 : null,
        createdAt,
      ],
    ),
  );
  const job = {
    id,
    tenantId,
    jobType,
    scopeType,
    scopeValue,
    disposition,
    stage: "DISCOVER",
    state: "RUNNING",
    fencingToken: 1,
    createdAt: result.rows[0].created_at.toISOString(),
    unmatchedDiagnosticHours: 24,
    exportTtlHours: 24,
  };
  await beforeDiscover?.(job, leaseId);
  await privacy.discover(job, leaseId);
  if (external) await external(job, leaseId);
  if (jobType !== "EXPORT")
    return privacy.finalize({ ...job, stage: "EXTERNAL" }, leaseId);

  const data = await privacy.exportData({ ...job, stage: "EXPORT" }, leaseId);
  await withFixtureTenant(admin, tenantId, () => finishJob(admin, id));
  return data[list];
}

/** Uses the migration gate's tenant isolation fixtures and real service roles. */
export async function verifySmsSuppression({
  admin,
  app,
  worker,
  workerConfig,
  tenantId,
  otherTenantId,
}) {
  const [connectionId, fallback] = await seedGateways(admin, tenantId);
  const [otherConnection] = await seedGateways(admin, otherTenantId);
  const [nonSmsConnection] = await seedGateways(admin, tenantId, "CHAT");
  const input = {
    tenantId,
    connectionId,
    recipient,
    verifiedOptOut: true,
    observedAt,
    requestId: randomUUID(),
  };
  const record = (patch = {}) =>
    withFixtureTenant(worker, tenantId, () =>
      recordSmsOptOut(worker, { ...input, ...patch }),
    );
  const allowed = (phone = recipient, scope = tenantId) =>
    withFixtureTenant(worker, scope, () =>
      smsSendingAllowed(worker, scope, phone),
    );

  assert.equal(
    await smsSendingAllowed(worker, tenantId, recipient),
    false,
    "no transaction",
  );
  assert.equal(await allowed(), true);
  assert.equal(
    await allowed(recipient, randomUUID()),
    false,
    "unknown workspace",
  );
  for (const invalid of [
    "",
    "12025550124",
    "+0123456",
    "+1 2025550124",
    "+12345",
    "+1234567890123456",
  ]) {
    assert.equal(await allowed(invalid), false);
    await assert.rejects(record({ recipient: invalid }), { code: "23514" });
  }
  await assert.rejects(
    record({ verifiedOptOut: false }),
    /Invalid SMS opt-out context/u,
  );
  await assert.rejects(
    record({ observedAt: new Date(NaN) }),
    /Invalid SMS opt-out context/u,
  );
  for (const patch of [
    { tenantId: otherTenantId },
    { connectionId: otherConnection },
    { connectionId: nonSmsConnection },
  ])
    await assert.rejects(record(patch), { code: "23514" });
  await assert.rejects(
    withFixtureTenant(worker, tenantId, () =>
      worker.query("SELECT app.record_sms_opt_out($1,$2,$3,NULL,$4,$5)", [
        tenantId,
        connectionId,
        recipient,
        observedAt,
        input.requestId,
      ]),
    ),
    { code: "23514" },
  );
  await withFixtureTenant(worker, tenantId, async () => {
    assert.equal(
      await smsSendingAllowed(worker, otherTenantId, recipient),
      false,
    );
    assert.equal(await smsSendingAllowed(worker, tenantId, recipient), true);
  });
  await worker.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    await worker.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    assert.equal(await smsSendingAllowed(worker, tenantId, recipient), false);
  } finally {
    await worker.query("ROLLBACK");
  }

  // Verify both sides hold their dispatch fence until transaction completion.
  const expectBlocked = async (fn) => {
    await assert.rejects(
      withFixtureTenant(app, tenantId, async () => {
        await app.query("SET LOCAL lock_timeout='100ms'");
        await fn();
      }),
      { code: "55P03" },
    );
  };
  await withFixtureTenant(worker, tenantId, async () => {
    assert.equal(await smsSendingAllowed(worker, tenantId, recipient), true);
    await expectBlocked(() => recordSmsOptOut(app, input));
  });
  await withFixtureTenant(worker, tenantId, async () => {
    await recordSmsOptOut(worker, input);
    await expectBlocked(() => smsSendingAllowed(app, tenantId, recipient));
    await withFixtureTenant(app, tenantId, async () => {
      assert.equal(await smsSendingAllowed(app, tenantId, another), true);
    });
  });
  assert.equal(await allowed(), false);
  assert.equal(await allowed(recipient, otherTenantId), true);
  await withFixtureTenant(worker, otherTenantId, async () => {
    assert.deepEqual(
      (await worker.query("SELECT id FROM sms_suppressions")).rows,
      [],
    );
  });
  // Hold the first key until an unrelated recipient's digest lookup has
  // acquired its snapshot. A second snapshot would see the new suppression
  // and incorrectly deny the unrelated recipient with its earlier NULL digest.
  const readerPid = (await worker.query("SELECT pg_backend_pid() AS pid"))
    .rows[0].pid;
  let unrelatedDecision;
  try {
    await withFixtureTenant(admin, otherTenantId, async () => {
      await admin.query(
        "LOCK TABLE sms_suppression_keys IN ACCESS EXCLUSIVE MODE",
      );
      await admin.query("SET LOCAL ROLE wasalx_connector_worker");
      await recordSmsOptOut(admin, {
        ...input,
        tenantId: otherTenantId,
        connectionId: otherConnection,
      });
      await admin.query("RESET ROLE");
      unrelatedDecision = allowed(another, otherTenantId);
      await pollFor(
        async () =>
          (
            await admin.query(
              "SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting",
              [readerPid],
            )
          ).rows[0].waiting,
        "The unrelated SMS lookup must overlap first-key creation",
        3000,
        10,
      );
    });
  } finally {
    if (unrelatedDecision) assert.equal(await unrelatedDecision, true);
  }
  assert.equal(await allowed(recipient, otherTenantId), false);
  assert.equal(await allowed(another, otherTenantId), true);

  // The closure worker must acquire this same tenant row FOR UPDATE before
  // advancing a workspace from grace to deletion.
  await withFixtureTenant(worker, otherTenantId, async () => {
    assert.equal(await smsSendingAllowed(worker, otherTenantId, another), true);
    await assert.rejects(
      withFixtureTenant(admin, otherTenantId, () =>
        admin.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE NOWAIT", [
          otherTenantId,
        ]),
      ),
      { code: "55P03" },
    );
  });
  await withFixtureTenant(admin, otherTenantId, async () => {
    const closure = await admin.query(
      `INSERT INTO workspace_closures
         (tenant_id,state,grace_days,reason,idempotency_key,requested_by,delete_after,delete_request_id)
       SELECT id,'DELETING',7,'Synthetic closure',$2,'synthetic-operator',now(),$3
       FROM tenants WHERE id=$1 AND state='ACTIVE'`,
      [otherTenantId, randomUUID(), randomUUID()],
    );
    assert.equal(closure.rowCount, 1);
  });
  assert.equal(
    await allowed(another, otherTenantId),
    false,
    "workspace erasure has started",
  );
  const digests = (
    await admin.query(
      "SELECT recipient_digest FROM sms_suppressions WHERE tenant_id=ANY($1::uuid[])",
      [[tenantId, otherTenantId]],
    )
  ).rows;
  assert.equal(digests.length, 2);
  assert.notDeepEqual(digests[0].recipient_digest, digests[1].recipient_digest);
  for (const client of [app, worker]) {
    for (const sql of [
      "SELECT key_bytes FROM sms_suppression_keys",
      "SELECT recipient_digest FROM sms_suppressions",
      "DELETE FROM sms_suppressions",
      "UPDATE sms_suppressions SET observed_at=NULL",
      "INSERT INTO sms_suppressions DEFAULT VALUES",
      "SELECT app.sms_recipient_digest('test')",
    ])
      await assert.rejects(
        withFixtureTenant(client, tenantId, () => client.query(sql)),
        { code: "42501" },
      );
  }
  await assert.rejects(
    withFixtureTenant(worker, tenantId, () =>
      worker.query("SELECT app.minimize_sms_suppressions($1,$2,1)", [
        randomUUID(),
        randomUUID(),
      ]),
    ),
    { code: "42501" },
  );

  await record();
  const latest = new Date("2026-02-02T12:00:00Z");
  await record({
    connectionId: fallback,
    observedAt: latest,
    requestId: randomUUID(),
  });
  await record({ observedAt: new Date("2025-01-01T12:00:00Z") });
  await record({ connectionId: fallback, observedAt: latest });
  assert.equal(await allowed(), false);
  const audit = (
    await admin.query(
      `SELECT actor_id,target_id,new_value,request_id FROM audit_events
     WHERE tenant_id=$1 AND action='sms.opted_out'`,
      [tenantId],
    )
  ).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual(audit[0], {
    actor_id: connectionId,
    target_id: audit[0].target_id,
    new_value: { opted_out: true },
    request_id: input.requestId,
  });
  const stored = {
    id: audit[0].target_id,
    opted_out: true,
    observed_at: latest,
  };
  const privacy = new PrivacyRepository(new Pool(workerConfig));
  const run = (type, phone) =>
    privacyOperation(admin, privacy, tenantId, type, phone);
  try {
    await record({ recipient: another, requestId: randomUUID() });
    assert.deepEqual(await run("EXPORT", recipient), [stored]);
    assert.equal(await run("EXPORT", "+12025550126"), undefined);
    const all = await run("EXPORT");
    assert.equal(all.length, 2);
    const unrelated = all.find((item) => item.id !== stored.id);
    assert.deepEqual(unrelated, {
      id: unrelated.id,
      opted_out: true,
      observed_at: observedAt,
    });
    await expireConversation(admin, tenantId, connectionId);
    await run("RETENTION_SWEEP");
    assert.deepEqual(await run("EXPORT"), all);
    assert.equal(await allowed(), false);
    // The timestamp has passed but the maintenance worker has not yet
    // transitioned this hold's state from ACTIVE to EXPIRED.
    await withFixtureTenant(admin, tenantId, async () => {
      const hold = await admin.query(
        `INSERT INTO privacy_legal_holds
           (tenant_id,scope_type,scope_value,scope_sha256,reason,created_by,expires_at)
         SELECT tenant_id,'PARTICIPANT',$2,$3,'Synthetic expired hold',user_id,now()
           FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner' LIMIT 1`,
        [
          tenantId,
          recipient,
          createHash("sha256")
            .update("PARTICIPANT\0" + recipient)
            .digest("hex"),
        ],
      );
      assert.equal(hold.rowCount, 1);
    });
    assert.equal((await run("DELETE", recipient)).smsSuppressionsMinimized, 1);
    assert.equal(await privacy.expireHolds(tenantId), 1);
    const [erased] = await run("EXPORT", recipient);
    assert.notEqual(erased.id, stored.id);
    assert.deepEqual(erased, {
      id: erased.id,
      opted_out: true,
      observed_at: null,
    });
    assert.deepEqual(await run("EXPORT", another), [unrelated]);
    await record({ observedAt: new Date("2026-03-01T12:00:00Z") });
    assert.deepEqual(await run("EXPORT", recipient), [erased]);
    assert.equal(await allowed(), false);
    assert.equal((await run("DELETE")).smsSuppressionsMinimized, 1);
    assert.equal(await allowed(another), false);
    assert.equal(await allowed(), false);
    assert.equal((await run("EXPORT", another))[0].observed_at, null);
  } finally {
    await privacy.close();
  }
}
