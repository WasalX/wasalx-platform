import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { ChannelCapabilitiesSchema } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import {
  enqueueCanonicalZammadHandoff, handoffCanonicalMessage,
} from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { directText, syntheticZammad } from "./support/canonical-zammad.mjs";

export async function verifyCanonicalHandoff(admin,worker,workerConfig,otherTenant) {
  const tenantId = randomUUID(), channel = randomUUID(), adapter = randomUUID();
  const conversationId = randomUUID(), sender = randomUUID(), instance = randomUUID();
  const revisionId = randomUUID(), connectionId = randomUUID();
  const work = {tenantId,connectionId,revisionId,conversationId,messageId:randomUUID()};
  const capabilities = ChannelCapabilitiesSchema.parse(directText);
  const insert = (id,external,content={},redacted=false) => admin.query(
    `INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,
      sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,redacted_at)
     VALUES ($1,$2,$3,$4,'INBOUND',$5,'[{"type":"EXTERNAL_ID","value":"business"}]','TEXT',
       CASE WHEN $7 THEN NULL ELSE 'Synthetic body' END,$6,now(),CASE WHEN $7 THEN now() END)`,
    [id,tenantId,conversationId,external,sender,content,redacted],
  );
  const second = randomUUID(), redacted = randomUUID(), comment = randomUUID();
  await withFixtureTenant(admin,tenantId,async () => {
    await admin.query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic handoff',$2,'ACTIVE')",
      [tenantId,"handoff-"+tenantId]);
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,
         storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES ($1,$2,'https://zammad.example.invalid','test','WORKING','fixture','fixture','fixture',$3,$4)`,
      [instance,tenantId,`secret://tenants/${tenantId}/zammad/service`,`secret://tenants/${tenantId}/zammad/privacy`],
    );
    await admin.query(
      "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES($1,$2,'CHAT','Chat')",
      [channel,tenantId]);
    await admin.query(
      `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,$3,'synthetic','Gateway',$4)`,[adapter,tenantId,channel,capabilities]);
    await admin.query(
      `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
       VALUES ($1,$2,$3,$4,'Fixture','secret://synthetic/chat','WORKING')`,[connectionId,tenantId,channel,adapter]);
    await admin.query(
      `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,
        capability_snapshot,configuration)
       VALUES ($1,$2,$3,1,'ACTIVE',now(),$4,'{"zammadHandoff":{"groupId":"8"}}')`,
      [revisionId,tenantId,connectionId,capabilities]);
    await admin.query("UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
      [revisionId,connectionId]);
    await admin.query(
      `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
       VALUES ($1,$2,$3,$4,'external-chat')`,[conversationId,tenantId,connectionId,channel]);
    await admin.query(
      `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
       VALUES ($1,$2,$3,'EXTERNAL_ID','synthetic-sender',encode(digest('synthetic-sender','sha256'),'hex'))`,
      [sender,tenantId,conversationId]);
    await insert(work.messageId,"external-one");
    await insert(second,"external-two");
    await insert(redacted,"external-redacted",{redacted:true},true);
    await insert(comment,"external-comment",{commentId:"public"});
  });
  const pool = new Pool(workerConfig);
  const server = syntheticZammad(tenantId);
  const send = (input=work) => handoffCanonicalMessage({...server,pool},input);
  const enqueue = (input=work) => withFixtureTenant(worker,input.tenantId,
    () => enqueueCanonicalZammadHandoff(worker,input));
  try {
    for (const overrides of [{tenantId:otherTenant},{conversationId:randomUUID()},
      {revisionId:randomUUID()},{connectionId:randomUUID()},{messageId:redacted},{messageId:comment}]) {
      assert.equal(await enqueue({...work,...overrides}),false);
    }
    await assert.rejects(withFixtureTenant(worker,tenantId,async () => {
      assert.equal(await enqueueCanonicalZammadHandoff(worker,work),true);
      throw new Error("Roll back automation");
    }),/Roll back automation/);
    await assert.rejects(send(),/unavailable/);
    assert.equal(await enqueue(),true);
    assert.equal(await enqueue(),false);
    assert.deepEqual(server.writes,[]);
    server.lose = "tickets";
    await assert.rejects(send(),/network/);
    const first = {ticketId:"47",articleId:"61"};
    assert.deepEqual(await send(),first);
    const next = {...work,messageId:second};
    assert.equal(await enqueue(next),true);
    assert.deepEqual(await send(next),{ticketId:"47",articleId:"62"});
    assert.deepEqual(await send(),first);
    assert.equal(server.tickets[0].wasalx_message_id,"external-two");
    await withFixtureTenant(worker,otherTenant,async () => {
      for (const table of ["messaging_ticket_handoffs","messaging_handoff_intents"])
        assert.equal((await worker.query(`SELECT FROM ${table} WHERE tenant_id=$1`,[tenantId])).rowCount,0);
    });
    await withFixtureTenant(admin,tenantId,async () => {
      const bindings = await admin.query(
        `SELECT messaging_connection_id,messaging_conversation_id,channel_type_id,zammad_instance_id,
           zammad_ticket_id,zammad_group_id,state FROM messaging_ticket_handoffs WHERE tenant_id=$1`,[tenantId]);
      assert.deepEqual(bindings.rows,[{messaging_connection_id:connectionId,messaging_conversation_id:conversationId,
        channel_type_id:channel,zammad_instance_id:instance,zammad_ticket_id:"47",zammad_group_id:"8",state:"OPEN"}]);
      const audit = await admin.query(
        `SELECT new_value,previous_value FROM audit_events WHERE tenant_id=$1
           AND target_type IN ('messaging_ticket_handoffs','messaging_handoff_intents')`,[tenantId]);
      assert.equal(audit.rowCount,7);
      assert.doesNotMatch(JSON.stringify(audit.rows),/external-|synthetic-sender|Synthetic body|secret:|token/);
      await admin.query("UPDATE messaging_messages SET retention_expires_at='-infinity' WHERE id=$1",[second]);
      await admin.query(
        `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
          channel_type_id,zammad_instance_id,zammad_ticket_id,zammad_group_id)
         VALUES($1,$2,$3,$4,$5,'48','8')`,[tenantId,connectionId,conversationId,channel,instance]);
    });
    await assert.rejects(send(next),/unavailable/);
    await assert.rejects(send(),/unavailable/);
    assert.deepEqual(server.writes,["users","tickets","ticket_articles","tickets/47"]);
  } finally {
    await pool.end();
  }
}
