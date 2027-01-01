import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { webChatApp } from "./support/web-chat-http.fixture.mjs";

const origin = "https://site.example.invalid";
const otherOrigin = "https://second.example.invalid";

async function widget(admin) {
  const tenant = randomUUID(),
    connection = randomUUID(),
    revision = randomUUID();
  const id = randomUUID();
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic widget',$2,'ACTIVE')",
    [tenant, "widget-" + tenant],
  );
  await admin.query(
    `WITH channel AS (
       INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
       VALUES ($1,'WEB_CHAT','Chat') RETURNING id
     ), adapter AS (
       INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       SELECT $1,id,'web-chat','Chat','{}' FROM channel RETURNING id,channel_type_id
     )
     INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
     SELECT $2,$1,channel_type_id,id,'Chat',$3 FROM adapter`,
    [
      tenant,
      connection,
      `secret://${tenant}/connections/${connection}/web-chat/${randomUUID()}`,
    ],
  );
  await admin.query(
    `INSERT INTO messaging_connection_revisions
       (id,tenant_id,connection_id,revision_no,configuration,capability_snapshot,state,activated_at)
     VALUES ($1,$2,$3,1,$4,'{}','ACTIVE',now())`,
    [
      revision,
      tenant,
      connection,
      { allowedOrigins: [origin, otherOrigin], allowAnonymous: true },
    ],
  );
  await admin.query(
    "UPDATE messaging_connections SET state='WORKING',active_revision_id=$2,version=version+1 WHERE id=$1",
    [connection, revision],
  );
  await admin.query(
    `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
     VALUES ($1,$2,$3,'web-chat')`,
    [tenant, connection, createHash("sha256").update(id).digest("hex")],
  );
  return { tenant, connection, url: `/v1/web-chat/widgets/${id}` };
}

export async function verifyWebChatMessages(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  const db = new DatabaseService();
  if (previous === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous;
  await admin.connect();
  try {
    const current = await widget(admin),
      other = await widget(admin);
    const app = await webChatApp(db, {
      webChatPerMinute: 60,
      async spend() {},
    });
    try {
      const session = await app.inject({
        method: "POST",
        url: current.url + "/sessions",
        headers: { origin },
        payload: {
          requestId: randomUUID(),
          visitor: { name: "Synthetic visitor" },
        },
      });
      assert.equal(session.statusCode, 200);
      const headers = {
        origin,
        authorization: "Bearer " + session.json().token,
      };
      const payload = { messageId: randomUUID(), text: "رسالة اختبار" };
      const send = (options = {}) =>
        app.inject({
          method: "POST",
          url: current.url + "/messages",
          headers,
          payload,
          ...options,
        });
      const responses = await Promise.all([send(), send()]);
      for (const result of responses) {
        assert.equal(result.statusCode, 200);
        assert.deepEqual(result.json(), {
          accepted: true,
          messageId: payload.messageId,
        });
      }
      for (const change of [
        { payload: { ...payload, text: "changed" } },
        { payload: { ...payload, mediaIds: ["ungranted"] } },
        { url: other.url + "/messages" },
        { headers: { ...headers, origin: otherOrigin } },
      ])
        assert.equal((await send(change)).statusCode, 403);
      await admin.query(
        "UPDATE web_chat_sessions SET revoked_at=now() WHERE tenant_id=$1",
        [current.tenant],
      );
      assert.equal((await send()).statusCode, 403);
      const { rows } = await admin.query(
        `SELECT m.tenant_id,v.connection_id,m.text_content,m.direction,m.message_type,
                m.external_message_id,s.address_value
           FROM messaging_messages m
           JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
           JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id AND s.id=m.sender_address_id
          WHERE m.tenant_id IN ($1,$2)`,
        [current.tenant, other.tenant],
      );
      assert.equal(rows.length, 1);
      const [{ external_message_id, address_value, ...stored }] = rows;
      assert.match(external_message_id, /^[a-f0-9]{64}$/u);
      assert.match(address_value, /^anonymous:[a-f0-9]{64}$/u);
      assert.deepEqual(stored, {
        tenant_id: current.tenant,
        connection_id: current.connection,
        text_content: payload.text,
        direction: "INBOUND",
        message_type: "TEXT",
      });
    } finally {
      await app.close();
    }
  } finally {
    await admin.end();
  }
}
