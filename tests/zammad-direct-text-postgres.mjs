import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enqueueCanonicalZammadHandoff } from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { directText } from "./support/canonical-zammad.mjs";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyDirectText(
  admin,
  app,
  { tenantId, memberId },
  foreignTenant,
) {
  const [instanceId, connection, conversation, source, revision] = Array.from(
    { length: 5 },
    () => randomUUID(),
  );
  const expired = randomUUID();
  const peer = "+12025550124";
  const capabilities = { ...directText, customerServiceWindowSeconds: 3600 };
  const setup = (fn) => withFixtureTenant(admin, tenantId, fn);
  await setup(async () => {
    await admin.query(
      "INSERT INTO tenant_settings(tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [tenantId],
    );
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,
        storage_prefix,service_secret_reference,privacy_secret_reference)
      VALUES ($2,$1::uuid,'https://desk.example.invalid','test','WORKING','fixture','fixture','fixture',
        'secret://tenants/'||$1::text||'/zammad/service','secret://tenants/'||$1::text||'/zammad/privacy')`,
      [tenantId, instanceId],
    );
    await admin.query("SELECT app.enable_native_membership_sync($1)", [
      memberId,
    ]);
    await admin.query(
      `UPDATE native_membership_projections SET zammad_instance_id=$2,native_user_id='17',
      sync_state='READY',applied_revision=revision WHERE tenant_id=$1 AND user_id=$3`,
      [tenantId, instanceId, memberId],
    );
    await admin.query(
      `WITH channel AS (
      INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name) VALUES ($1,'SMS','SMS') RETURNING id
    ), adapter AS (
      INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
      SELECT $1,id,'synthetic','Synthetic',$6::jsonb FROM channel RETURNING id,channel_type_id
    ), gateway AS (
      INSERT INTO messaging_connections(tenant_id,id,channel_type_id,provider_adapter_id,name,secret_reference,state)
      SELECT $1,$2,channel_type_id,id,'Synthetic','secret://synthetic/sms','WORKING' FROM adapter RETURNING id,channel_type_id
    ), revision AS (
      INSERT INTO messaging_connection_revisions(tenant_id,id,connection_id,revision_no,state,activated_at,configuration,capability_snapshot)
      SELECT $1,$3,id,1,'ACTIVE',now()-interval '1 day','{"zammadHandoff":{"groupId":"4"}}',$6 FROM gateway
    ), chat AS (
      INSERT INTO messaging_conversations(tenant_id,id,connection_id,channel_type_id,external_conversation_id)
      SELECT $1,$4,id,channel_type_id,'direct' FROM gateway RETURNING id,channel_type_id
    ), addresses AS (
      INSERT INTO messaging_participant_addresses(tenant_id,conversation_id,address_type,address_value,address_sha256)
      SELECT $1,id,'PHONE',phone,encode(digest(phone,'sha256'),'hex') FROM chat,unnest(ARRAY[$7::text,'+12025550125']) phone
      RETURNING id,address_value
    ), inbound AS (
      INSERT INTO messaging_messages(tenant_id,id,conversation_id,external_message_id,direction,sender_address_id,
        recipient_addresses,message_type,text_content,sent_at,content)
      SELECT $1,source_id,$4,external_id,'INBOUND',id,'[{"type":"PHONE","value":"+12025550125"}]','TEXT','Hello',sent,content
        FROM addresses CROSS JOIN (VALUES
          ($5::uuid,'inbound',now(),'{}'::jsonb),
          ($9::uuid,'expired',now()-interval '1 hour','{}'::jsonb),
          (gen_random_uuid(),'comment',now(),'{"commentId":"public"}'::jsonb)
        ) messages(source_id,external_id,sent,content) WHERE address_value=$7
    )
    INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,channel_type_id,
      zammad_instance_id,zammad_ticket_id,zammad_group_id)
      SELECT $1,$2,id,channel_type_id,$8,'50','4' FROM chat`,
      [
        tenantId,
        connection,
        revision,
        conversation,
        source,
        capabilities,
        peer,
        instanceId,
        expired,
      ],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$2,version=version+1 WHERE id=$1",
      [connection, revision],
    );
  });

  const claims = {
    tenantId,
    instanceId,
    userId: "17",
    membershipRevision: 1,
    groupIds: ["4"],
    groupAdmin: false,
    expiresAt: 4102444800,
  };
  const database = {
    rows: (tenant, sql, args) =>
      withFixtureTenant(
        app,
        tenant,
        async () => (await app.query(sql, args)).rows,
      ),
    withTenant: (tenant, run) => withFixtureTenant(app, tenant, () => run(app)),
  };
  const proofs = [];
  const readiness = {
    canSend: async (client, binding) => {
      assert.equal(client, app);
      proofs.push(binding);
      return true;
    },
  };
  function check(changes = {}, message = "inbound") {
    return controller(changes).outboundPreflight(
      "fixture",
      connection,
      undefined,
      "50",
      undefined,
      "SMS",
      "direct",
      message,
      "4",
    );
  }
  const controller = (changes = {}) =>
    new ZammadInternalController(
      database,
      { verify: async () => ({ ...claims, ...changes }) },
      { wake: async () => {} },
      undefined,
      undefined,
      readiness,
    );
  await assert.rejects(check({ tenantId: foreignTenant }), { status: 401 });
  await assert.rejects(check({ userId: "18" }), { status: 409 });
  await assert.rejects(check({ membershipRevision: 2 }), { status: 409 });
  await assert.rejects(check({ groupIds: ["5"] }), { status: 404 });
  await assert.rejects(check({}, "different"), { status: 409 });
  assert.equal(proofs.length, 0);

  const update = (sql, args = []) => setup(() => admin.query(sql, args));
  await assert.rejects(check(), { status: 409 }); // No completed intent.
  assert.equal(proofs.length, 0);
  const {
    rows: [schema],
  } = await admin.query(
    `SELECT to_regprocedure('app.lock_canonical_delivery_route(public.delivery_outbox)') AS dispatch,
      app.is_valid_channel_capabilities($1::jsonb) AS expanded`,
    [capabilities],
  );
  const {
    rows: [handoff],
  } = await update(
    "SELECT id FROM messaging_ticket_handoffs WHERE tenant_id=$1",
    [tenantId],
  );
  await setup(async () => {
    const work = {
      tenantId,
      connectionId: connection,
      conversationId: conversation,
      revisionId: revision,
      messageId: source,
    };
    assert.equal(
      await enqueueCanonicalZammadHandoff(admin, {
        ...work,
        messageId: expired,
      }),
      true,
    );
    assert.equal(await enqueueCanonicalZammadHandoff(admin, work), true);
    await admin.query(
      `UPDATE messaging_handoff_intents SET attempt_id=gen_random_uuid(),customer_id='1',
      ticket_id='50',handoff_id=$2,article_id=CASE WHEN id=$1 THEN '44' ELSE '43' END,completed_at=now() WHERE id IN ($1,$3)`,
      [source, handoff.id, expired],
    );
  });
  const access = await app.query(`SELECT
    has_function_privilege(current_user,to_regprocedure('app.lock_canonical_delivery_route(public.delivery_outbox)'),'EXECUTE') AS route,
    has_table_privilege(current_user,'messaging_handoff_intents','SELECT') AS intents`);
  assert.deepEqual(access.rows, [
    { route: schema.dispatch ? false : null, intents: false },
  ]);
  assert.deepEqual(
    await database.rows(
      foreignTenant,
      "SELECT app.lock_zammad_reply_source($1,$2) AS valid",
      [handoff.id, source],
    ),
    [{ valid: false }],
  );
  if (!schema.dispatch) {
    await assert.rejects(check(), { status: 409 });
    assert.equal(proofs.length, 0);
    return;
  }
  if (schema.expanded) {
    assert.deepEqual(await check(), {
      available: true,
      keep_open: false,
      direct_text_reply: true,
    });
    const receipt = await controller().outbound("fixture", {
      tenant_id: tenantId,
      connection_id: connection,
      conversation_id: "direct",
      channel: "SMS",
      message_id: "inbound",
      ticket_id: 50,
      native_group_id: 4,
      article_id: 45,
      agent: { id: 17 },
      body: "Reply",
      content_type: "text/plain",
      internal: false,
      idempotency_key: randomUUID(),
    });
    assert.equal(receipt.state, "QUEUED");
    await assert.rejects(
      update(
        "UPDATE delivery_outbox SET messaging_message_id='expired' WHERE id=$1",
        [receipt.id],
      ),
      { code: "23514" },
    );
  } else await assert.rejects(check(), { status: 409 });
  assert.equal(proofs[0].messageId, source);
  assert.equal(proofs[0].revisionId, revision);
  assert.equal(proofs[0].conversationId, conversation);
  const admitted = proofs.length;
  await assert.rejects(check({}, "comment"), { status: 409 });
  assert.equal(proofs.length, admitted);
  await assert.rejects(check({}, "expired"), { status: 409 });
  await update("SELECT app.record_sms_opt_out($1,$2,$3,true,now(),$4)", [
    tenantId,
    connection,
    peer,
    randomUUID(),
  ]);
  await assert.rejects(check(), { status: 409 });
  await update(
    "UPDATE native_membership_projections SET revision=revision+1,sync_state='PENDING' WHERE tenant_id=$1 AND native_user_id='17'",
    [tenantId],
  );
  await assert.rejects(check(), { status: 409 });
  assert.equal(proofs.length, admitted + 2);
}
