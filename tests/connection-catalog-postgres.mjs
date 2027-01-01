import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MAX_LIST_PAGE_SIZE } from "../packages/core/dist/list-page.js";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { SMS_PROVIDER_IDS } from "../packages/core/dist/sms.js";
import { metaCredentialSecretReference } from "../services/control-api/dist/connection-secret-reference.js";
import { ConnectionsController } from "../services/control-api/dist/connections.controller.js";

// The synthetic catalog is isolated from the shared worker fixtures and
// rolled back, including the tenant. Reads run as the actual RLS app role.
export async function verifyConnectionCatalog(admin) {
  const tenantId = randomUUID(),
    other = randomUUID(),
    waha = randomUUID(),
    meta = randomUUID();
  const scope = (id) =>
    admin.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
  await admin.query("BEGIN");
  try {
    for (const id of [tenantId, other]) {
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic catalog',$2,'ACTIVE')",
        [id, "catalog-" + id],
      );
    }
    await scope(tenantId);
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference,created_at)
       VALUES ($1,$3,'Older number','WAHA','GOWS','WORKING','secret://synthetic/session',now()-interval '1 day'),
              ($2,$3,'Official','META','CLOUD_API','PAUSED',$4,now()),
              (gen_random_uuid(),$3,'Disconnected','WAHA','GOWS','REVOKED','secret://synthetic/deleted',now())`,
      [waha, meta, tenantId, metaCredentialSecretReference(tenantId, meta)],
    );
    await admin.query(
      `INSERT INTO connections(tenant_id,name,provider,engine,state,secret_reference)
       SELECT $1,'Synthetic','WAHA','GOWS','PAUSED','secret://synthetic/session'
       FROM generate_series(1,$2::int)`,
      [tenantId, MAX_LIST_PAGE_SIZE],
    );
    const mappings = [
      ["WHATSAPP", "waha", "WORKING", waha],
      ["WHATSAPP", "waha", "WORKING", waha],
      ["WHATSAPP", "meta", "WORKING", meta],
      ["SMS", "sms", "PAUSED"],
      ...Object.values(SMS_PROVIDER_IDS).map((id) => ["SMS", id, "WORKING"]),
      ["WEBCHAT", "webchat", "WORKING"],
      ["WEB_CHAT", "web-chat", "PROVISIONING"],
      ["SLACK", "slack", "PROVISIONING"],
      ["SLACK", "slack", "REVOKED"],
      ["TELEGRAM", "telegram", "WORKING"],
      ["EMAIL", "email", "AWAITING_AUTH"],
      ["X", "x", "WORKING"],
      ["TIKTOK", "tiktok", "WORKING"],
      ["SMS", "custom_http", "WORKING"],
      ["SMS", "private-tenant-key", "WORKING"],
      ["SMS", "slack", "WORKING"],
      ["SMS", "sms", "WORKING", waha],
    ];
    const seed = async (id, rows) => {
      const values = rows.map(([channel, provider, state, legacy]) => ({
        channel,
        provider,
        state,
        legacy,
      }));
      await admin.query(
        `WITH inputs AS (
           SELECT * FROM jsonb_to_recordset($2) AS s(channel text,provider text,state text,legacy uuid)
         ), channels AS (
           INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
           SELECT DISTINCT $1::uuid,channel,channel FROM inputs RETURNING id,channel_key
         ), adapters AS (
           INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
           SELECT DISTINCT $1::uuid,t.id,s.provider,'Synthetic','{}'::jsonb FROM inputs s
             JOIN channels t ON t.channel_key=s.channel RETURNING id,channel_type_id,provider_key
         )
         INSERT INTO messaging_connections(tenant_id,channel_type_id,provider_adapter_id,name,state,legacy_connection_id,secret_reference,last_provider_event_at)
         SELECT $1,t.id,a.id,'Private name',s.state,s.legacy,'secret://synthetic/hidden',now()
           FROM inputs s JOIN channels t ON t.channel_key=s.channel
           JOIN adapters a ON a.channel_type_id=t.id AND a.provider_key=s.provider`,
        [id, JSON.stringify(values)],
      );
    };
    await seed(tenantId, mappings);
    await admin.query(
      "UPDATE messaging_channel_types SET state='RETIRED' WHERE tenant_id=$1 AND channel_key='X'",
      [tenantId],
    );
    await admin.query(
      "UPDATE messaging_provider_adapters SET state='RETIRED' WHERE tenant_id=$1 AND provider_key='tiktok'",
      [tenantId],
    );
    // Even matching snapshots, a published revision and a recently seen
    // webhook are configuration evidence only.
    const installed = await admin.query(
      `WITH adapter AS (
         UPDATE messaging_provider_adapters SET capability_snapshot=$2
         WHERE tenant_id=$1 AND provider_key='telegram' RETURNING id
       ), revision AS (
         INSERT INTO messaging_connection_revisions(tenant_id,connection_id,revision_no,state,activated_at,published_at,capability_snapshot)
         SELECT $1,c.id,1,'ACTIVE',now(),now(),$2 FROM messaging_connections c
         JOIN adapter a ON a.id=c.provider_adapter_id WHERE c.tenant_id=$1 RETURNING id,connection_id
       ), route AS (
         INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path,last_seen_at)
         SELECT $1,connection_id,repeat('a',64),'/synthetic',now() FROM revision
       )
       UPDATE messaging_connections c SET active_revision_id=r.id,version=version+1
       FROM revision r WHERE c.tenant_id=$1 AND c.id=r.connection_id`,
      [tenantId, providerCapabilities.telegram],
    );
    assert.equal(installed.rowCount, 1);
    await scope(other);
    await seed(other, [["TELEGRAM", "telegram", "FAILED"]]);
    await admin.query("SET LOCAL ROLE wasalx_app");
    let reads = 0;
    const controller = new ConnectionsController({
      async rows(id, sql, params) {
        reads++;
        await scope(id);
        return (await admin.query(sql, params)).rows;
      },
    });
    const request = { principal: { tenantId, role: "tenant_owner" } };
    const page = await controller.list(request);
    assert.equal(page.length, MAX_LIST_PAGE_SIZE);
    assert.ok(!page.some((row) => row.id === waha));
    const expected = [
      { provider: "email", channel: "EMAIL", configured: 1, active: 0 },
      { provider: "meta", channel: "WHATSAPP", configured: 1, active: 0 },
      { provider: "slack", channel: "SLACK", configured: 1, active: 0 },
      {
        provider: "sms",
        channel: "SMS",
        configured: Object.keys(SMS_PROVIDER_IDS).length + 1,
        active: 0,
      },
      { provider: "telegram", channel: "TELEGRAM", configured: 1, active: 0 },
      {
        provider: "waha",
        channel: "WHATSAPP",
        configured: MAX_LIST_PAGE_SIZE + 1,
        active: 0,
      },
      { provider: "webchat", channel: "WEB_CHAT", configured: 2, active: 0 },
    ];
    reads = 0;
    assert.deepEqual(await controller.catalog(request), expected);
    assert.equal(reads, 1);
    assert.deepEqual(
      await controller.catalog({ principal: { tenantId, role: "agent" } }),
      expected.filter((row) => row.provider !== "email"),
    );
    assert.deepEqual(
      await controller.catalog({
        principal: { tenantId: other, role: "tenant_admin" },
      }),
      [{ provider: "telegram", channel: "TELEGRAM", configured: 1, active: 0 }],
    );
  } finally {
    await admin.query("ROLLBACK");
  }
}
