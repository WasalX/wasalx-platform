import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { ChannelCapabilitiesSchema } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyCanonicalDispatch(admin, workerConfig, otherTenant) {
  const source = randomUUID(),
    tenant = randomUUID(),
    connection = randomUUID(),
    revision = randomUUID();
  const channel = randomUUID(),
    adapter = randomUUID(),
    conversation = randomUUID();
  const instance = randomUUID(),
    address = randomUUID(),
    peer = "+12025550125";
  const capabilities = ChannelCapabilitiesSchema.parse({
    text: true,
    direct: true,
    groups: false,
    media: false,
    templates: false,
    choices: "NONE",
    flows: false,
    reactions: false,
    location: false,
    customerServiceWindowSeconds: null,
    authModes: ["API_KEY"],
  });
  // Always insert the full snapshot through the real admission trigger.
  const queue = (original = source) =>
    admin.query(
      `INSERT INTO delivery_outbox
    (tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,request_sha256,state,
     channel_type,messaging_connection_id,messaging_conversation_record_id,messaging_conversation_id,messaging_message_id)
    VALUES ($1,'23','45','Reply','text/plain',$2,repeat('a',64),'QUEUED','SMS',$3,$4,'chat',$5)
    RETURNING octet_length(canonical_route_digest) AS bytes,id`,
      [tenant, randomUUID(), connection, conversation, original],
    );
  await withFixtureTenant(admin, tenant, async () => {
    await admin.query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Dispatch',$2,'ACTIVE')", [
      tenant,
      `dispatch-${tenant}`,
    ]);
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,
      search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
      VALUES ($1,$2::uuid,'https://zammad.example.invalid','test','WORKING','fixture','search-'||$2,'storage-'||$2,
      'secret://tenants/'||$2||'/zammad/service','secret://tenants/'||$2||'/zammad/privacy')`,
      [instance, tenant],
    );
    await admin.query(
      "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES($1,$2,'SMS','SMS')",
      [channel, tenant],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
      VALUES ($1,$2,$3,'custom','Fixture',$4)`,
      [adapter, tenant, channel, capabilities],
    );
    await admin.query(
      `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
      VALUES ($1,$2,$3,$4,'Fixture','secret://synthetic/only','WORKING')`,
      [connection, tenant, channel, adapter],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
      VALUES ($1,$2,$3,1,'ACTIVE',now(),$4)`,
      [revision, tenant, connection, capabilities],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
      [revision, connection],
    );
    await admin.query(
      `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
      VALUES ($1,$2,$3,$4,'chat')`,
      [conversation, tenant, connection, channel],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
      VALUES ($1,$2,$3,'PHONE',$4,encode(digest($4::text,'sha256'),'hex')),
             (gen_random_uuid(),$2,$3,'PHONE','+12025550121',encode(digest('+12025550121','sha256'),'hex'))`,
      [address, tenant, conversation, peer],
    );
    await admin.query(
      `INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,sender_address_id,
        recipient_addresses,message_type,sent_at)
      VALUES ($4,$1,$2,'original','INBOUND',$3,'[{"type":"PHONE","value":"+12025550121"}]','TEXT',now())`,
      [tenant, conversation, address, source],
    );
    await admin.query(
      `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
      channel_type_id,zammad_instance_id,zammad_ticket_id) VALUES ($1,$2,$3,$4,$5,'23')`,
      [tenant, connection, conversation, channel, instance],
    );
    assert.equal((await queue()).rows[0].bytes, 32);
  });
  const pool = new Pool(workerConfig);
  const sends = [];
  const repository = new OutboxRepository(pool, async (scope) => {
    const registry = new MessagingAdapterRegistry();
    registry.registerCanonicalAdapter({
      provider: "custom",
      channelType: "SMS",
      capabilities,
      verifyWebhook: async () => false,
      normalizeWebhookEvents: async () => [],
      async sendCanonicalMessage(m) {
        sends.push([scope.tenantId, scope.connectionId, m.recipients[0].value]);
        return { ...m, externalId: "accepted" };
      },
    });
    return registry;
  });
  try {
    assert.equal(await repository.drainCanonical(otherTenant), 0);
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.equal(await repository.drainCanonical(tenant), 0);
    assert.deepEqual(sends, [[tenant, connection, peer]]);
    const changed = await withFixtureTenant(admin, tenant, async () => {
      const row = (await queue("original")).rows[0];
      assert.equal(row.bytes, 32);
      await admin.query(
        "UPDATE messaging_connections SET provider_connection_id='replacement',version=version+1 WHERE id=$1",
        [connection],
      );
      return row.id;
    });
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.equal(sends.length, 1);
    await withFixtureTenant(admin, tenant, async () => {
      const result = await admin.query(
        `SELECT a.state FROM delivery_attempts a JOIN delivery_outbox d
        ON d.tenant_id=a.tenant_id AND d.id=a.delivery_id
        WHERE d.tenant_id=$1 AND d.state=a.state AND a.finished_at IS NOT NULL ORDER BY d.id=$2`,
        [tenant, changed],
      );
      assert.deepEqual(
        result.rows.map((row) => row.state),
        ["SENT", "FAILED_TERMINAL"],
      );
      const article = (await queue()).rows[0];
      assert.equal(article.bytes, 32);
      await admin.query("UPDATE delivery_outbox SET zammad_article_id='46' WHERE tenant_id=$1 AND id=$2", [
        tenant,
        article.id,
      ]);
    });
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.equal(sends.length, 1, "a changed article must not reach the adapter");
    await withFixtureTenant(admin, tenant, async () => {
      await admin.query(
        `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,sender_address_id,
          recipient_addresses,message_type,sent_at)
         SELECT tenant_id,conversation_id,id::text,direction,sender_address_id,recipient_addresses,message_type,sent_at
           FROM messaging_messages WHERE tenant_id=$1 AND id=$2`,
        [tenant, source],
      );
      assert.equal((await queue()).rows[0].bytes, null, "ambiguous source cannot be pinned");
    });
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.equal(sends.length, 1);
  } finally {
    await pool.end();
  }
}
