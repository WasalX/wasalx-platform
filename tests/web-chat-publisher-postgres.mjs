import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createWebChatPublisher } from "../services/connector-worker/dist/services/connector-worker/src/web-chat-publisher.js";
import { scopedId } from "../services/connector-worker/dist/packages/connectors/src/web-chat/session.js";
import { webChatProvider } from "../services/connector-worker/dist/packages/connectors/src/web-chat/index.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyWebChatPublisher(admin, worker, otherTenant) {
  const tenantId = randomUUID(),
    connectionId = randomUUID(),
    revisionId = randomUUID();
  const channel = randomUUID(),
    adapter = randomUUID(),
    conversation = randomUUID(),
    instance = randomUUID();
  const sourceRecord = randomUUID(),
    unboundRecord = randomUUID(),
    invalidRecord = randomUUID();
  const session = randomUUID(),
    source = randomUUID();
  const visitor = { type: "EXTERNAL_ID", value: "verified:" + "b".repeat(64) };
  const sender = { type: "EXTERNAL_ID", value: connectionId };
  const scope = { tenantId, connectionId };
  const conversationId = scopedId(scope, "conversation", visitor.value);
  const text = "Reply • أهلاً";
  const asAdmin = (run) => withFixtureTenant(admin, tenantId, run);
  const asWorker = (run) => withFixtureTenant(worker, tenantId, run);
  const policy = {
    allowedOrigins: ["https://chat.example.invalid"],
    allowAnonymous: false,
  };
  const capabilities = webChatProvider().capabilities;
  // Exercise the ten-field snapshot still accepted by the outbox on upgrade.
  const snapshot = Object.fromEntries(
    [
      "text",
      "media",
      "location",
      "choices",
      "templates",
      "flows",
      "reactions",
      "groups",
      "direct",
      "customerServiceWindowSeconds",
    ].map((key) => [key, capabilities[key]]),
  );
  const contexts = new Map();

  async function enqueue(original = source, sourceRecordId = sourceRecord) {
    const id = randomUUID(),
      lease = randomUUID();
    const route = {
      sourceRecordId,
      sourceId: original === sourceRecord ? source : original,
    };
    contexts.set(id, { job: { id, lease, attempts: 1 }, route });
    await admin.query(
      `INSERT INTO delivery_outbox
        (tenant_id,id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,
         channel_type,messaging_connection_id,messaging_conversation_record_id,messaging_conversation_id,
         messaging_message_id,lease_id,lease_expires_at,attempts,request_sha256,messaging_capability_snapshot)
       VALUES ($1,$2,'23','45',$3,'text/plain',$4,'SENDING','WEB_CHAT',$5,$6,$7,$8,
               $9,clock_timestamp()+interval '5 minutes',1,repeat('a',64),$10)`,
      [
        tenantId,
        id,
        text,
        randomUUID(),
        connectionId,
        conversation,
        conversationId,
        original,
        lease,
        snapshot,
      ],
    );
    await admin.query(
      "INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state) VALUES($1,$2,1,'SENDING')",
      [tenantId, id],
    );
    return {
      id,
      externalId: id,
      conversationId,
      provider: "web-chat",
      direction: "OUTBOUND",
      type: "TEXT",
      sender,
      recipients: [visitor],
      text,
      sentAt: "2026-01-01T00:00:00.000Z",
    };
  }

  const { connectionVersion, first, second, unbound, invalid } = await asAdmin(
    async () => {
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Chat',$2,'ACTIVE')",
        [tenantId, "chat-" + tenantId],
      );
      await admin.query(
        `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,
         search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES ($1,$2::uuid,'https://zammad.example.invalid','test','WORKING','fixture',
         'search-'||$2,'storage-'||$2,'secret://tenants/'||$2||'/zammad/service','secret://tenants/'||$2||'/zammad/privacy')`,
        [instance, tenantId],
      );
      await admin.query(
        "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES($1,$2,'WEB_CHAT','Chat')",
        [channel, tenantId],
      );
      await admin.query(
        `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,$3,'web-chat','Chat',$4)`,
        [adapter, tenantId, channel, capabilities],
      );
      await admin.query(
        `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
       VALUES ($1,$2,$3,$4,'Chat',$5,'WORKING')`,
        [
          connectionId,
          tenantId,
          channel,
          adapter,
          webChatProvider().visitorKeyReference(scope),
        ],
      );
      await admin.query(
        `INSERT INTO messaging_connection_revisions
         (id,tenant_id,connection_id,revision_no,state,activated_at,configuration,capability_snapshot)
       VALUES ($1,$2,$3,1,'ACTIVE',now(),$4,$5)`,
        [revisionId, tenantId, connectionId, policy, capabilities],
      );
      const {
        rows: [{ version }],
      } = await admin.query(
        "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2 RETURNING version::text",
        [revisionId, connectionId],
      );
      await admin.query(
        `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
       VALUES ($1,$2,$3,$4,$5)`,
        [conversation, tenantId, connectionId, channel, conversationId],
      );
      await admin.query(
        `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
          channel_type_id,zammad_instance_id,zammad_ticket_id) VALUES($1,$2,$3,$4,$5,'23')`,
        [tenantId, connectionId, conversation, channel, instance],
      );
      const visitorId = randomUUID(),
        senderId = randomUUID();
      for (const [id, address] of [
        [visitorId, visitor],
        [senderId, sender],
      ]) {
        await admin.query(
          `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
         VALUES ($1,$2,$3,'EXTERNAL_ID',$4,encode(digest($4::text,'sha256'),'hex'))`,
          [id, tenantId, conversation, address.value],
        );
      }
      // Same verified visitor and origin. Only one of these sessions owns the source.
      for (const id of [session, randomUUID()]) {
        await admin.query(
          `INSERT INTO web_chat_sessions(id,tenant_id,connection_id,revision_id,connection_version,
           origin_hash,token_hash,visitor_address,issued_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,encode(digest($6::text,'sha256'),'hex'),encode(digest($7::text,'sha256'),'hex'),
                 $8,now()-interval '1 minute',now()+interval '20 minutes')`,
          [
            id,
            tenantId,
            connectionId,
            revisionId,
            version,
            policy.allowedOrigins[0],
            randomUUID(),
            visitor.value,
          ],
        );
      }
      for (const [id, record, content] of [
        [source, sourceRecord, { webChat: { sessionId: session } }],
        ["unbound", unboundRecord, {}],
        ["invalid", invalidRecord, { webChat: { sessionId: "invalid" } }],
      ]) {
        await admin.query(
          `INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,
            sender_address_id,recipient_addresses,message_type,sent_at,content,retention_expires_at)
         VALUES ($7,$1,$2,$3,'INBOUND',$4,$5,'TEXT',now(),$6,now()+interval '10 minutes')`,
          [
            tenantId,
            conversation,
            id,
            visitorId,
            JSON.stringify([sender]),
            content,
            record,
          ],
        );
      }
      // Simulate an earlier commit from a clock ahead of ours. It has no public marker.
      await admin.query(
        `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,
          sender_address_id,recipient_addresses,message_type,sent_at)
       VALUES ($1,$2,'previous','OUTBOUND',$3,$4,'TEXT',now()+interval '1 minute')`,
        [tenantId, conversation, senderId, JSON.stringify([visitor])],
      );
      return {
        connectionVersion: version,
        first: await enqueue(),
        second: await enqueue(sourceRecord),
        unbound: await enqueue("unbound", unboundRecord),
        invalid: await enqueue("invalid", invalidRecord),
      };
    },
  );

  const binding = {
    ...scope,
    revisionId,
    connectionVersion,
    signal: new AbortController().signal,
  };
  const publish = (reply, patch = {}, context = contexts.get(reply.id)) =>
    createWebChatPublisher(
      { ...binding, ...patch },
      { client: worker, ...context },
    )(scope, reply);
  const replies = () =>
    asAdmin(
      async () =>
        (
          await admin.query(
            `SELECT m.external_message_id,m.text_content,m.content,m.recipient_addresses,
            m.sent_at>lag(m.sent_at,1,prev.sent_at) OVER (ORDER BY m.sent_at,m.id) AS advances,
            m.retention_expires_at=src.retention_expires_at AS bounded
       FROM messaging_messages m
       JOIN messaging_messages src ON src.conversation_id=m.conversation_id AND src.external_message_id=$2
       JOIN messaging_messages prev ON prev.conversation_id=m.conversation_id AND prev.external_message_id='previous'
      WHERE m.tenant_id=$1 AND m.direction='OUTBOUND' AND m.external_message_id<>'previous'
      ORDER BY m.sent_at,m.id`,
            [tenantId, source],
          )
        ).rows,
    );

  const lockSession = () =>
    worker.query(
      "SELECT id FROM app.lock_web_chat_reply_session($1,$2,$3,$4,$5,clock_timestamp())",
      [session, connectionId, revisionId, connectionVersion, visitor.value],
    );
  assert.deepEqual((await asWorker(lockSession)).rows, [{ id: session }]);
  assert.deepEqual(
    (await withFixtureTenant(worker, otherTenant, lockSession)).rows,
    [],
  );
  await assert.rejects(
    withFixtureTenant(worker, otherTenant, () => publish(first)),
    /unavailable/,
  );
  await asWorker(async () => {
    for (const patch of [
      { revisionId: randomUUID() },
      { connectionVersion: "999" },
    ])
      await assert.rejects(publish(first, patch), /unavailable/);
    const { job, route } = contexts.get(first.id);
    for (const context of [
      { job: { ...job, lease: randomUUID() }, route },
      { job: { ...job, attempts: 2 }, route },
      { job, route: { ...route, sourceRecordId: unboundRecord } },
      { job, route: { ...route, sourceId: "unbound" } },
      { job, route: contexts.get(unbound.id).route },
    ])
      await assert.rejects(publish(first, {}, context), /unavailable/);
    await assert.rejects(publish(unbound), /unavailable/);
    await assert.rejects(publish(invalid), /unavailable/);
    await assert.rejects(
      publish({ ...first, replyToExternalId: "other" }),
      /unavailable/,
    );
  });
  await asAdmin(async () => {
    await admin.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify([tenantId, connectionId, conversationId]),
    ]);
    await assert.rejects(
      asWorker(() => publish(first)),
      (error) => error.retryable === true,
    );
  });
  await asAdmin(async () => {
    await admin.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "privacy:" + tenantId,
    ]);
    await assert.rejects(
      asWorker(() => publish(first)),
      /unavailable/,
    );
  });
  const expected = scopedId(scope, "reply", first.id);
  await assert.rejects(
    asWorker(async () => {
      assert.equal(await publish(first), expected);
      assert.deepEqual(await replies(), []);
      // Revocation needs this row lock until the attempt settles.
      await assert.rejects(
        asAdmin(() =>
          admin.query(
            "SELECT id FROM web_chat_sessions WHERE id=$1 FOR UPDATE NOWAIT",
            [session],
          ),
        ),
        { code: "55P03" },
      );
      throw new Error("lost attempt");
    }),
    /lost attempt/,
  );
  assert.deepEqual(await replies(), []);
  assert.equal(await asWorker(() => publish(first)), expected);
  assert.equal(await asWorker(() => publish(first)), expected);
  const next = await asWorker(() => publish(second));
  assert.deepEqual(
    await replies(),
    [expected, next].map((external_message_id) => ({
      external_message_id,
      text_content: text,
      recipient_addresses: [visitor],
      content: { webChat: { sessionId: session, visibility: "PUBLIC" } },
      advances: true,
      bounded: true,
    })),
  );

  // Never recreate or acknowledge a reply after its retention cutoff.
  await asAdmin(() =>
    admin.query(
      `UPDATE messaging_messages SET retention_expires_at=now()-interval '1 second'
      WHERE tenant_id=$1 AND external_message_id=$2`,
      [tenantId, expected],
    ),
  );
  await assert.rejects(
    asWorker(() => publish(first)),
    /unavailable/,
  );
  assert.equal(await asWorker(() => publish(second)), next);

  const third = await asAdmin(() => enqueue());
  await asAdmin(() =>
    admin.query(
      "UPDATE web_chat_sessions SET revoked_at=clock_timestamp() WHERE id=$1",
      [session],
    ),
  );
  await assert.rejects(
    asWorker(() => publish(third)),
    /unavailable/,
  );
  await assert.rejects(
    asWorker(() => publish(first)),
    /unavailable/,
  );
  await assert.rejects(
    asWorker(() => publish(second)),
    /unavailable/,
  );
  assert.equal((await replies()).length, 2);
}
