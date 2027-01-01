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
