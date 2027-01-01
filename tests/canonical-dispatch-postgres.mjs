import assert from "node:assert/strict";
import { newWork } from "./support/canonical-zammad.mjs";
import { enqueueCanonicalZammadHandoff } from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { Pool } from "pg";
import { capabilities, registry } from "./support/canonical-dispatch.mjs";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyCanonicalDispatch(admin, config, other) {
  const work = newWork();
  const {
    tenantId: tenant,
    connectionId: connection,
    messageId: source,
  } = work;
  const ids = [tenant, connection, work.conversationId];
  const peer = "+12025550125";
  const inTenant = (fn) => withFixtureTenant(admin, tenant, fn);
  async function queue(original = source, ticket = "23", expected = 32) {
    const { rows } = await admin.query(
      `INSERT INTO delivery_outbox
        (tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,request_sha256,state,
         channel_type,messaging_connection_id,messaging_conversation_record_id,messaging_conversation_id,messaging_message_id)
       VALUES ($1,$5,'45','Reply','text/plain',gen_random_uuid()::text,repeat('a',64),'QUEUED','SMS',$2,$3,'chat',$4)
       RETURNING octet_length(canonical_route_digest) AS bytes,id`,
      [...ids, original, ticket],
    );
    assert.equal(rows[0].bytes, expected);
    return rows[0].id;
  }
  const first = await inTenant(async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Dispatch',$2,'ACTIVE')",
      [tenant, `dispatch-${tenant}`],
    );
    await admin.query(
      `
      WITH instance AS (
        INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,
          search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
        VALUES ($1::uuid,'https://zammad.example.invalid','test','WORKING','fixture','search-'||$1,'storage-'||$1,
          'secret://tenants/'||$1||'/zammad/service','secret://tenants/'||$1||'/zammad/privacy') RETURNING id
      ), channel AS (
        INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name) VALUES($1,'SMS','SMS') RETURNING id
      ), adapter AS (
        INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
        SELECT $1,id,'custom','Fixture',$5::jsonb FROM channel RETURNING id,channel_type_id
      ), connection AS (
        INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
        SELECT $2::uuid,$1,channel_type_id,id,'Fixture','secret://synthetic/only','WORKING' FROM adapter RETURNING id,channel_type_id
      ), revision AS (
        INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot,configuration)
        SELECT $7,$1,id,1,'ACTIVE',now(),$5,'{"zammadHandoff":{"groupId":"8"}}' FROM connection
      ), conversation AS (
        INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
        SELECT $3::uuid,$1,id,channel_type_id,'chat' FROM connection RETURNING id,channel_type_id
      ), addresses AS (
        INSERT INTO messaging_participant_addresses(tenant_id,conversation_id,address_type,address_value,address_sha256)
        SELECT $1,id,'PHONE',phone,encode(digest(phone,'sha256'),'hex') FROM conversation,
          unnest(ARRAY[$6::text,'+12025550121']) phone RETURNING id,address_value
      ), source AS (
        INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,sender_address_id,
          recipient_addresses,message_type,text_content,sent_at)
        SELECT $4::uuid,$1,$3,'original','INBOUND',id,'[{"type":"PHONE","value":"+12025550121"}]','TEXT','Inbound',now()
          FROM addresses WHERE address_value=$6
      )
      INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
        channel_type_id,zammad_instance_id,zammad_ticket_id,zammad_group_id)
      SELECT $1,$2,c.id,c.channel_type_id,i.id,ticket,'8' FROM instance i,conversation c,unnest(ARRAY['23','24']) ticket`,
      [...ids, source, capabilities, peer, work.revisionId],
    );
    await admin.query(
      `UPDATE messaging_connections c SET active_revision_id=r.id,version=c.version+1
      FROM messaging_connection_revisions r WHERE c.id=$1 AND r.connection_id=c.id`,
      [connection],
    );
    assert.equal(await enqueueCanonicalZammadHandoff(admin, work), true);
    await admin.query(
      `UPDATE messaging_handoff_intents i SET attempt_id=gen_random_uuid(),customer_id='1',
      ticket_id=h.zammad_ticket_id,handoff_id=h.id,article_id='44',completed_at=now()
      FROM messaging_ticket_handoffs h WHERE h.tenant_id=i.tenant_id AND i.id=$1 AND h.zammad_ticket_id='23'`,
      [source],
    );
    return queue();
  });
  const pool = new Pool(config);
  const sends = [];
  const repository = new OutboxRepository(
    pool,
    async (scope, { client, job, route }) => {
      // A second checkout could not acquire the dispatcher's row lock NOWAIT.
      const verify = async (messageId) => {
        assert.equal(client.getTransactionStatus(), "T");
        assert.equal(messageId, job.id);
        assert.equal(route.messageId, job.id);
        assert.equal(route.sourceRecordId, source);
        assert.equal(route.sourceId, "original");
        const result = await client.query(
          `SELECT d.messaging_message_id FROM delivery_outbox d
          JOIN delivery_attempts a ON a.tenant_id=d.tenant_id AND a.delivery_id=d.id
          WHERE d.tenant_id=$1 AND d.id=$2 AND d.lease_id=$3 AND d.attempts=$4
            AND d.state='SENDING' AND a.attempt_number=$4 AND a.state='SENDING' AND a.finished_at IS NULL
          FOR UPDATE OF d NOWAIT`,
          [scope.tenantId, job.id, job.lease, job.attempts],
        );
        assert.equal(result.rowCount, 1);
        return result.rows[0].messaging_message_id;
      };
      return registry(async (m) => {
        const original = await verify(m.id);
        sends.push([
          scope.tenantId,
          scope.connectionId,
          m.recipients[0].value,
          m.id,
          original,
        ]);
        return { ...m, externalId: `accepted-${m.id}` };
      });
    },
  );
  const blocked = async () => {
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.equal(sends.length, 2);
  };
  try {
    assert.equal(await repository.drainCanonical(other), 0);
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.equal(await repository.drainCanonical(tenant), 0);
    const second = await inTenant(() => queue("original"));
    assert.equal(await repository.drainCanonical(tenant), 1);
    assert.deepEqual(sends, [
      [tenant, connection, peer, first, source],
      [tenant, connection, peer, second, "original"],
    ]);
    await inTenant(async () => {
      const article = await queue();
      await admin.query(
        "UPDATE delivery_outbox SET zammad_article_id='46' WHERE tenant_id=$1 AND id=$2",
        [tenant, article],
      );
    });
    await blocked();
    await inTenant(() => queue(source, "24", null)); // Same conversation, wrong ticket.
    await blocked();
    await inTenant(async () => {
      await admin.query(
        `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,sender_address_id,
          recipient_addresses,message_type,sent_at)
         SELECT tenant_id,conversation_id,id::text,direction,sender_address_id,recipient_addresses,message_type,sent_at
           FROM messaging_messages WHERE tenant_id=$1 AND id=$2`,
        [tenant, source],
      );
      await queue(source, "23", null); // Ambiguous UUID / provider ID.
    });
    await blocked();
    await inTenant(async () => {
      await queue("original");
      await admin.query(
        "UPDATE messaging_connections SET provider_connection_id='replacement',version=version+1 WHERE id=$1",
        [connection],
      );
    });
    await blocked();
    // The completed handoff still names the old connection at admission.
    await inTenant(() => queue("original", "23", null));
    await blocked();
    await inTenant(async () => {
      const { rows } = await admin.query(
        `SELECT a.state,count(*)::int AS n FROM delivery_attempts a JOIN delivery_outbox d
        ON d.tenant_id=a.tenant_id AND d.id=a.delivery_id
        WHERE d.tenant_id=$1 AND d.state=a.state AND a.finished_at IS NOT NULL GROUP BY a.state ORDER BY a.state`,
        [tenant],
      );
      assert.deepEqual(rows, [
        { state: "FAILED_TERMINAL", n: 5 },
        { state: "SENT", n: 2 },
      ]);
    });
  } finally {
    await pool.end();
  }
}
