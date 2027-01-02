import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createWebChatAdapter } from "../services/control-api/dist/adapters/connectors/src/web-chat/index.js";
import { resolveWebChatBinding } from "../services/control-api/dist/web-chat-binding.js";
import { createWebChatSessionStore } from "../services/control-api/dist/web-chat-session-store.js";
import { webChatEventReader } from "../services/control-api/dist/web-chat-events.controller.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");

// Use a fresh tenant from the webChatSessions scenario, with the same real
// resolver, RLS role, session store and connector that the HTTP controller uses.
export async function verifyWebChatEvents(admin, db, scope, origin) {
  const { tenantId, connectionId, revisionId } = scope;
  const widget = randomUUID();
  await admin.query(
    `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
     VALUES ($1,$2,$3,'web-chat')`,
    [tenantId, connectionId, hash(widget)],
  );
  const binding = await resolveWebChatBinding(db, widget, origin);
  const store = createWebChatSessionStore(db, {
    ...scope,
    route: binding.route,
  });
  const adapter = createWebChatAdapter({
    tenantId,
    connectionId,
    configuration: binding.configuration,
    ...store,
    signingKeyFor: assert.fail,
    resolveMedia: assert.fail,
    publish: assert.fail,
  });
  const { issued } = (
    await admin.query(
      "SELECT floor(extract(epoch FROM clock_timestamp()))::int AS issued",
    )
  ).rows[0];
  const visitorAddress = "verified:" + hash("synthetic");
  async function subscription() {
    const token = hash(randomUUID());
    const key = { tenantId, connectionId, origin, tokenHash: hash(token) };
    assert.equal(
      await store.createSession(
        { ...key, visitorAddress, issuedAt: issued, expiresAt: issued + 600 },
        { nonceHash: hash(randomUUID()), expiresAt: issued + 120 },
      ),
      true,
    );
    const headers = new Headers({ origin, authorization: "Bearer " + token });
    const session = await adapter.authenticateSession(headers);
    const {
      rows: [{ id }],
    } = await admin.query(
      "SELECT id FROM web_chat_sessions WHERE tenant_id=$1 AND token_hash=$2 AND revision_id=$3",
      [tenantId, key.tokenHash, revisionId],
    );
    return {
      key,
      id,
      session,
      read: webChatEventReader(db, binding, headers, randomUUID()),
    };
  }
  const first = await subscription(),
    second = await subscription();
  assert.deepEqual((await first.read()).replies, []);
  const conversation = randomUUID(),
    sender = randomUUID();
  await admin.query(
    `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
     SELECT $1,tenant_id,id,channel_type_id,$3 FROM messaging_connections WHERE id=$2`,
    [conversation, connectionId, first.session.conversationId],
  );
  for (const [id, address] of [
    [sender, connectionId],
    [randomUUID(), visitorAddress],
  ])
    await admin.query(
      `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
       VALUES ($1,$2,$3,'EXTERNAL_ID',$4,$5)`,
      [id, tenantId, conversation, address, hash(address)],
    );
  const recipient = { type: "EXTERNAL_ID", value: visitorAddress };
  const content = { webChat: { sessionId: first.id, visibility: "PUBLIC" } };
  let ordinal = 0;
  async function message(overrides = {}) {
    const id = randomUUID();
    const m = {
      direction: "OUTBOUND",
      recipients: [recipient],
      content,
      sender,
      expired: false,
      type: "TEXT",
      ...overrides,
    };
    await admin.query(
      `INSERT INTO messaging_messages
         (id,tenant_id,conversation_id,external_message_id,direction,sender_address_id,
          recipient_addresses,message_type,text_content,content,sent_at,retention_expires_at)
       VALUES ($1,$2,$3,$1::uuid::text,$4,$5,$6,$7,'مرحبا',$8,
               to_timestamp($9)+$10*interval '1 microsecond',
               CASE WHEN $11 THEN now()-interval '1 hour' ELSE now()+interval '1 hour' END)`,
      [
        id,
        tenantId,
        conversation,
        m.direction,
        m.sender,
        JSON.stringify(m.recipients),
        m.type,
        m.content,
        issued,
        ++ordinal,
        m.expired,
      ],
    );
    return id;
  }
  const foreign = await message({
    content: { webChat: { ...content.webChat, sessionId: second.id } },
  });
  const stale = await message({ expired: true });
  for (const row of [
    { direction: "INBOUND" },
    { sender: null },
    { type: "MEDIA" },
    { content: {} },
    { content: { webChat: { ...content.webChat, visibility: "PRIVATE" } } },
    { recipients: [recipient, recipient] },
    { recipients: [{ ...recipient, value: "other" }] },
  ])
    await message(row);
  const ids = [];
  for (let i = 0; i < 9; i++) ids.push(await message());
  const page = await first.read();
  assert.deepEqual(
    page.replies.map((r) => r.id),
    ids.slice(0, 8),
  );
  assert.equal(page.more, true);
  assert.deepEqual((await first.read(ids[7])).replies, [
    { id: ids[8], text: "مرحبا" },
  ]);
  assert.deepEqual(
    (await second.read()).replies.map((r) => r.id),
    [foreign],
  );
  for (const cursor of [foreign, stale, randomUUID()])
    assert.equal(await first.read(cursor), null);
  await admin.query("BEGIN");
  try {
    const pending = await message();
    assert.deepEqual((await first.read(ids[8])).replies, []);
    await admin.query("COMMIT");
    assert.deepEqual(
      (await first.read(ids[8])).replies.map((r) => r.id),
      [pending],
    );
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  const job = randomUUID();
  await admin.query(
    `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key)
     VALUES ($1,$2,'DELETE','PARTICIPANT',$3,'DELETE_TICKETS',$1::uuid::text)`,
    [job, tenantId, visitorAddress],
  );
  await admin.query(
    `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
     VALUES ($1,$2,'MESSAGING_MESSAGE',$3,$4)`,
    [tenantId, job, ids[0], hash(ids[0])],
  );
  assert.equal(await first.read(ids[0]), null);
  assert.equal((await first.read()).replies[0].id, ids[1]);
  assert.equal(await store.revokeSession(first.key), true);
  assert.equal(await first.read(), null);
  await admin.query(
    "UPDATE messaging_webhook_routes SET state='PAUSED',version=version+1 WHERE id=$1",
    [binding.route.routeId],
  );
  assert.equal(await second.read(), null);
}
