import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

async function seedQueue(db, tenant, count, age) {
  const channel = randomUUID(),
    adapter = randomUUID(),
    connection = randomUUID();
  await db.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
  await db.query(
    "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES ($1,$2,'SMS','SMS')",
    [channel, tenant],
  );
  await db.query(
    `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
     VALUES ($1,$2,$3,'synthetic','Synthetic','{}')`,
    [adapter, tenant, channel],
  );
  await db.query(
    `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
     VALUES ($1,$2,$3,$4,'Discovery','secret://synthetic/discovery')`,
    [connection, tenant, channel, adapter],
  );
  const rows = await db.query(
    `WITH conversations AS (
       INSERT INTO messaging_conversations(tenant_id,connection_id,channel_type_id,external_conversation_id)
       SELECT $1,$2,$3,'chat-'||n FROM generate_series(1,$4::integer) n
       RETURNING id,tenant_id,connection_id,external_conversation_id
     )
     INSERT INTO delivery_outbox(tenant_id,messaging_connection_id,messaging_conversation_record_id,
       channel_type,messaging_conversation_id,zammad_ticket_id,zammad_article_id,message_body,
       content_type,idempotency_key,state,available_at)
     SELECT tenant_id,connection_id,id,'SMS',external_conversation_id,'1','2','Synthetic',
       'text/plain',id::text,'QUEUED',now()-$5::integer*interval '1 day' FROM conversations
     RETURNING id`,
    [tenant, connection, channel, count, age],
  );
  return rows.rows.map(({ id }) => id);
}

// Run with real triggers and worker privileges, rolling back before other scenarios.
export async function verifyCanonicalDiscovery(db, tenant, other) {
  await db.query("BEGIN");
  try {
    const [second] = await seedQueue(db, other, 1, 1);
    const ids = await seedQueue(db, tenant, 6, 2);
    const last = ids[5];
    const asWorker = async (sql, args) => {
      await db.query("SET LOCAL ROLE wasalx_connector_worker");
      const result = await db.query(sql, args);
      await db.query("RESET ROLE");
      return result.rows;
    };
    const scan = async (limit = 1000) => {
      const rows = await asWorker(
        "SELECT * FROM app.list_due_canonical_delivery_tenants($1)",
        [limit],
      );
      return rows.filter((row) => [tenant, other].includes(row.tenant_id));
    };
    const ordinary = () =>
      asWorker(
        "SELECT tenant_id FROM app.list_due_worker_tenants(1000) WHERE work_type='delivery' AND tenant_id=$1",
        [tenant],
      );
    const wake = [{ tenant_id: tenant }];
    assert.deepEqual(
      await asWorker(
        `SELECT has_function_privilege('wasalx_app','app.list_due_canonical_delivery_tenants(integer)','EXECUTE') AS app,
              has_function_privilege('app.delivery_stop_recorded(uuid,uuid)','EXECUTE') AS internal,
              EXISTS(SELECT 1 FROM delivery_outbox WHERE id=$1) AS other_row`,
        [second],
      ),
      [{ app: false, internal: false, other_row: false }],
    );
    assert.deepEqual(
      await ordinary(),
      [],
      "the default scan ignores a neutral-only workspace",
    );
    assert.deepEqual(await scan(1), wake);
    assert.deepEqual(await scan(), [...wake, { tenant_id: other }]);
    await db.query("UPDATE tenants SET state='PROVISIONING' WHERE id=$1", [
      other,
    ]);
    assert.deepEqual(await scan(), wake);
    await db.query("UPDATE tenants SET state='SUSPENDED' WHERE id=$1", [other]);

    // A five-destination drain leaves the sixth visible on the next scan.
    assert.equal(
      (
        await db.query(
          "UPDATE delivery_outbox SET state='FAILED_TERMINAL' WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
          [tenant, ids.slice(0, 5)],
        )
      ).rowCount,
      5,
    );
    assert.deepEqual(await scan(), wake);
    const change = async (set) => {
      const result = await db.query(
        `UPDATE delivery_outbox SET ${set} WHERE tenant_id=$1 AND id=$2`,
        [tenant, last],
      );
      assert.equal(result.rowCount, 1);
    };
    await db.query("SAVEPOINT before_retry");
    await change(
      "state='FAILED_RETRYABLE',available_at=now()+interval '1 hour'",
    );
    assert.deepEqual(await scan(), []);
    await change("available_at=now()");
    assert.deepEqual(
      await scan(),
      wake,
      "a due retry needs no enqueue or inbound event",
    );
    await change(
      "lease_id=gen_random_uuid(),lease_expires_at=now()-interval '1 minute'",
    );
    assert.deepEqual(await scan(), []);
    await db.query("SAVEPOINT invalid_retry");
    await assert.rejects(
      change(
        "lease_id=NULL,lease_expires_at=NULL,external_message_id='accepted'",
      ),
      {
        code: "23514",
        message: "Canonical provider evidence requires a worker success",
      },
    );
    await db.query("ROLLBACK TO invalid_retry");
    assert.deepEqual(await scan(), []);
    // A batch successor waiting on its first part has never been attempted.
    await db.query("ROLLBACK TO before_retry");
    assert.deepEqual(await scan(), wake);

    // Same timestamp and batch. Sequence zero must hold sequence one, even
    // when only the second part is due. The next article waits for both.
    const batch = randomUUID();
    await db.query(
      "UPDATE delivery_outbox SET batch_id=$1,batch_sequence=1,batch_part_count=2 WHERE tenant_id=$2 AND id=$3",
      [batch, tenant, last],
    );
    // Deliberately sort after the generated v4 UUIDs if ordered by row ID.
    const prior = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    await db.query(
      `INSERT INTO delivery_outbox(id,tenant_id,messaging_connection_id,messaging_conversation_record_id,
         channel_type,messaging_conversation_id,zammad_ticket_id,zammad_article_id,message_body,content_type,
         idempotency_key,state,created_at,available_at,batch_id,batch_part_count)
       SELECT $1,tenant_id,messaging_connection_id,messaging_conversation_record_id,
         channel_type,messaging_conversation_id,'1','2','Earlier','text/plain',$1::uuid::text,'QUEUED',
         created_at,now()+interval '1 hour',batch_id,2 FROM delivery_outbox WHERE tenant_id=$2 AND id=$3`,
      [prior, tenant, last],
    );
    assert.deepEqual(await scan(), []);
    await db.query(
      `INSERT INTO delivery_outbox(tenant_id,messaging_connection_id,messaging_conversation_record_id,
         channel_type,messaging_conversation_id,zammad_ticket_id,zammad_article_id,message_body,content_type,
         idempotency_key,state,created_at)
       SELECT tenant_id,messaging_connection_id,messaging_conversation_record_id,
         channel_type,messaging_conversation_id,'1','3','Later','text/plain',gen_random_uuid()::text,
         'QUEUED',created_at+interval '1 second' FROM delivery_outbox WHERE tenant_id=$1 AND id=$2`,
      [tenant, last],
    );
    await db.query(
      `UPDATE delivery_outbox SET state='SENDING',attempts=1,lease_id=gen_random_uuid(),
         lease_expires_at=now()-interval '1 minute' WHERE tenant_id=$1 AND id=$2`,
      [tenant, prior],
    );
    assert.deepEqual(await scan(), []);
    assert.deepEqual(
      await ordinary(),
      wake,
      "an expired send still needs quarantine",
    );
    assert.deepEqual(
      await asWorker(
        "SELECT id FROM app.claim_delivery_jobs(gen_random_uuid(),5)",
      ),
      [],
    );
    assert.deepEqual(
      await asWorker(
        "SELECT state,blocked_by_delivery_id FROM delivery_outbox WHERE tenant_id=$1 AND batch_id=$2 ORDER BY batch_sequence",
        [tenant, batch],
      ),
      [
        { state: "OUTCOME_UNKNOWN", blocked_by_delivery_id: null },
        { state: "BLOCKED", blocked_by_delivery_id: prior },
      ],
    );
    assert.deepEqual(await scan(), []);
    await db.query("SAVEPOINT unresolved");
    await db.query(
      `UPDATE quarantine_records SET state='RESOLVED',resolution_code='DELIVERY_NO_FURTHER_ATTEMPTS',resolved_at=now()
       WHERE tenant_id=$1 AND delivery_id=$2 AND reason_code='PROVIDER_OUTCOME_UNKNOWN'`,
      [tenant, prior],
    );
    const stopped = () =>
      asWorker("SELECT app.delivery_no_further_attempts($1,$2) AS stopped", [
        tenant,
        last,
      ]);
    assert.deepEqual(await stopped(), [{ stopped: true }]);
    await db.query("SELECT set_config('app.tenant_id',$1,true)", [other]);
    assert.deepEqual(
      await stopped(),
      [{ stopped: false }],
      "the tenant API cannot read another workspace's resolution",
    );
    await db.query("SELECT set_config('app.tenant_id','',true)");
    assert.deepEqual(
      await scan(),
      wake,
      "resolved unknown and its blocked successor no longer hold later work",
    );
    await db.query("ROLLBACK TO unresolved");
    await db.query(
      "UPDATE delivery_outbox SET state='FAILED_TERMINAL',manual_retry_allowed=true WHERE tenant_id=$1 AND id=$2",
      [tenant, prior],
    );
    assert.deepEqual(await scan(), []);
    await db.query(
      "UPDATE delivery_outbox SET manual_retry_allowed=false WHERE tenant_id=$1 AND id=$2",
      [tenant, prior],
    );
    assert.deepEqual(
      await scan(),
      wake,
      "a permanently failed blocker no longer holds later work",
    );

    for (const invalid of [null, 0, 1001]) {
      await db.query("SAVEPOINT invalid_limit");
      await assert.rejects(scan(invalid), { code: "22023" });
      await db.query("ROLLBACK TO invalid_limit");
    }
  } finally {
    await db.query("ROLLBACK");
  }
}

// A retry with pre-upgrade provider evidence must stay out of discovery.
// Current writes cannot manufacture this historical state.
export async function rehearseCanonicalRetry(db, effects, discovery) {
  const tenant = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Retry',$2,'ACTIVE')",
      [tenant, "retry-" + tenant],
    );
    const [retry, queued] = await seedQueue(db, tenant, 7, 2);
    const historical = await db.query(
      `UPDATE delivery_outbox SET state=CASE WHEN id=$1 THEN 'FAILED_RETRYABLE' ELSE 'SENT' END,
        external_message_id=CASE WHEN id=$1 THEN 'accepted' END WHERE tenant_id=$2 AND id<>$3`,
      [retry, tenant, queued],
    );
    assert.equal(historical.rowCount, 6);
    await db.query("SET CONSTRAINTS ALL IMMEDIATE");
    await db.query(effects);
    await db.query(discovery);
    await db.query("SET LOCAL ROLE wasalx_connector_worker");
    const scan = () =>
      db.query(
        "SELECT tenant_id FROM app.list_due_canonical_delivery_tenants(1000) WHERE tenant_id=$1",
        [tenant],
      );
    assert.deepEqual((await scan()).rows, [{ tenant_id: tenant }]);
    await db.query(
      "UPDATE delivery_outbox SET state='FAILED_TERMINAL' WHERE id=$1",
      [queued],
    );
    assert.deepEqual((await scan()).rows, []);
  } finally {
    await db.query("ROLLBACK");
  }
}
