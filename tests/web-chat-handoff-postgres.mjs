import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createWebChatSessionStore } from "../services/control-api/dist/web-chat-session-store.js";
import { createWebChatAdapter } from "../services/connector-worker/dist/packages/connectors/src/web-chat/index.js";
import * as handoff from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { syntheticZammad } from "./support/canonical-zammad.mjs";

export async function verifyWebChatHandoff({
  admin,
  db,
  worker,
  workerConfig,
  origin,
  otherTenantId,
  binding,
}) {
  const { tenantId, connectionId, revisionId } = binding;
  const scope = { tenantId, connectionId, revisionId };
  const store = createWebChatSessionStore(db, binding);
  const clock = await admin.query(
    "SELECT floor(extract(epoch FROM clock_timestamp()))::int AS epoch",
  );
  const adapter = createWebChatAdapter({
    tenantId,
    connectionId,
    ...store,
    configuration: { allowedOrigins: [origin], allowAnonymous: true },
    now: () => clock.rows[0].epoch * 1000,
  });
  const headers = new Headers({ origin });
  const { token } = await adapter.openSession({}, headers);
  headers.set("authorization", "Bearer " + token);
  const [{ message }] = await adapter.normalizeWebhookEvents(
    { messageId: "first", text: "Synthetic web chat" },
    headers,
  );
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const conversationId = randomUUID();
  const sender = randomUUID();
  const recipient = randomUUID();
  const root = `secret://tenants/${tenantId}/zammad`;
  const setup = (run) => withFixtureTenant(admin, tenantId, run);
  const sessionId = await setup(async () => {
    await admin.query(
      `INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,search_namespace,
        storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES ($1,'https://zammad.example.invalid','test','WORKING','fixture','fixture','fixture',$2,$3)`,
      [tenantId, root + "/service", root + "/privacy"],
    );
    await admin.query(
      `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
       SELECT $1,tenant_id,id,channel_type_id,$4 FROM messaging_connections WHERE tenant_id=$2 AND id=$3`,
      [conversationId, tenantId, connectionId, message.conversationId],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
       VALUES ($1,$2,$3,$4,$5,encode(digest($5::text,'sha256'),'hex')),
              ($6,$2,$3,'EXTERNAL_ID',$7,encode(digest($7::text,'sha256'),'hex'))`,
      [
        sender,
        tenantId,
        conversationId,
        message.sender.type,
        message.sender.value,
        recipient,
        message.recipients[0].value,
      ],
    );
    const session = await admin.query(
      "SELECT id FROM web_chat_sessions WHERE tenant_id=$1 AND connection_id=$2 AND token_hash=$3",
      [tenantId, connectionId, tokenHash],
    );
    return session.rows[0].id;
  });

  // Project the normalized adapter evidence and only the server-selected session UUID.
  const marker = { webChat: { sessionId } };
  const persist = async ({
    content = marker,
    direction = message.direction,
    type = message.type,
    recipients = message.recipients,
    external = createHash("sha256").update(randomUUID()).digest("hex"),
  } = {}) => {
    const messageId = randomUUID();
    await db.withTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,
        sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,transaction_timestamp())`,
        [
          messageId,
          tenantId,
          conversationId,
          external,
          direction,
          sender,
          JSON.stringify(recipients),
          type,
          message.text,
          content,
          message.sentAt,
        ],
      ),
    );
    return { ...scope, conversationId, messageId };
  };
  const enqueue = (work) =>
    withFixtureTenant(worker, work.tenantId, () =>
      handoff.enqueueCanonicalZammadHandoff(worker, work),
    );
  for (const invalid of [
    { content: {} },
    { content: { webChat: { sessionId: randomUUID() } } },
    { content: { webChat: { sessionId, visibility: "PUBLIC" } } },
    { content: { ...marker, threadExternalId: "thread" } },
    { content: { ...marker, commentId: "public" } },
    { content: { ...marker, mediaAttachments: [] } },
    { type: "MEDIA" },
    { direction: "OUTBOUND" },
    { recipients: [message.sender] },
    { recipients: [...message.recipients, message.sender] },
  ]) {
    assert.equal(await enqueue(await persist(invalid)), false);
  }
  const work = await persist({ external: message.externalId });
  for (const mismatch of [
    { tenantId: otherTenantId },
    { revisionId: randomUUID() },
    { connectionId: randomUUID() },
    { conversationId: randomUUID() },
  ])
    assert.equal(await enqueue({ ...work, ...mismatch }), false);
  // Change one piece of otherwise valid evidence at a time. Roll back the
  // synthetic change and any accidental intent before the positive control.
  await setup(async () => {
    for (const [sql, id] of [
      [
        "UPDATE messaging_participant_addresses SET retention_expires_at=now() WHERE id=$1",
        recipient,
      ],
      [
        "UPDATE web_chat_sessions SET origin_hash=repeat('1',64) WHERE id=$1",
        sessionId,
      ],
      [
        "UPDATE web_chat_sessions SET visitor_address='verified:'||repeat('0',64) WHERE id=$1",
        sessionId,
      ],
      [
        "UPDATE web_chat_sessions SET connection_version=connection_version+1 WHERE id=$1",
        sessionId,
      ],
      [
        "UPDATE web_chat_sessions SET issued_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE id=$1",
        sessionId,
      ],
      [
        `INSERT INTO privacy_jobs(tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key)
         VALUES ($1::uuid,'DELETE','TENANT',$1::text,'DELETE_TICKETS',gen_random_uuid()::text)`,
        tenantId,
      ],
      [
        "UPDATE messaging_messages SET retention_expires_at=now() WHERE id=$1",
        work.messageId,
      ],
    ]) {
      await admin.query("SAVEPOINT valid_source");
      assert.equal((await admin.query(sql, [id])).rowCount, 1);
      await admin.query("SET LOCAL ROLE wasalx_connector_worker");
      assert.equal(
        await handoff.enqueueCanonicalZammadHandoff(admin, work),
        false,
      );
      await admin.query("ROLLBACK TO SAVEPOINT valid_source");
    }
  });
  await withFixtureTenant(worker, otherTenantId, async () => {
    const hidden = await worker.query(
      "SELECT * FROM app.lock_web_chat_handoff($1,$2)",
      [work.messageId, sessionId],
    );
    assert.equal(hidden.rowCount, 0);
  });
  await withFixtureTenant(worker, tenantId, async () => {
    assert.equal(
      await handoff.enqueueCanonicalZammadHandoff(worker, work),
      true,
    );
    await assert.rejects(
      setup(() =>
        admin.query(
          "SELECT id FROM web_chat_sessions WHERE id=$1 FOR UPDATE NOWAIT",
          [sessionId],
        ),
      ),
      { code: "55P03" },
    );
  });
  assert.equal(await enqueue(work), false);
  const pool = new Pool(workerConfig);
  const server = syntheticZammad(tenantId);
  const send = (input) =>
    handoff.handoffCanonicalMessage({ ...server, pool }, input);
  try {
    const unqueued = await persist();
    await assert.rejects(send(unqueued), /unavailable/);
    assert.equal(server.requests, 0);
    const receipt = { ticketId: "47", articleId: "61" };
    assert.deepEqual(await send(work), receipt);
    assert.deepEqual(await send(work), receipt);
    assert.equal(
      server.tickets[0].wasalx_conversation_id,
      message.conversationId,
    );
    assert.equal(server.articles[0].body, message.text);
    for (const value of [sessionId, tokenHash, token, message.sender.value])
      assert.ok(
        !JSON.stringify([server.tickets, server.articles]).includes(value),
      );
    assert.equal(await enqueue(unqueued), true);
    const requests = server.requests;
    assert.equal(
      await store.revokeSession({ tenantId, connectionId, origin, tokenHash }),
      true,
    );
    await assert.rejects(send(unqueued), /unavailable/);
    await assert.rejects(send(work), /unavailable/);
    assert.equal(await enqueue(await persist()), false);
    assert.equal(server.requests, requests);
    assert.deepEqual(server.writes, ["users", "tickets"]);
  } finally {
    await pool.end();
  }
}
