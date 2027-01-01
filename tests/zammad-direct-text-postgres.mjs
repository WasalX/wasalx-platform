import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ChannelCapabilitiesSchema } from "../packages/core/dist/messaging-contract.js";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyDirectText(admin, app, foreignTenant) {
  const [
    tenantId,
    instanceId,
    user,
    connection,
    conversation,
    source,
    revision,
  ] = Array.from({ length: 7 }, () => randomUUID());
  const peer = "+12025550124";
  const capabilities = ChannelCapabilitiesSchema.parse({
    text: true,
    direct: true,
    media: false,
    location: false,
    choices: "NONE",
    templates: false,
    flows: false,
    reactions: false,
    groups: false,
    customerServiceWindowSeconds: 3600,
  });
  const setup = (fn) => withFixtureTenant(admin, tenantId, fn);
  await setup(async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic reply',$2,'ACTIVE')",
      [tenantId, "reply-" + tenantId],
    );
    await admin.query(
      "INSERT INTO tenant_settings(tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [tenantId],
    );
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Synthetic agent')",
      [user, user, user + "@example.invalid"],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
      [tenantId, user],
    );
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,
        storage_prefix,service_secret_reference,privacy_secret_reference)
      VALUES ($2,$1::uuid,'https://desk.example.invalid','test','WORKING','fixture','fixture','fixture',
        'secret://tenants/'||$1::text||'/zammad/service','secret://tenants/'||$1::text||'/zammad/privacy')`,
      [tenantId, instanceId],
    );
    await admin.query("SELECT app.enable_native_membership_sync($1)", [user]);
    await admin.query(
      `UPDATE native_membership_projections SET zammad_instance_id=$2,native_user_id='17',
      sync_state='READY',applied_revision=revision WHERE tenant_id=$1`,
      [tenantId, instanceId],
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
          (gen_random_uuid(),'expired',now()-interval '1 hour','{}'::jsonb),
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
  const authority = {
    lockEligibleHandoff: async (client, binding) => {
      assert.equal(client, app);
      proofs.push(binding);
      return true;
    },
  };
  const check = (changes = {}, message = "inbound") =>
    new ZammadInternalController(
      database,
      { verify: async () => ({ ...claims, ...changes }) },
      undefined,
      undefined,
      undefined,
      authority,
    ).outboundPreflight(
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
  await assert.rejects(check({ tenantId: foreignTenant }), { status: 401 });
  await assert.rejects(check({ userId: "18" }), { status: 409 });
  await assert.rejects(check({ membershipRevision: 2 }), { status: 409 });
  await assert.rejects(check({ groupIds: ["5"] }), { status: 404 });
  await assert.rejects(check({}, "different"), { status: 409 });
  assert.equal(proofs.length, 0);

  // Before the complete-snapshot migration even a healthy binding cannot
  // be persisted. The API must refuse to advertise it on that schema.
  const expanded = (
    await admin.query(
      "SELECT to_regprocedure('app.legacy_delivery_capabilities_check(jsonb)') IS NOT NULL AS ready",
    )
  ).rows[0].ready;
  if (expanded)
    assert.deepEqual(await check(), {
      available: true,
      keep_open: false,
      direct_text_reply: true,
    });
  else await assert.rejects(check(), { status: 409 });
  assert.equal(proofs.length, 1);
  assert.equal(proofs[0].messageId, source);
  assert.equal(proofs[0].revisionId, revision);
  assert.equal(proofs[0].conversationId, conversation);
  const update = (sql, args = []) => setup(() => admin.query(sql, args));
  await assert.rejects(check({}, "comment"), { status: 409 });
  assert.equal(proofs.length, 1);
  await assert.rejects(check({}, "expired"), { status: 409 });
  await update("SELECT app.record_sms_opt_out($1,$2,$3,true,now(),$4)", [
    tenantId,
    connection,
    peer,
    randomUUID(),
  ]);
  await assert.rejects(check(), { status: 409 });
  await update(
    "UPDATE native_membership_projections SET revision=revision+1,sync_state='PENDING' WHERE tenant_id=$1",
    [tenantId],
  );
  await assert.rejects(check(), { status: 409 });
  assert.equal(proofs.length, 3);
}
