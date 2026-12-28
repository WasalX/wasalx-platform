import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const GROUPS = 12;
const BATCHES_PER_GROUP = 12;
const BACKLOG = GROUPS * BATCHES_PER_GROUP * 2;
// Ranking reads each waiting row, its batch and the claimed heads: about four rows per delivery.
// Comparing deliveries in pairs reads more than BACKLOG rows per delivery.
const ROWS_PER_DELIVERY = 12;

/** One claim must read rows in proportion to the backlog, and record its attempts in one statement. */
export async function verifyDeliveryClaimScale({ adminUrl, workerConfig }) {
  const admin = new Client({ connectionString: adminUrl });
  const pool = new Pool({ ...workerConfig, max: 1 });
  const [tenant, foreign] = [randomUUID(), randomUUID()];
  await admin.connect();
  try {
    const heads = await seedBacklog(admin, tenant);
    await seedBacklog(admin, foreign);
    await admin.query("ANALYZE delivery_outbox");

    const rowsRead = await measureClaim(pool, tenant, heads);
    assert.ok(
      rowsRead <= BACKLOG * ROWS_PER_DELIVERY,
      `one claim read ${rowsRead} delivery rows for a backlog of ${BACKLOG}`,
    );
    const attemptStatements = await verifyRecordedAttempts(
      admin,
      pool,
      tenant,
      heads,
    );
    const untouched = await withFixtureTenant(
      admin,
      foreign,
      async () =>
        (
          await admin.query(
            "SELECT count(*)::integer AS count FROM delivery_outbox WHERE tenant_id=$1 AND state='QUEUED' AND attempts=0",
            [foreign],
          )
        ).rows[0].count,
    );
    assert.equal(untouched, BACKLOG, "another workspace keeps its backlog");
    return { backlog: BACKLOG, rowsRead, attemptStatements };
  } finally {
    await pool.end();
    try {
      for (const id of [tenant, foreign])
        await withFixtureTenant(admin, id, async () => {
          await admin.query(
            "DELETE FROM delivery_attempts WHERE tenant_id=$1",
            [id],
          );
          await admin.query("DELETE FROM delivery_outbox WHERE tenant_id=$1", [
            id,
          ]);
        });
    } finally {
      await admin.end();
    }
  }
}

/** Queues two-part batches on every group and returns the only parts that may be claimed, oldest first. */
async function seedBacklog(admin, tenant) {
  const [connection, user] = [randomUUID(), randomUUID()];
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Claim scale',$2,'ACTIVE')",
    [tenant, `claim-scale-${tenant}`],
  );
  await admin.query(
    "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Claim scale')",
    [user, `claim-scale-${user}`, `claim-scale-${user}@example.invalid`],
  );
  return withFixtureTenant(admin, tenant, async () => {
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner')",
      [tenant, user],
    );
    await admin.query(
      `INSERT INTO tenant_settings(tenant_id,group_workspace_enabled) VALUES($1,true)
         ON CONFLICT (tenant_id) DO UPDATE SET group_workspace_enabled=true`,
      [tenant],
    );
    await admin.query(
      "INSERT INTO retention_policies(tenant_id,resolved_case_days,media_days) VALUES($1,90,30) ON CONFLICT (tenant_id) DO NOTHING",
      [tenant],
    );
    await admin.query(
      `INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES($1::uuid,'https://zammad.example.invalid','fixture','WORKING','db-'||$1,'search-'||$1,'storage-'||$1,
         'secret://tenants/'||$1||'/zammad/service','secret://tenants/'||$1||'/zammad/privacy')`,
      [tenant],
    );
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
       VALUES($1::uuid,$2::uuid,'Claim scale','META','CLOUD_API','WORKING','secret://'||$2||'/connections/'||$1||'/meta')`,
      [connection, tenant],
    );
    await admin.query(
      `INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference)
       VALUES($1,$2,$3,'WORKING',$4)`,
      [
        tenant,
        connection,
        `claim-scale-${connection}`,
        `storage://${connection}`,
      ],
    );
    await admin.query(
      `WITH added AS (
         INSERT INTO whatsapp_groups(tenant_id,connection_id,external_group_id,display_name)
         SELECT $1,$2,'claim-scale-'||n||'@g.us','Claim scale '||n FROM generate_series(1,$3::integer) n RETURNING id
       ) INSERT INTO group_workspace_settings(tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
         SELECT $1,id,true,now(),90,'RESTRICTED',$4 FROM added`,
      [tenant, connection, GROUPS, user],
    );
    await admin.query(
      `INSERT INTO delivery_outbox(tenant_id,connection_id,group_workspace_group_id,message_body,content_type,idempotency_key,state,
         delivery_origin,batch_id,batch_sequence,batch_part_count,available_at,created_at)
       SELECT $1,$2,batch.group_id,'Synthetic','text/plain','claim-scale-'||batch.id||'-'||part,'QUEUED',
              'GROUP_WORKSPACE',batch.id,part,2,batch.created_at,batch.created_at
         FROM (SELECT whatsapp_group.id AS group_id,gen_random_uuid() AS id,
                      now()-interval '1 hour'+n*interval '1 minute'+row_number() OVER (ORDER BY whatsapp_group.id)*interval '1 second' AS created_at
                 FROM whatsapp_groups whatsapp_group CROSS JOIN generate_series(1,$3::integer) n
                WHERE whatsapp_group.tenant_id=$1) batch
         CROSS JOIN generate_series(0,1) part`,
      [tenant, connection, BATCHES_PER_GROUP],
    );
    return (
      await admin.query(
        `SELECT id FROM (SELECT DISTINCT ON (group_workspace_group_id) id,created_at FROM delivery_outbox
           WHERE tenant_id=$1 ORDER BY group_workspace_group_id,created_at,batch_sequence) head ORDER BY created_at,id`,
        [tenant],
      )
    ).rows.map((row) => row.id);
  });
}

async function measureClaim(pool, tenant, heads) {
  const client = await pool.connect();
  const read = async () =>
    Number(
      (
        await client.query(
          "SELECT seq_tup_read+COALESCE(idx_tup_fetch,0) AS rows FROM pg_stat_xact_user_tables WHERE relid='public.delivery_outbox'::regclass",
        )
      ).rows[0].rows,
    );
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    const before = await read();
    const claimed = (
      await client.query("SELECT id FROM app.claim_delivery_jobs($1,25)", [
        randomUUID(),
      ])
    ).rows.map((row) => row.id);
    const rowsRead = (await read()) - before;
    assert.deepEqual(
      claimed.toSorted(),
      heads.toSorted(),
      "a claim takes the first part of the oldest batch of every group and nothing else",
    );
    return rowsRead;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function verifyRecordedAttempts(admin, pool, tenant, heads) {
  let statements = 0;
  const counting = {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (text, values) => {
          if (/INSERT INTO delivery_attempts/u.test(text)) statements += 1;
          return client.query(text, values);
        },
        release: () => client.release(),
      };
    },
  };
  const jobs = await new OutboxRepository(counting).claimDeliveries(
    tenant,
    randomUUID(),
  );
  assert.deepEqual(
    jobs.map((job) => job.id),
    heads,
    "jobs are returned oldest first",
  );
  assert.equal(statements, 1, "one statement records every claimed attempt");
  const attempts = await withFixtureTenant(
    admin,
    tenant,
    async () =>
      (
        await admin.query(
          "SELECT delivery_id,attempt_number,state FROM delivery_attempts WHERE tenant_id=$1 ORDER BY delivery_id",
          [tenant],
        )
      ).rows,
  );
  assert.deepEqual(
    attempts,
    heads.toSorted().map((id) => ({
      delivery_id: id,
      attempt_number: 1,
      state: "CLAIMED",
    })),
  );
  return statements;
}
