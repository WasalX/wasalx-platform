import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { ChannelCapabilitiesSchema } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import * as handoff from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import * as mock from "./support/canonical-zammad.mjs";

export async function verifyCanonicalHandoff(
  admin,
  worker,
  workerConfig,
  otherTenant,
) {
  const work = mock.newWork();
  const { tenantId, connectionId, revisionId, conversationId } = work;
  const [channel, adapter, sender, instance] = Array.from({ length: 4 }, () =>
    randomUUID(),
  );
  const capabilities = ChannelCapabilitiesSchema.parse(mock.directText);
  const insert = (id, external, content = {}, redacted = false) =>
    admin.query(
      `INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,
      sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,redacted_at)
     VALUES ($1,$2,$3,$4,'INBOUND',$5,'[{"type":"EXTERNAL_ID","value":"business"}]','TEXT',
       CASE WHEN $7 THEN NULL ELSE 'Synthetic body' END,$6,now(),CASE WHEN $7 THEN now() END)`,
      [id, tenantId, conversationId, external, sender, content, redacted],
    );
  const second = randomUUID(),
    redacted = randomUUID(),
    comment = randomUUID();
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic handoff',$2,'ACTIVE')",
      [tenantId, "handoff-" + tenantId],
    );
    const root = `secret://tenants/${tenantId}/zammad`;
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,
         storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES ($1,$2,'https://zammad.example.invalid','test','WORKING','fixture','fixture','fixture',$3,$4)`,
      [instance, tenantId, `${root}/service`, `${root}/privacy`],
    );
    await admin.query(
      "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES($1,$2,'CHAT','Chat')",
      [channel, tenantId],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,$3,'synthetic','Gateway',$4)`,
      [adapter, tenantId, channel, capabilities],
    );
    await admin.query(
      `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
       VALUES ($1,$2,$3,$4,'Fixture','secret://synthetic/chat','WORKING')`,
      [connectionId, tenantId, channel, adapter],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,
        capability_snapshot,configuration)
       VALUES ($1,$2,$3,1,'ACTIVE',now(),$4,'{"zammadHandoff":{"groupId":"8"}}')`,
      [revisionId, tenantId, connectionId, capabilities],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
      [revisionId, connectionId],
    );
    await admin.query(
      `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
       VALUES ($1,$2,$3,$4,'external-chat')`,
      [conversationId, tenantId, connectionId, channel],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
       VALUES ($1,$2,$3,'EXTERNAL_ID','synthetic-sender',encode(digest('synthetic-sender','sha256'),'hex'))`,
      [sender, tenantId, conversationId],
    );
    await insert(work.messageId, "external-one");
    await insert(second, "external-two");
    await insert(redacted, "external-redacted", { redacted: true }, true);
    await insert(comment, "external-comment", { commentId: "public" });
  });
  const pool = new Pool(workerConfig);
  const server = mock.syntheticZammad(tenantId);
  const send = (input = work) =>
    handoff.handoffCanonicalMessage({ ...server, pool }, input);
  const enqueue = (input = work) =>
    withFixtureTenant(worker, input.tenantId, () =>
      handoff.enqueueCanonicalZammadHandoff(worker, input),
    );
  try {
    for (const overrides of [
      { tenantId: otherTenant },
      { conversationId: randomUUID() },
      { revisionId: randomUUID() },
      { connectionId: randomUUID() },
      { messageId: redacted },
      { messageId: comment },
    ]) {
      assert.equal(await enqueue({ ...work, ...overrides }), false);
    }
    await assert.rejects(
      withFixtureTenant(worker, tenantId, async () => {
        assert.equal(
          await handoff.enqueueCanonicalZammadHandoff(worker, work),
          true,
        );
        throw new Error("Roll back automation");
      }),
      /Roll back automation/,
    );
    await assert.rejects(send(), /unavailable/);
    assert.equal(await enqueue(), true);
    assert.equal(await enqueue(), false);
    assert.deepEqual(server.writes, []);
    server.lose = "tickets";
    await assert.rejects(send(), /network/);
    const first = { ticketId: "47", articleId: "61" };
    assert.deepEqual(await send(), first);
    const next = { ...work, messageId: second };
    assert.equal(await enqueue(next), true);
    assert.deepEqual(await send(next), { ticketId: "47", articleId: "62" });
    assert.deepEqual(await send(), first);
    assert.equal(server.tickets[0].wasalx_message_id, "external-two");
    await withFixtureTenant(worker, otherTenant, async () => {
      const hidden = await worker.query(
        `SELECT FROM messaging_ticket_handoffs WHERE tenant_id=$1
         UNION ALL SELECT FROM messaging_handoff_intents WHERE tenant_id=$1`,
        [tenantId],
      );
      assert.equal(hidden.rowCount, 0);
    });
    await withFixtureTenant(admin, tenantId, async () => {
      const bindings = await admin.query(
        `SELECT messaging_connection_id=$2 AND messaging_conversation_id=$3 AND channel_type_id=$4
           AND zammad_instance_id=$5 AND zammad_ticket_id='47' AND zammad_group_id='8' AND state='OPEN' AS valid
         FROM messaging_ticket_handoffs WHERE tenant_id=$1`,
        [tenantId, connectionId, conversationId, channel, instance],
      );
      assert.deepEqual(bindings.rows, [{ valid: true }]);
      const audit = await admin.query(
        `SELECT new_value,previous_value FROM audit_events WHERE tenant_id=$1
           AND target_type IN ('messaging_ticket_handoffs','messaging_handoff_intents')`,
        [tenantId],
      );
      assert.equal(audit.rowCount, 7);
      assert.doesNotMatch(
        JSON.stringify(audit.rows),
        /external-|synthetic-sender|Synthetic body|secret:|token/,
      );
      await admin.query(
        "UPDATE messaging_messages SET retention_expires_at='-infinity' WHERE id=$1",
        [second],
      );
      await admin.query(
        `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
          channel_type_id,zammad_instance_id,zammad_ticket_id,zammad_group_id)
         VALUES($1,$2,$3,$4,$5,'48','8')`,
        [tenantId, connectionId, conversationId, channel, instance],
      );
    });
    await assert.rejects(send(next), /unavailable/);
    await assert.rejects(send(), /unavailable/);
    assert.deepEqual(server.writes, mock.expectedWrites);
  } finally {
    await pool.end();
  }
}
