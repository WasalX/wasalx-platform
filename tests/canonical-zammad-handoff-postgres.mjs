import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { Pool } from "pg";
import * as handoff from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import * as mock from "./support/canonical-zammad.mjs";

export async function verifyCanonicalHandoff(admin, worker, config, other) {
  const work = mock.newWork();
  const { tenantId, connectionId, revisionId, conversationId } = work;
  const [channel, sender, instance, second, redacted, comment, stale] =
    Array.from({ length: 7 }, () => id());
  const phone = "+12025550124";
  const setup = (run) => withFixtureTenant(admin, tenantId, run);
  const sql = (parts, ...params) =>
    admin.query(
      parts.reduce((text, part, i) => text + "$" + i + part),
      params,
    );
  const expire = (message, date = "-infinity") =>
    setup(
      () =>
        sql`UPDATE messaging_messages SET retention_expires_at=${date} WHERE id=${message}`,
    );
  const setSender = (value) =>
    setup(
      () =>
        sql`UPDATE messaging_participant_addresses SET address_value=${value},
      address_sha256=encode(digest(${value}::text,'sha256'),'hex') WHERE id=${sender}`,
    );
  await setup(async () => {
    await sql`INSERT INTO tenants(id,name,slug,state) VALUES(${tenantId},'Synthetic handoff',${"handoff-" + tenantId},'ACTIVE')`;
    const root = `secret://tenants/${tenantId}/zammad`;
    await sql`INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,
      storage_prefix,service_secret_reference,privacy_secret_reference)
      VALUES (${instance},${tenantId},'https://zammad.example.invalid','test','WORKING','fixture','fixture','fixture',
        ${root + "/service"},${root + "/privacy"})`;
    const capabilities = mock.directText;
    await sql`INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
      VALUES(${channel},${tenantId},'SMS','SMS')`;
    const adapter = id();
    await sql`INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
      VALUES (${adapter},${tenantId},${channel},'synthetic','Gateway',${capabilities})`;
    await sql`INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
      VALUES (${connectionId},${tenantId},${channel},${adapter},'Fixture','secret://synthetic/sms','WORKING')`;
    await sql`INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,
      capability_snapshot,configuration)
      VALUES (${revisionId},${tenantId},${connectionId},1,'ACTIVE',now(),${capabilities},'{"zammadHandoff":{"groupId":"8"}}')`;
    await sql`UPDATE messaging_connections SET active_revision_id=${revisionId},version=version+1 WHERE id=${connectionId}`;
    await sql`INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
      VALUES (${conversationId},${tenantId},${connectionId},${channel},'external-chat')`;
    await sql`INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
      VALUES (${sender},${tenantId},${conversationId},'PHONE',${phone},encode(digest(${phone}::text,'sha256'),'hex'))`;
    await sql`INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,
      sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,redacted_at)
      SELECT m,${tenantId},${conversationId},'external-'||suffix,'INBOUND',${sender},'[{"type":"EXTERNAL_ID","value":"business"}]','TEXT',
        CASE WHEN suffix<>'redacted' THEN 'Synthetic body' END,
        CASE suffix WHEN 'redacted' THEN '{"redacted":true}' WHEN 'comment' THEN '{"commentId":"public"}' ELSE '{}' END::jsonb,
        now(),CASE WHEN suffix='redacted' THEN now() END
      FROM (VALUES (${work.messageId}::uuid,'one'),(${second}::uuid,'two'),(${redacted}::uuid,'redacted'),
        (${comment}::uuid,'comment'),(${stale}::uuid,'stale')) AS cases(m,suffix)`;
  });
  const pool = new Pool(config);
  const server = mock.syntheticZammad(tenantId);
  const send = (input = work) =>
    handoff.handoffCanonicalMessage({ ...server, pool }, input);
  const admit = (input) => handoff.enqueueCanonicalZammadHandoff(worker, input);
  const enqueue = (input = work) =>
    withFixtureTenant(worker, input.tenantId, () => admit(input));
  try {
    for (const overrides of [
      { tenantId: other },
      { conversationId: id() },
      { revisionId: id() },
      { connectionId: id() },
      { messageId: redacted },
      { messageId: comment },
    ]) {
      assert.equal(await enqueue({ ...work, ...overrides }), false);
    }
    await assert.rejects(
      withFixtureTenant(worker, tenantId, async () => {
        assert.equal(await admit(work), true);
        throw new Error("Roll back automation");
      }),
      /Roll back automation/,
    );
    await assert.rejects(send(), /unavailable/);
    const expired = { ...work, messageId: stale };
    assert.equal(await enqueue(expired), true);
    await setup(
      () =>
        sql`UPDATE messaging_connections SET version=version+1 WHERE id=${connectionId}`,
    );
    await assert.rejects(send(expired), /unavailable/);
    await expire(stale);
    assert.equal(await enqueue(), true);
    assert.equal(await enqueue(), false);
    await setSender("+12025550125");
    await assert.rejects(send(), /unavailable/);
    await setSender(phone);
    assert.equal(server.requests, 0);
    assert.deepEqual(server.writes, []);
    server.lose = "tickets";
    await assert.rejects(send(), /network/);
    await expire(stale, null);

    const next = { ...work, messageId: second };
    assert.equal(await enqueue(next), true);
    await expire(work.messageId);
    await assert.rejects(send(next), /unavailable/);
    await expire(work.messageId, null);
    const first = { ticketId: "47", articleId: "61" };
    assert.deepEqual(await send(), first);
    await assert.rejects(send(expired), /unavailable/);
    await setup(async () => {
      const job = id();
      await sql`INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key)
        VALUES (${job},${tenantId},'EXPORT','TENANT',${tenantId},'EXPORT_ONLY',${job})`;
      await sql`INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256,state,completed_at)
        SELECT ${tenantId},${job},kind,target,encode(digest(target,'sha256'),'hex'),'COMPLETE',now()
          FROM (VALUES ('ZAMMAD_USER','22'),('ZAMMAD_TICKET','47'),('MESSAGING_MESSAGE',${second}::text)) t(kind,target)`;
      await sql`UPDATE privacy_jobs SET stage='DONE',state='SUCCEEDED',completed_at=now() WHERE id=${job}`;
    });
    assert.deepEqual(await send(next), { ticketId: "47", articleId: "62" });
    assert.deepEqual(await send(), first);
    assert.equal(server.tickets[0].wasalx_message_id, "external-two");
    await withFixtureTenant(worker, other, async () => {
      const hidden = await worker.query(
        `SELECT FROM messaging_ticket_handoffs WHERE tenant_id=$1
         UNION ALL SELECT FROM messaging_handoff_intents WHERE tenant_id=$1`,
        [tenantId],
      );
      assert.equal(hidden.rowCount, 0);
    });
    await setup(async () => {
      const bindings =
        await sql`SELECT messaging_connection_id=${connectionId} AND messaging_conversation_id=${conversationId}
        AND channel_type_id=${channel} AND zammad_instance_id=${instance} AND zammad_ticket_id='47'
        AND zammad_group_id='8' AND state='OPEN' AS valid FROM messaging_ticket_handoffs WHERE tenant_id=${tenantId}`;
      assert.deepEqual(bindings.rows, [{ valid: true }]);
      const audit =
        await sql`SELECT new_value,previous_value FROM audit_events WHERE tenant_id=${tenantId}
           AND target_type IN ('messaging_ticket_handoffs','messaging_handoff_intents')`;
      assert.equal(audit.rowCount, 9);
      assert.doesNotMatch(
        JSON.stringify(audit.rows),
        /external-|1202555012|Synthetic body|secret:|token/,
      );
    });
    await expire(second);
    await assert.rejects(send(next), /unavailable/);
    await setup(
      () => sql`INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
        channel_type_id,zammad_instance_id,zammad_ticket_id,zammad_group_id)
        VALUES(${tenantId},${connectionId},${conversationId},${channel},${instance},'48','8')`,
    );
    await assert.rejects(send(), /unavailable/);
    await setup(async () => {
      await sql`DELETE FROM messaging_ticket_handoffs WHERE tenant_id=${tenantId} AND zammad_ticket_id='48'`;
      await sql`SELECT app.record_sms_opt_out(${tenantId},${connectionId},${phone},true,now(),${id()})`;
    });
    await assert.rejects(send(), /unavailable/);
    assert.deepEqual(server.writes, mock.expectedWrites);
  } finally {
    await pool.end();
  }
}
