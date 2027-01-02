import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { socialFixture } from "./support/meta-social-policy.mjs";

async function seed(admin, r, deliveries) {
  const channel = randomUUID(),
    adapter = randomUUID(),
    conversation = randomUUID();
  const tenant = r.tenantId;
  const capabilities = {
    text: true,
    media: true,
    location: false,
    templates: false,
    flows: false,
    reactions: true,
    groups: false,
    direct: true,
    choices: "NONE",
    customerServiceWindowSeconds: 86400,
  };
  await withFixtureTenant(admin, tenant, async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Social',$2,'ACTIVE')",
      [tenant, `social-${tenant}`],
    );
    await admin.query(
      `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
       VALUES ($1,$2,'INSTAGRAM','Social')`,
      [channel, tenant],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,$3,'instagram','Social',$4)`,
      [adapter, tenant, channel, capabilities],
    );
    await admin.query(
      `INSERT INTO messaging_connections
         (id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state,provider_connection_id)
       VALUES ($1,$2,$3,$4,'Social','secret://synthetic/social','WORKING',$5)`,
      [r.connectionId, tenant, channel, adapter, r.providerConnectionId],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions
         (id,tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
       VALUES ($1,$2,$3,1,'ACTIVE',now(),$4)`,
      [r.revisionId, tenant, r.connectionId, capabilities],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
      [r.revisionId, r.connectionId],
    );
    await admin.query(
      `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [conversation, tenant, r.connectionId, channel, r.conversationId],
    );
    // The shared dispatcher supplies the locked inbound projection. Seed the
    // committed SENDING rows it owns, independent of generic COMMENT admission.
    await admin.query(
      `WITH claimed AS (
         INSERT INTO delivery_outbox
           (id,tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,
            state,attempts,lease_id,lease_expires_at,channel_type,messaging_connection_id,
            messaging_conversation_record_id,messaging_conversation_id,messaging_message_id)
         SELECT id,$1,'23',ordinality::text,'Answer','text/plain',id::text,
           'SENDING',1,$7,clock_timestamp()+interval '1 minute','INSTAGRAM',$2,$3,$4,$5
         FROM unnest($6::uuid[]) WITH ORDINALITY AS sending(id,ordinality)
         RETURNING id,tenant_id
       )
       INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state)
         SELECT tenant_id,id,1,'SENDING' FROM claimed`,
      [
        tenant,
        r.connectionId,
        conversation,
        r.conversationId,
        r.sourceId,
        deliveries,
        r.lease,
      ],
    );
  });
}

export async function verifyMetaSocialPolicy(admin, workerConfig, otherTenant) {
  let beforePost;
  const { context, send, calls } = await socialFixture({
    async respond() {
      beforePost = await own((client) =>
        client.query(
          "SELECT delivery_id,graph_id FROM meta_social_send_reservations WHERE tenant_id=$1",
          [tenant],
        ),
      );
      return Response.json({
        recipient_id: context.sender.value,
        message_id: "graph-sent",
      });
    },
  });
  const tenant = context.tenantId;
  const ids = [context.messageId, randomUUID()];
  await seed(admin, context, ids);
  const pool = new Pool({ ...workerConfig, max: 2 });
  const transaction = (id) => async (run) => {
    const client = await pool.connect();
    try {
      return await withFixtureTenant(client, id, async () => {
        await client.query("SET LOCAL lock_timeout='2s'");
        return run(client);
      });
    } finally {
      client.release();
    }
  };
  const own = transaction(tenant);
  const foreign = transaction(otherTenant);
  const reply = { replyIntent: "PRIVATE_REPLY" };
  const denied = { code: "META_POLICY" };
  try {
    await assert.rejects(send(foreign, reply), denied);
    await assert.rejects(
      send(own, { ...reply, revisionId: randomUUID() }),
      denied,
    );
    await assert.rejects(
      send(own, { ...reply, connectionVersion: "3" }),
      denied,
    );
    await assert.rejects(
      send(own, { ...reply, messageId: randomUUID() }),
      denied,
    );
    assert.equal(calls.length, 0);
    const rollback = new Error("simulate lost outer dispatch transaction");
    let winner;
    await assert.rejects(
      withFixtureTenant(admin, tenant, async () => {
        await admin.query(
          "SELECT id FROM delivery_outbox WHERE tenant_id=$1 FOR UPDATE",
          [tenant],
        );
        const results = await Promise.allSettled(
          ids.map((messageId) => send(own, { ...reply, messageId })),
        );
        assert.deepEqual(results.map((r) => r.status).sort(), [
          "fulfilled",
          "rejected",
        ]);
        const failed = results.find((r) => r.status === "rejected");
        assert.equal(failed.reason.code, "META_POLICY");
        winner = ids[results.findIndex((r) => r.status === "fulfilled")];
        throw rollback;
      }),
      (error) => error === rollback,
    );

    assert.deepEqual(beforePost.rows, [
      { delivery_id: winner, graph_id: null },
    ]);
    const replay = { ...reply, messageId: winner };
    assert.equal((await send(own, replay)).externalId, "graph-sent");
    await assert.rejects(send(own, replay, { text: "Changed" }), denied);
    await assert.rejects(send(foreign, replay), denied);
    const read = (client) =>
      client.query(
        "SELECT graph_id,request_sha256,private_reply_sha256 FROM meta_social_send_reservations WHERE delivery_id=$1",
        [winner],
      );
    assert.equal((await foreign(read)).rowCount, 0);
    const [before] = (await own(read)).rows;
    assert.equal(before.graph_id, "graph-sent");
    assert.match(before.request_sha256, /^[a-f0-9]{64}$/u);
    assert.match(before.private_reply_sha256, /^[a-f0-9]{64}$/u);
    await withFixtureTenant(admin, tenant, () =>
      admin.query(
        `UPDATE delivery_outbox SET content_redacted_at=now(),message_body='',state='SENT',
         lease_id=NULL,lease_expires_at=NULL,zammad_ticket_id=NULL,zammad_article_id=NULL,
         messaging_conversation_record_id=NULL,messaging_conversation_id=NULL,messaging_message_id=NULL,
         channel_type=NULL WHERE tenant_id=$1 AND id=$2`,
        [tenant, winner],
      ),
    );
    assert.deepEqual((await own(read)).rows, [
      {
        graph_id: null,
        request_sha256: null,
        private_reply_sha256: before.private_reply_sha256,
      },
    ]);
    for (const messageId of ids)
      await assert.rejects(send(own, { ...reply, messageId }), denied);
    assert.equal(calls.length, 1);
  } finally {
    await pool.end();
  }
}
