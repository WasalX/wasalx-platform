import assert from "node:assert/strict";
import {
  ChannelAuthModeSchema,
  LegacyChannelCapabilitiesSchema,
  channelCapabilitiesForProvider,
} from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";

// Exercise the real application role and mapped group delivery from sharedCore.
// Roll back the mapping and all admissions before other scenarios claim work.
export async function verifyDeliveryCapabilities(app) {
  const tenant = "10000000-0000-4000-8000-000000000001";
  const current = channelCapabilitiesForProvider("waha");
  const historical = LegacyChannelCapabilitiesSchema.strip().parse(current);
  const valid = [
    current,
    historical,
    channelCapabilitiesForProvider("meta"),
    {
      ...current,
      choices: "NONE",
      regionalAvailability: "REGIONAL_RESTRICTED",
      privateReplyFromCommentWindowSeconds: Number.MAX_SAFE_INTEGER,
      customerServiceWindowSeconds: 0,
      authModes: ChannelAuthModeSchema.options,
    },
    { ...current, authModes: [] },
  ];
  const invalid = [null, false, [], {}, { ...current, extra: true }];
  for (const snapshot of [historical, current]) {
    for (const key of Object.keys(snapshot)) {
      const missing = { ...snapshot };
      delete missing[key];
      invalid.push(
        missing,
        { ...missing, unknown: true },
        { ...snapshot, [key]: "false" },
      );
    }
  }
  for (const authModes of [
    null,
    "API_KEY",
    [null],
    [["API_KEY"]],
    ["UNKNOWN"],
    Array(10).fill("API_KEY"),
  ]) {
    invalid.push({ ...current, authModes });
  }
  for (const seconds of [-1, 0.25, 2 ** 53, "0"]) {
    invalid.push(
      { ...current, customerServiceWindowSeconds: seconds },
      { ...current, privateReplyFromCommentWindowSeconds: seconds },
    );
  }

  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    const results = await app.query(
      `SELECT app.is_valid_channel_capabilities(snapshot) AS valid
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS cases(snapshot,position)
       ORDER BY position`,
      [JSON.stringify([...valid, ...invalid])],
    );
    assert.deepEqual(results.rows, [
      ...valid.map(() => ({ valid: true })),
      ...invalid.map(() => ({ valid: false })),
    ]);

    const admit = async (key, snapshot = null) => {
      const result = await app.query(
        `INSERT INTO delivery_outbox
          (tenant_id,connection_id,group_binding_id,zammad_ticket_id,zammad_article_id,
           message_body,content_type,idempotency_key,state,messaging_capability_snapshot)
         SELECT tenant_id,connection_id,group_binding_id,zammad_ticket_id,$2,
           'Synthetic delivery','text/plain',$2,'QUEUED',$3
         FROM delivery_outbox WHERE tenant_id=$1 AND idempotency_key='delivery-a'
         RETURNING id,messaging_capability_snapshot`,
        [tenant, key, snapshot],
      );
      assert.equal(result.rowCount, 1);
      return result.rows[0];
    };
    const unmapped = await admit("5101");
    assert.equal(unmapped.messaging_capability_snapshot, null);
    const original = await admit("5102", historical);
    assert.deepEqual(original.messaging_capability_snapshot, historical);

    await app.query(
      `WITH channel AS (
         INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
         VALUES ($1,'WHATSAPP','Synthetic channel') RETURNING id
       ), adapter AS (
         INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
         SELECT $1,id,'waha','Synthetic adapter',$2 FROM channel RETURNING id,channel_type_id
       ), mapping AS (
         INSERT INTO messaging_connections(tenant_id,channel_type_id,provider_adapter_id,legacy_connection_id,name,secret_reference,state)
         SELECT $1,adapter.channel_type_id,adapter.id,d.connection_id,'Synthetic mapping','secret://synthetic/mapping','WORKING'
         FROM adapter CROSS JOIN delivery_outbox d WHERE d.tenant_id=$1 AND d.id=$3 RETURNING id
       )
       INSERT INTO messaging_connection_revisions(tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,activated_at)
       SELECT $1,id,1,'ACTIVE','{}',$2,now() FROM mapping`,
      [tenant, current, original.id],
    );
    const mapped = await admit("5103");
    assert.deepEqual(mapped.messaging_capability_snapshot, current);

    await app.query("SAVEPOINT invalid_snapshot");
    const { userInitiatedOnly, ...partial } = current;
    await assert.rejects(
      admit("5104", { ...partial, unknown: userInitiatedOnly }),
      {
        code: "23514",
        message: "delivery capability snapshot is invalid",
      },
    );
    await app.query("ROLLBACK TO invalid_snapshot");
    await assert.rejects(
      app.query(
        "UPDATE delivery_outbox SET messaging_capability_snapshot=$1 WHERE id=$2",
        [current, original.id],
      ),
      { code: "23514", message: "delivery capability snapshots are immutable" },
    );
  } finally {
    await app.query("ROLLBACK");
  }
}

// Rehearse the upgrade against the genuine migration prefix. Two destinations
// on one connection must be claimable together, even across the upgrade.
export async function rehearseDeliveryCapabilityUpgrade(admin, migration) {
  const tenant = "10000000-0000-4000-8000-000000005100";
  const historical = LegacyChannelCapabilitiesSchema.strip().parse(
    channelCapabilitiesForProvider("waha"),
  );
  const { text, ...rest } = historical;
  const malformed = { ...rest, unknown: text };
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await admin.query(`
      INSERT INTO tenants(id,name,slug,state)
        VALUES (app.current_tenant_id(),'Snapshot upgrade','snapshot-upgrade','ACTIVE');
      INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,search_namespace,
        storage_prefix,service_secret_reference,privacy_secret_reference)
        VALUES (app.current_tenant_id(),'https://snapshot.invalid','test','WORKING','synthetic','snapshot',
          'snapshot/','secret://tenants/'||app.current_tenant_id()||'/zammad/service',
          'secret://tenants/'||app.current_tenant_id()||'/zammad/privacy');
      INSERT INTO connections(tenant_id,name,provider,engine,state,secret_reference)
        VALUES (app.current_tenant_id(),'Synthetic','WAHA','GOWS','WORKING','secret://synthetic');
      INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference)
        SELECT tenant_id,id,'snapshot-session','WORKING','storage://snapshot'
        FROM connections WHERE tenant_id=app.current_tenant_id();
      INSERT INTO whatsapp_groups(tenant_id,connection_id,external_group_id,display_name)
        SELECT tenant_id,id,'12036300000510'||n||'@g.us','Group '||n
        FROM connections CROSS JOIN generate_series(1,2) n WHERE tenant_id=app.current_tenant_id();
      WITH owner AS (
        INSERT INTO users(oidc_subject,email,display_name)
        VALUES ('snapshot-owner','snapshot@example.invalid','Synthetic') RETURNING id
      )
      INSERT INTO tenant_memberships(tenant_id,user_id,role)
        SELECT app.current_tenant_id(),id,'tenant_owner' FROM owner;
      WITH family AS (
        INSERT INTO rule_families(tenant_id,name,created_by)
        SELECT tenant_id,'Synthetic',user_id FROM tenant_memberships WHERE tenant_id=app.current_tenant_id() RETURNING *
      ), rules AS (
        INSERT INTO rule_sets(tenant_id,family_id,name,version,state,revision,snapshot_sha256,created_by,activated_by,activated_at)
        SELECT tenant_id,id,name,1,'ACTIVE',1,repeat('b',64),created_by,created_by,now() FROM family RETURNING id
      )
      INSERT INTO group_bindings(tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,default_priority,
        assignment_mode,acknowledgement_template,agent_prefix,retention_days,state)
        SELECT g.tenant_id,g.id,rules.id,'5','normal','zammad_auto','Synthetic','Agent',30,'ACTIVE'
        FROM whatsapp_groups g CROSS JOIN rules WHERE g.tenant_id=app.current_tenant_id();
      SET LOCAL ROLE wasalx_app`);
    const admit = (key, group, snapshot) =>
      admin.query(
        `INSERT INTO delivery_outbox(tenant_id,connection_id,group_binding_id,zammad_ticket_id,zammad_article_id,
        message_body,content_type,idempotency_key,state,messaging_capability_snapshot)
       SELECT g.tenant_id,g.connection_id,b.id,'42',$1,'Synthetic','text/plain',$1,'QUEUED',$3
       FROM whatsapp_groups g JOIN group_bindings b ON b.whatsapp_group_id=g.id AND b.tenant_id=g.tenant_id
       WHERE g.tenant_id=app.current_tenant_id() AND g.display_name=$2`,
        [key, group, snapshot],
      );
    assert.equal(
      (
        await admin.query(
          "SELECT app.is_valid_channel_capabilities($1) AS valid",
          [malformed],
        )
      ).rows[0].valid,
      null,
    );
    assert.equal((await admit("5101", "Group 1", malformed)).rowCount, 1);
    assert.equal((await admit("5102", "Group 2", historical)).rowCount, 1);
    const claim = async () => {
      await admin.query("SET LOCAL ROLE wasalx_connector_worker");
      const result =
        await admin.query(`SELECT idempotency_key,state,attempts,messaging_capability_snapshot
        FROM app.claim_delivery_jobs(gen_random_uuid(), 2) ORDER BY idempotency_key`);
      assert.deepEqual(result.rows, [
        {
          idempotency_key: "5101",
          state: "CLAIMED",
          attempts: 1,
          messaging_capability_snapshot: malformed,
        },
        {
          idempotency_key: "5102",
          state: "CLAIMED",
          attempts: 1,
          messaging_capability_snapshot: historical,
        },
      ]);
    };
    await admin.query("SAVEPOINT before_upgrade");
    await claim();
    await admin.query("ROLLBACK TO before_upgrade");
    await admin.query("RESET ROLE");
    await admin.query(migration);
    await claim();
    // An expired send must also reach reconciliation without aborting the drain.
    await admin.query("SAVEPOINT before_expiry");
    await admin.query(`UPDATE delivery_outbox SET state='SENDING',lease_expires_at=now()-interval '1 second'
      WHERE tenant_id=app.current_tenant_id() AND idempotency_key='5101'`);
    assert.equal(
      (
        await admin.query(
          "SELECT id FROM app.claim_delivery_jobs(gen_random_uuid(), 2)",
        )
      ).rowCount,
      0,
    );
    assert.deepEqual(
      (
        await admin.query(`SELECT state,messaging_capability_snapshot FROM delivery_outbox
      WHERE tenant_id=app.current_tenant_id() AND idempotency_key='5101'`)
      ).rows,
      [{ state: "OUTCOME_UNKNOWN", messaging_capability_snapshot: malformed }],
    );
    await admin.query("ROLLBACK TO before_expiry");
    const stopped =
      await admin.query(`UPDATE delivery_outbox SET state='FAILED_TERMINAL',
        manual_retry_allowed=false,lease_id=NULL,lease_expires_at=NULL
      WHERE tenant_id=app.current_tenant_id() AND idempotency_key='5101' AND state='CLAIMED'
      RETURNING state,messaging_capability_snapshot`);
    assert.deepEqual(stopped.rows, [
      { state: "FAILED_TERMINAL", messaging_capability_snapshot: malformed },
    ]);
    await admin.query("SET LOCAL ROLE wasalx_app");
    await admin.query("SAVEPOINT invalid_write");
    await assert.rejects(admit("5103", "Group 1", malformed), {
      code: "23514",
      message: "delivery capability snapshot is invalid",
    });
    await admin.query("ROLLBACK TO invalid_write");
    await assert.rejects(
      admin.query(
        "UPDATE delivery_outbox SET messaging_capability_snapshot=$1 WHERE tenant_id=$2 AND idempotency_key='5101'",
        [historical, tenant],
      ),
      { code: "23514", message: "delivery capability snapshots are immutable" },
    );
  } finally {
    await admin.query("ROLLBACK");
  }
}
