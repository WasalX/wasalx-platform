import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { DEFAULT_MAX_ATTEMPTS } from "../services/connector-worker/dist/packages/core/src/delivery.js";
import {
  createCanonicalAutomationEnqueuer,
  processNextCanonicalAutomation,
} from "../services/connector-worker/dist/services/connector-worker/src/canonical-automation.js";
import { recordSmsOptOut } from "../services/connector-worker/dist/services/connector-worker/src/sms-suppression.js";
import { issueMessagingWebhookRoute as issue } from "../services/control-api/dist/messaging-webhook-routes.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const sender = "+12025550118";

async function seed(admin, tenantId, channelType) {
  const routeId = randomUUID();
  const channel = randomUUID();
  const adapter = randomUUID();
  const connectionId = randomUUID();
  const revisionId = randomUUID();
  const conversationId = randomUUID();
  const addressId = randomUUID();
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
       VALUES ($1,$2,$3,'Synthetic channel')`,
      [channel, tenantId, channelType],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters
         (id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,$3,'synthetic','Synthetic gateway','{}')`,
      [adapter, tenantId, channel],
    );
    await admin.query(
      `INSERT INTO messaging_connections
         (id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
       VALUES ($1,$2,$3,$4,'Synthetic gateway','secret://synthetic/sms','WORKING')`,
      [connectionId, tenantId, channel, adapter],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions
         (id,tenant_id,connection_id,revision_no,state,capability_snapshot,activated_at)
       VALUES ($1,$2,$3,1,'ACTIVE','{}',now())`,
      [revisionId, tenantId, connectionId],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE tenant_id=$2 AND id=$3",
      [revisionId, tenantId, connectionId],
    );
    await admin.query(
      `INSERT INTO messaging_webhook_routes(id,tenant_id,connection_id,route_token_hash,provider_path,
          provider_key,revision_id,connection_version,channel_key)
       VALUES ($1::uuid,$2,$3,encode(digest($1::text,'sha256'),'hex'),'synthetic','synthetic',$4,2,$5)`,
      [routeId, tenantId, connectionId, revisionId, channelType],
    );
    await admin.query(
      `INSERT INTO messaging_conversations
         (id,tenant_id,connection_id,channel_type_id,external_conversation_id)
       VALUES ($1,$2,$3,$4,'synthetic')`,
      [conversationId, tenantId, connectionId, channel],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses
         (id,tenant_id,conversation_id,address_type,address_value,address_sha256)
       VALUES ($1,$2,$3,'PHONE',$4,encode(sha256(convert_to($4::text,'UTF8')),'hex'))`,
      [addressId, tenantId, conversationId, sender],
    );
  });
  return {
    verified: {
      tenantId,
      connectionId,
      revisionId,
      routeId,
      routeVersion: "1",
      connectionVersion: "2",
      channelType,
      provider: "synthetic",
    },
    conversationId,
    addressId,
    adapter,
    channel,
  };
}

export async function verifyCanonicalAutomation({
  admin,
  worker,
  workerConfig,
  otherTenantId,
}) {
  const tenantId = randomUUID();
  await withFixtureTenant(admin, tenantId, () =>
    admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic automation',$2,'ACTIVE')",
      [tenantId, `automation-${tenantId}`],
    ),
  );
  const sms = await seed(admin, tenantId, "SMS");
  const { verified, conversationId, addressId, adapter, channel } = sms;
  const { connectionId, revisionId, routeId } = verified;
  const binding = { tenantId, connectionId, revisionId };
  const enqueue = (client, ids) =>
    createCanonicalAutomationEnqueuer(verified)(client, ids);
  const run = (action) => withFixtureTenant(worker, tenantId, action);
  const update = (sql, args = []) =>
    withFixtureTenant(admin, tenantId, () =>
      admin.query(sql, [tenantId, ...args]),
    );
  const message = async (messageId, direction = "INBOUND", source = sms) => {
    await worker.query(
      `INSERT INTO messaging_messages
         (tenant_id,id,conversation_id,sender_address_id,external_message_id,
          direction,recipient_addresses,message_type,text_content,sent_at)
       VALUES ($1,$2::uuid,$3,$4,$2::text,$5,'[{"type":"PHONE","value":"+12025550119"}]',
         'TEXT','Synthetic content',now())`,
      [tenantId, messageId, source.conversationId, source.addressId, direction],
    );
  };
  const add = async (messageId = randomUUID()) => {
    await run(async () => {
      await message(messageId);
      await enqueue(worker, { messageId, conversationId });
    });
    return messageId;
  };
  const receipt = async (id) =>
    (
      await update(
        "SELECT state,attempts,due_at IS NULL AS terminal FROM messaging_automation_work WHERE tenant_id=$1 AND id=$2",
        [id],
      )
    ).rows[0];
  const never = () => assert.fail("Ineligible message reached automation");
  const processOne = (handle = never) =>
    run(() => processNextCanonicalAutomation(worker, tenantId, handle));
  const first = randomUUID();
  const ids = { conversationId, messageId: first };
  await assert.rejects(enqueue(worker, ids), /tenant transaction/u);
  await assert.rejects(
    processNextCanonicalAutomation(worker, tenantId, never),
    /tenant transaction/u,
  );
  await assert.rejects(
    run(async () => {
      await message(first);
      await enqueue(worker, ids);
      throw new Error("abort admission");
    }),
    /abort admission/u,
  );
  assert.equal(await receipt(first), undefined);
  await add(first); // same primary and external IDs prove the message rolled back too
  await run(() => enqueue(worker, ids));
  for (const patch of [
    { connectionId: randomUUID() },
    { connectionVersion: "1" },
    { routeId: randomUUID() },
    { routeVersion: "2" },
    { routeId: undefined, routeVersion: undefined },
    { channelType: "SYNTHETIC" },
    { provider: "another" },
    { revisionId: randomUUID() },
    { tenantId: otherTenantId },
  ])
    await assert.rejects(
      run(() =>
        createCanonicalAutomationEnqueuer({ ...verified, ...patch })(
          worker,
          ids,
        ),
      ),
      /unavailable/u,
    );
  await assert.rejects(
    run(() => enqueue(worker, { ...ids, conversationId: randomUUID() })),
    /unavailable/u,
  );
  await assert.rejects(
    run(async () => {
      const id = randomUUID();
      await message(id, "OUTBOUND");
      await enqueue(worker, { conversationId, messageId: id });
    }),
    /unavailable/u,
  );
  await withFixtureTenant(worker, otherTenantId, async () => {
    assert.deepEqual(
      (
        await worker.query("SELECT * FROM app.lock_automation_channel($1,$2)", [
          channel,
          adapter,
        ])
      ).rows,
      [],
    );
    assert.equal(
      (
        await worker.query(
          "SELECT id FROM messaging_automation_work WHERE id=$1",
          [first],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      await processNextCanonicalAutomation(worker, otherTenantId, never),
      "idle",
    );
    assert.equal(
      await processNextCanonicalAutomation(worker, tenantId, never),
      "idle",
    );
  });
  await assert.rejects(
    withFixtureTenant(worker, otherTenantId, () =>
      worker.query(
        `INSERT INTO messaging_automation_work(tenant_id,id,revision_id,connection_version,route_id,route_version,identity_digest)
         VALUES ($1,$2,$3,1,$4,1,sha256('synthetic'))`,
        [otherTenantId, first, revisionId, routeId],
      ),
    ),
    { code: "23503" },
  );
  await assert.rejects(
    withFixtureTenant(worker, otherTenantId, () =>
      worker.query(
        `INSERT INTO messaging_automation_work(tenant_id,id,revision_id,connection_version,route_id,route_version,identity_digest)
         VALUES ($1,$2,$3,1,$4,1,sha256('synthetic'))`,
        [tenantId, first, revisionId, routeId],
      ),
    ),
    { code: "42501" },
  );

  await assert.rejects(
    run(() =>
      worker.query(
        "UPDATE messaging_automation_work SET route_version=2,identity_digest=sha256('changed') WHERE tenant_id=$1 AND id=$2",
        [tenantId, first],
      ),
    ),
    { code: "42501" },
  );

  // A second worker skips the locked item. An outer rollback must undo both
  // the first worker's completion and its transactional delivery intent.
  const sibling = new Client(workerConfig);
  await sibling.connect();
  const write = async (client, work) => {
    assert.deepEqual(work, { ...binding, ...ids });
    await client.query(
      `INSERT INTO messaging_receipts(tenant_id,message_id,external_message_id,status,received_at)
       VALUES ($1,$2,'synthetic','READ',now())`,
      [tenantId, first],
    );
  };
  try {
    await assert.rejects(
      run(async () => {
        const result = await processNextCanonicalAutomation(
          worker,
          tenantId,
          async (client, work) => {
            const concurrent = await withFixtureTenant(sibling, tenantId, () =>
              processNextCanonicalAutomation(sibling, tenantId, never),
            );
            assert.equal(concurrent, "idle");
            await assert.rejects(
              withFixtureTenant(sibling, tenantId, () =>
                sibling.query(
                  "SELECT id FROM messaging_webhook_routes WHERE tenant_id=$1 AND id=$2 FOR UPDATE NOWAIT",
                  [tenantId, routeId],
                ),
              ),
              { code: "55P03" },
            );
            await write(client, work);
          },
        );
        assert.equal(result, "completed");
        throw new Error("abort completion");
      }),
      /abort completion/u,
    );
  } finally {
    await sibling.end();
  }
  assert.deepEqual(await receipt(first), {
    state: "PENDING",
    attempts: 0,
    terminal: false,
  });
  assert.equal(await processOne(write), "completed");
  await run(() => enqueue(worker, ids));
  assert.equal(await processOne(), "idle");
  assert.deepEqual(await receipt(first), {
    state: "COMPLETED",
    attempts: 1,
    terminal: true,
  });
  const audit = await update(
    `SELECT new_value FROM audit_events WHERE tenant_id=$1 AND target_type='messaging_automation_work'
     AND target_id=$2 AND action='messaging.insert'`,
    [first],
  );
  assert.deepEqual(audit.rows, [
    { new_value: { table: "messaging_automation_work", operation: "INSERT" } },
  ]);

  const broken = await add();
  const due = (id) =>
    update(
      "UPDATE messaging_automation_work SET due_at='-infinity' WHERE tenant_id=$1 AND id=$2",
      [id],
    );
  for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS; attempt++) {
    const final = attempt === DEFAULT_MAX_ATTEMPTS;
    assert.equal(
      await processOne(async (client) => {
        await client.query(
          "UPDATE messaging_messages SET retention_expires_at='-infinity' WHERE tenant_id=$1 AND id=$2",
          [tenantId, broken],
        );
        await client.query("SELECT 1/0");
      }),
      final ? "failed" : "retry",
    );
    assert.deepEqual(await receipt(broken), {
      state: final ? "FAILED" : "PENDING",
      attempts: attempt,
      terminal: final,
    });
    if (!final) {
      const delay = await update(
        "SELECT due_at>updated_at AS delayed FROM messaging_automation_work WHERE tenant_id=$1 AND id=$2",
        [broken],
      );
      assert.deepEqual(delay.rows, [{ delayed: true }]);
      await due(broken);
    }
  }
  assert.equal(await processOne(), "idle");
  const transient = await add();
  assert.equal(
    await processOne(async () => {
      throw new Error("transient");
    }),
    "retry",
  );
  await due(transient);
  assert.equal(
    await processOne(async (_, work) =>
      assert.equal(work.messageId, transient),
    ),
    "completed",
  );
  assert.deepEqual(await receipt(transient), {
    state: "COMPLETED",
    attempts: 2,
    terminal: true,
  });

  const renew = () =>
    withFixtureTenant(admin, tenantId, async () => {
      await admin.query(
        `UPDATE messaging_webhook_routes SET state='REVOKED',version=version+1
        WHERE tenant_id=$1 AND connection_id=$2 AND state<>'REVOKED'`,
        [tenantId, connectionId],
      );
      const { context } = await issue(admin, verified);
      assert.notEqual(context.routeId, verified.routeId);
      Object.assign(verified, context);
    });
  // Another active route on this connection cannot stand in for the admitted one.
  const decoy = () =>
    update(
      `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
     VALUES ($1,$2,encode(digest(gen_random_uuid()::text,'sha256'),'hex'),'replacement')`,
      [connectionId],
    );
  const changeRoute = async (state) => {
    const result = await update(
      `UPDATE messaging_webhook_routes SET state=$3,version=version+1
       WHERE tenant_id=$1 AND id=$2 RETURNING version`,
      [verified.routeId, state],
    );
    verified.routeVersion = result.rows[0].version;
  };
  for (const state of ["PAUSED", "ACTIVE", "REVOKED"]) {
    const id = await add();
    await decoy();
    await changeRoute(state);
    assert.equal(await processOne(), "discarded");
    assert.equal((await receipt(id)).state, "DISCARDED");
    if (state !== "ACTIVE") {
      await assert.rejects(add(), /binding unavailable/u);
      await assert.rejects(changeRoute("ACTIVE"), { code: "23514" });
      await renew();
    }
  }
  const unchanged = await add();
  assert.equal(
    await processOne(async (_, work) =>
      assert.equal(work.messageId, unchanged),
    ),
    "completed",
  );

  const changeConnection = async (active, legacy = null) => {
    const result = await update(
      `UPDATE messaging_connections SET version=version+1,active_revision_id=$3,legacy_connection_id=$4
       WHERE tenant_id=$1 AND id=$2 RETURNING version`,
      [connectionId, active, legacy],
    );
    verified.connectionVersion = result.rows[0].version;
  };
  const stale = await add();
  await changeConnection(revisionId);
  assert.equal(await processOne(), "discarded");
  assert.deepEqual(await receipt(stale), {
    state: "DISCARDED",
    attempts: 1,
    terminal: true,
  });
  await renew();
  await add();
  await update(
    "UPDATE messaging_provider_adapters SET state='RETIRED' WHERE tenant_id=$1 AND id=$2",
    [adapter],
  );
  assert.equal(await processOne(), "discarded");
  await update(
    "UPDATE messaging_provider_adapters SET state='ACTIVE' WHERE tenant_id=$1 AND id=$2",
    [adapter],
  );
  await assert.rejects(add(), /binding unavailable/u);
  await renew();
  await changeConnection(null);
  await assert.rejects(add(), /binding unavailable/u);
  await changeConnection(revisionId);
  await renew();
  const expired = await add();
  await update(
    "UPDATE messaging_messages SET retention_expires_at='-infinity' WHERE tenant_id=$1 AND id=$2",
    [expired],
  );
  assert.equal(await processOne(), "discarded");
  const expiring = await add();
  assert.equal(
    await processOne(async (client) => {
      await client.query(
        "UPDATE messaging_messages SET retention_expires_at='-infinity' WHERE tenant_id=$1 AND id=$2",
        [tenantId, expiring],
      );
    }),
    "discarded",
  );
  assert.deepEqual(
    (
      await update(
        "SELECT retention_expires_at FROM messaging_messages WHERE tenant_id=$1 AND id=$2",
        [expiring],
      )
    ).rows,
    [{ retention_expires_at: null }],
  );

  const legacy = randomUUID();
  await update(
    `INSERT INTO connections(tenant_id,id,name,provider,engine,state,secret_reference)
     VALUES ($1,$2,'Synthetic line','WAHA','GOWS','WORKING','secret://synthetic/line')`,
    [legacy],
  );
  await changeConnection(revisionId, legacy);
  await assert.rejects(add(), /binding unavailable/u);
  await changeConnection(revisionId);
  await renew();

  const redacted = await add();
  await erase(admin, tenantId, redacted);
  assert.equal(await processOne(), "discarded");
  await assert.rejects(
    run(() => enqueue(worker, { conversationId, messageId: redacted })),
    /unavailable/u,
  );
  await erase(admin, tenantId, redacted, true);
  assert.equal(await receipt(redacted), undefined);

  const backoff = async () => {
    const id = await add();
    assert.equal(
      await processOne(async () => {
        throw new Error("synthetic private error");
      }),
      "retry",
    );
    await update(
      "UPDATE messaging_automation_work SET due_at='infinity' WHERE tenant_id=$1 AND id=$2",
      [id],
    );
    return id;
  };
  const pending = await backoff();
  const changedChannel = await backoff();
  const changedSender = await backoff();
  await run(() =>
    recordSmsOptOut(worker, {
      tenantId,
      connectionId,
      recipient: sender,
      verifiedOptOut: true,
      requestId: randomUUID(),
      observedAt: new Date("2026-01-01T01:00:00Z"),
    }),
  );
  await due(pending);
  assert.equal(await processOne(), "discarded");
  const suppressed = await add();
  assert.equal(await receipt(suppressed), undefined);
  assert.equal(await processOne(), "idle");
  const renameChannel = (key) =>
    update(
      "UPDATE messaging_channel_types SET channel_key=$3 WHERE tenant_id=$1 AND id=$2",
      [channel, key],
    );
  const changeSender = `UPDATE messaging_participant_addresses SET address_value=$3,
       address_sha256=encode(sha256(convert_to($3::text,'UTF8')),'hex')
     WHERE tenant_id=$1 AND id=$2`;
  await update(changeSender, [addressId, "+12025550117"]);
  await due(changedSender);
  assert.equal(await processOne(), "discarded");

  await update(changeSender, [addressId, sender]);
  await renameChannel("SYNTHETIC");
  await due(changedChannel);
  assert.equal(await processOne(), "discarded");
  await renameChannel("SMS");
  await assert.rejects(add(), /binding unavailable/u);

  // A separate channel can use the opted-out phone without inheriting SMS policy.
  const other = await seed(admin, tenantId, "SYNTHETIC");
  const addNeutral = async () => {
    const messageId = randomUUID();
    await run(async () => {
      await message(messageId, "INBOUND", other);
      await createCanonicalAutomationEnqueuer(other.verified)(worker, {
        messageId,
        conversationId: other.conversationId,
      });
    });
    return messageId;
  };
  const neutral = await addNeutral();
  assert.equal(
    await processOne(async (_, work) => assert.equal(work.messageId, neutral)),
    "completed",
  );
  await addNeutral();
  await update(
    "UPDATE messaging_participant_addresses SET address_type='EXTERNAL_ID' WHERE tenant_id=$1 AND id=$2",
    [other.addressId],
  );
  assert.equal(await processOne(), "discarded");
}

async function erase(admin, tenantId, messageId, remove = false) {
  const jobId = randomUUID();
  await withFixtureTenant(admin, tenantId, async () => {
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
       VALUES ($1,$2,'MESSAGING_MESSAGE',$3,encode(digest($3::text,'sha256'),'hex'))`,
      [tenantId, jobId, messageId],
    );
    await admin.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
      jobId,
    ]);
    const mutation = await admin.query(
      remove
        ? "DELETE FROM messaging_messages WHERE tenant_id=$1 AND id=$2"
        : `UPDATE messaging_messages SET text_content=NULL,content='{"redacted":true}',redacted_at=now()
           WHERE tenant_id=$1 AND id=$2`,
      [tenantId, messageId],
    );
    assert.equal(mutation.rowCount, 1);
    await admin.query(
      "UPDATE privacy_job_targets SET state='COMPLETE',completed_at=now() WHERE job_id=$1",
      [jobId],
    );
    await admin.query(
      `UPDATE privacy_jobs SET state='SUCCEEDED',stage='DONE',completed_at=clock_timestamp(),
         lease_id=NULL,lease_expires_at=NULL WHERE id=$1`,
      [jobId],
    );
  });
}
