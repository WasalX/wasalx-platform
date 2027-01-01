import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readMetaTemplateInventory } from "../packages/core/dist/meta-template-inventory.js";
import { assertMetaDirectEffectCurrent } from "../packages/core/dist/meta-direct-identity.js";
import { metaRoutingRuntime } from "../packages/core/dist/meta-routing.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";

// Runs inside the direct-identity scenario. The template catalog is synthetic; RLS, roles,
// triggers, routing guards and the outbox are real. Everything is rolled back.
export async function verifyConversationStart({
  admin,
  tenantId,
  foreignTenantId,
  instanceId,
  connectionId,
  appId,
  asset,
  secretReference,
  proof,
  accessToken,
  existing,
  requirePayment,
}) {
  const phone = "+15558887001",
    digits = phone.slice(1),
    userId = "3";
  const role = (name, scope = tenantId) =>
    admin
      .query(`SET LOCAL ROLE ${name}`)
      .then(() =>
        admin.query("SELECT set_config('app.tenant_id',$1,true)", [scope]),
      );
  const attempt = async (work) => {
    await admin.query("SAVEPOINT conversation_start");
    try {
      const result = await work();
      await admin.query("RELEASE SAVEPOINT conversation_start");
      return result;
    } catch (error) {
      await admin.query("ROLLBACK TO SAVEPOINT conversation_start");
      throw error;
    }
  };
  let wakes = 0,
    inventory = true;
  const db = {
    withTenant: async (scope, work) => {
      assert.equal(scope, tenantId);
      return attempt(() => work(admin));
    },
    rows: async (scope, sql, values) => {
      assert.equal(scope, tenantId);
      return (await admin.query(sql, values)).rows;
    },
  };
  const service = new ZammadInternalController(
    db,
    {
      verify: async () => ({
        tenantId,
        instanceId,
        userId,
        groupIds: ["2"],
        groupAdmin: false,
      }),
    },
    {
      wake: async () => {
        wakes++;
      },
    },
    { resolveAccessToken: async () => accessToken },
    {
      create: (token, _phone, beforeRequest) => ({
        templateInventory: (account) =>
          readMetaTemplateInventory(account, async () => {
            assert.equal(token, accessToken);
            await beforeRequest();
            if (!inventory) throw new Error("Synthetic provider outage");
            return {
              data: ["APPROVED", "PAUSED"].map((status, index) => ({
                id: String(441 + index),
                name: "delivery_" + index,
                language: "en",
                category: "UTILITY",
                status,
                parameter_format: "POSITIONAL",
                components: [{ type: "BODY", text: "Order {{1}}" }],
              })),
            };
          }),
      }),
    },
  );
  const call = (method, input) =>
    service[method]("Synthetic native claims", {
      tenant_id: tenantId,
      ...input,
    });
  const coded = (code) => (error) =>
    error.status === 409 && error.getResponse().code === code;
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    await admin.query(
      "INSERT INTO webhook_routes(tenant_id,connection_id,provider,external_key,hmac_secret_reference,state) VALUES($1,$2,'META',$3,'secret://platform/meta-webhook','ACTIVE')",
      [tenantId, connectionId, asset.phoneNumberId],
    );
    await role("wasalx_app");
    const options = await call("conversationStartOptions", {});
    assert.equal(options.connection_id, connectionId);
    assert.deepEqual(
      options.connections.find((row) => row.id === connectionId).templates,
      true,
    );
    assert.equal(options.templates_state, "READY");
    assert.deepEqual(
      options.templates.map((item) => [
        item.id,
        item.text,
        item.parameterCount,
      ]),
      [["441", "Order {{1}}", 1]],
      "Only approved templates are offered",
    );
    assert.deepEqual(
      (await call("conversationStartOptions", { query: "missing" })).templates,
      [],
    );
    await assert.rejects(
      call("conversationStartOptions", { connection_id: randomUUID() }),
      { status: 404 },
    );
    await assert.rejects(
      call("conversationStartOptions", { tenant_id: foreignTenantId }),
      { status: 401 },
    );
    inventory = false;
    assert.deepEqual(
      [(await call("conversationStartOptions", {})).templates_state],
      ["UNAVAILABLE"],
    );
    inventory = true;
    const template = {
      template_id: "441",
      template_sha256: options.templates[0].semanticSha256,
      parameters: ["42"],
    };
    const prepare = { connection_id: connectionId, phone, ...template };

    // A person who is already in an open case is never given a second one.
    assert.deepEqual(
      await call("prepareConversationStart", {
        ...prepare,
        phone: existing.phone,
      }),
      { state: "EXISTING", ticket_id: existing.ticketId },
    );
    await assert.rejects(
      call("prepareConversationStart", { ...prepare, phone: "0501234567" }),
      { status: 400 },
    );
    await assert.rejects(
      call("prepareConversationStart", { ...prepare, template_id: "442" }),
      coded("CONVERSATION_START_TEMPLATE_CHANGED"),
    );
    await assert.rejects(
      call("prepareConversationStart", { ...prepare, parameters: [] }),
      coded("CONVERSATION_START_TEMPLATE_CHANGED"),
    );
    await assert.rejects(
      call("prepareConversationStart", {
        ...prepare,
        connection_id: randomUUID(),
      }),
      coded("CONVERSATION_START_NUMBER_UNAVAILABLE"),
    );
    await assert.rejects(
      call("prepareConversationStart", prepare),
      coded("META_TICKET_TEMPLATE_PAYMENT_RESPONSIBILITY_REQUIRED"),
    );
    await requirePayment(admin);

    const ready = await call("prepareConversationStart", prepare);
    assert.equal(ready.state, "READY");
    assert.equal(ready.chat_id, digits);
    assert.equal(ready.ticket_id, null);
    assert.match(ready.correlation_key, /^[a-f0-9]{64}$/u);
    assert.equal(
      ready.reference,
      `BOT-${ready.correlation_key.slice(0, 12).toUpperCase()}`,
    );
    assert.match(ready.customer_login, /^wasalx-[a-f0-9]{64}$/u);

    const target = {
      connection_id: connectionId,
      group_id: digits,
      ticket_id: "98711",
    };
    const send = {
      ...target,
      ...template,
      request_token: randomUUID(),
      ticket_number: "7098711",
      customer_id: 98712,
    };
    const started = () =>
      admin.query(
        "SELECT id,state,zammad_customer_id,human_ownership_epoch FROM bot_conversations WHERE tenant_id=$1 AND external_chat_id=$2",
        [tenantId, digits],
      );
    // A refused template leaves no conversation behind.
    await assert.rejects(
      call("sendConversationStart", {
        ...send,
        template_sha256: "0".repeat(64),
      }),
      { status: 409 },
    );
    assert.equal((await started()).rowCount, 0);
    assert.equal(wakes, 0);
    await assert.rejects(
      call("sendTicketTemplate", send),
      { status: 404 },
      "The ordinary ticket route never creates a conversation",
    );

    const queued = await call("sendConversationStart", send);
    assert.equal(queued.state, "QUEUED");
    assert.equal(wakes, 1);
    assert.deepEqual(
      await call("sendConversationStart", send),
      queued,
      "A repeated request returns the first delivery",
    );
    await assert.rejects(
      call("sendConversationStart", { ...send, parameters: ["43"] }),
      { status: 409 },
    );
    const conversation = (await started()).rows;
    assert.equal(conversation.length, 1);
    assert.equal(conversation[0].state, "HUMAN");
    assert.equal(String(conversation[0].zammad_customer_id), "98712");
    const deliveries = (
      await admin.query(
        "SELECT * FROM delivery_outbox WHERE tenant_id=$1 AND external_chat_id=$2",
        [tenantId, digits],
      )
    ).rows;
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].bot_content.type, "template");
    assert.equal(deliveries[0].meta_routing_epoch, "0");
    assert.equal(deliveries[0].meta_routing_source_event_id, null);
    assert.equal(deliveries[0].meta_direct_recipient.recipient.value, digits);
    assert.deepEqual(
      await call("ticketTemplateStatus", {
        ...target,
        request_token: send.request_token,
      }),
      { delivery: queued },
    );
    assert.deepEqual(
      (
        await admin.query(
          "SELECT action FROM audit_events WHERE tenant_id=$1 AND target_id IN($2,$3) ORDER BY action",
          [tenantId, conversation[0].id, queued.id],
        )
      ).rows.map((row) => row.action),
      ["conversation.started", "delivery.template_queued"],
    );

    // The case stays closed for free text and open for another template until the person replies.
    await assert.rejects(
      call("outbound", {
        ...target,
        article_id: 98713,
        body: "Free text",
        agent: { id: userId },
        idempotency_key: randomUUID(),
      }),
      { status: 409 },
    );
    assert.equal((await call("ticketTemplates", target)).window, "CLOSED");
    const second = await call("prepareConversationStart", prepare);
    assert.deepEqual(
      [second.state, second.ticket_id],
      ["READY", "98711"],
      "The open case is reused",
    );
    await assert.rejects(
      call("sendConversationStart", {
        ...send,
        ticket_id: "98799",
        request_token: randomUUID(),
      }),
      coded("CONVERSATION_START_CONVERSATION_EXISTS"),
    );
    await assert.rejects(
      assertMetaDirectEffectCurrent(admin, {
        tenantId,
        connectionId,
        conversationId: conversation[0].id,
        appId,
      }),
      undefined,
      "Only a template may leave before the customer writes",
    );

    // Another workspace sees neither the row nor the permission it gives.
    const open = () =>
      admin
        .query(
          "SELECT app.agent_conversation_start_open($1) AS open,(SELECT count(*)::int FROM agent_conversation_starts) AS rows",
          [conversation[0].id],
        )
        .then((result) => result.rows[0]);
    assert.deepEqual(await open(), { open: true, rows: 1 });
    await role("wasalx_app", foreignTenantId);
    assert.deepEqual(await open(), { open: false, rows: 0 });
    await assert.rejects(
      attempt(() =>
        admin.query(
          `INSERT INTO agent_conversation_starts(tenant_id,conversation_id,connection_id,provider_session_id,app_id,runtime_binding)
   VALUES($1,$2,$3,$4,$5,'{}')`,
          [
            tenantId,
            conversation[0].id,
            connectionId,
            asset.providerSessionId,
            appId,
          ],
        ),
      ),
      { code: "42501" },
    );
    await admin.query("RESET ROLE");
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic other workspace',$2,'ACTIVE')",
      [foreignTenantId, `start-${foreignTenantId}`],
    );
    assert.deepEqual(
      (
        await admin.query(
          "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='public.agent_conversation_starts'::regclass",
        )
      ).rows,
      [{ relrowsecurity: true, relforcerowsecurity: true }],
    );
    assert.deepEqual(
      (
        await admin.query(`SELECT conname FROM pg_constraint WHERE conrelid='public.agent_conversation_starts'::regclass AND contype='f'
   AND NOT EXISTS(SELECT 1 FROM pg_attribute column_record WHERE column_record.attrelid=conrelid AND column_record.attnum=ANY(conkey) AND column_record.attname='tenant_id')`)
      ).rows,
      [],
      "Every reference is bound to the workspace",
    );
    const guarded = async () =>
      (
        await admin.query(
          "SELECT allowed FROM app.agent_conversation_start_guard($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NULL)",
          [
            conversation[0].id,
            connectionId,
            asset.providerSessionId,
            asset.phoneNumberId,
            asset.wabaId,
            null,
            appId,
            JSON.stringify(metaRoutingRuntime(process.env)),
          ],
        )
      ).rows;
    for (const name of ["wasalx_app", "wasalx_connector_worker"]) {
      await role(name);
      assert.deepEqual(await open(), { open: true, rows: 1 });
      assert.equal((await guarded()).length, 1);
      for (const statement of [
        "UPDATE agent_conversation_starts SET created_at=now()",
        "DELETE FROM agent_conversation_starts",
      ])
        await assert.rejects(
          attempt(() => admin.query(statement)),
          { code: "42501" },
          `${name} cannot change recorded starts`,
        );
      await role(name, foreignTenantId);
      assert.deepEqual(await open(), { open: false, rows: 0 });
      assert.deepEqual(
        await guarded(),
        [],
        `${name} gets no permission from another workspace`,
      );
    }
    const foreignInsert = () =>
      attempt(() =>
        admin.query(
          `INSERT INTO agent_conversation_starts(tenant_id,conversation_id,connection_id,provider_session_id,app_id,runtime_binding)
   VALUES($1,$2,$3,$4,$5,'{}')`,
          [
            foreignTenantId,
            conversation[0].id,
            connectionId,
            asset.providerSessionId,
            appId,
          ],
        ),
      );
    await assert.rejects(
      foreignInsert(),
      { code: "42501" },
      "The worker cannot record a start",
    );
    await role("wasalx_app", foreignTenantId);
    await assert.rejects(
      foreignInsert(),
      { code: "23503" },
      "A workspace cannot reference the conversation of another one",
    );

    // The real worker check admits this template under the worker role, and only while it is one.
    await role("wasalx_connector_worker");
    const job = {
      id: queued.id,
      tenantId,
      connectionId,
      botConversationId: conversation[0].id,
      groupId: digits,
      provider: "meta",
      recipientType: "DIRECT",
      connectionSecretReference: secretReference,
      metaCredentialContext: { ...asset, appId, proof },
      metaDirectRecipientSnapshot: deliveries[0].meta_direct_recipient,
      ticketTemplate: true,
    };
    const worker = new OutboxRepository({});
    assert.equal(await worker.metaDeliveryContextCurrent(admin, job), true);
    assert.equal(
      await worker.metaDeliveryContextCurrent(admin, {
        ...job,
        ticketTemplate: undefined,
      }),
      false,
    );
    await assert.rejects(
      attempt(() =>
        admin.query("UPDATE agent_conversation_starts SET created_at=now()"),
      ),
      { code: "42501" },
    );
    // Once the person has written, the ordinary customer-window rules decide again.
    await admin.query(
      "UPDATE bot_conversations SET last_external_message_id='wamid.synthetic-first-reply' WHERE tenant_id=$1 AND id=$2",
      [tenantId, conversation[0].id],
    );
    assert.equal((await open()).open, false);
    assert.equal(
      await worker.metaDeliveryContextCurrent(admin, job),
      true,
      "A template already queued still leaves",
    );

    // The queries behind delivery marks and rating answers, on a delivered staff message.
    // Only the synthetic delivery row skips triggers; both reads run under their own role and RLS.
    await admin.query("RESET ROLE");
    await admin.query("SET LOCAL session_replication_role=replica");
    await admin.query(
      "UPDATE delivery_outbox SET zammad_article_id='98721',state='DELIVERED' WHERE tenant_id=$1 AND id=$2",
      [tenantId, queued.id],
    );
    await admin.query("SET LOCAL session_replication_role=origin");
    await role("wasalx_app");
    assert.deepEqual(
      (
        await service.ticketDeliveries(
          "Synthetic native claims",
          target.ticket_id,
          "98721,98722",
        )
      ).items.map((item) => item.article_id),
      ["98721"],
    );
    const inbound = new InboundRepository({}),
      last = (scope) => {
        inbound.tenant = async (id, work) => {
          await role("wasalx_connector_worker", scope);
          return work(admin);
        };
        return inbound.lastDeliveredTicketArticle(
          { tenantId, connectionId },
          digits,
        );
      };
    assert.deepEqual(await last(tenantId), {
      ticketId: target.ticket_id,
      articleId: "98721",
    });
    assert.equal(
      await last(foreignTenantId),
      null,
      "Another workspace scope cannot read the delivery",
    );

    // Deleting the conversation removes its start evidence with it.
    await admin.query("RESET ROLE");
    await admin.query(
      "DELETE FROM delivery_outbox WHERE tenant_id=$1 AND bot_conversation_id=$2",
      [tenantId, conversation[0].id],
    );
    await role("wasalx_app");
    assert.equal(
      (
        await admin.query(
          "DELETE FROM bot_conversations WHERE tenant_id=$1 AND id=$2",
          [tenantId, conversation[0].id],
        )
      ).rowCount,
      1,
    );
    assert.deepEqual(await open(), { open: false, rows: 0 });
  } finally {
    await admin.query("ROLLBACK");
  }
}
