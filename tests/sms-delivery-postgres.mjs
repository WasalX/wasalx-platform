import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { privacyOperation } from "./sms-suppression-postgres.mjs";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import {
  createSmsSubmissionWriter,
  createSmsWebhookStore,
} from "../services/connector-worker/dist/services/connector-worker/src/sms-delivery.js";
import { normalizeVonageReceipt } from "../services/connector-worker/dist/packages/connectors/src/sms/vonage.js";

const sender = "+12025550123",
  recipient = "+12025550124";
const snapshot = {
  text: true,
  direct: true,
  groups: false,
  media: false,
  templates: false,
  choices: "NONE",
  flows: false,
  reactions: false,
  location: false,
  customerServiceWindowSeconds: null,
};

async function seed(admin, tenantId, channel, provider) {
  return withFixtureTenant(admin, tenantId, async () => {
    const {
      rows: [binding],
    } = await admin.query(
      `WITH adapter AS (
        INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
        VALUES ($1,$2,$3,'Synthetic gateway',$4) RETURNING id
      ), gateway AS (
        INSERT INTO messaging_connections(tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
        SELECT $1,$2,id,'Test','secret://synthetic/sms','WORKING' FROM adapter RETURNING id
      ), revision AS (
        INSERT INTO messaging_connection_revisions(tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot,configuration)
        SELECT $1,id,1,'ACTIVE',now(),$4,jsonb_build_object('sender',$5::text) FROM gateway RETURNING id
      ), route AS (
        INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
        SELECT $1,id,encode(digest($3::text,'sha256'),'hex'),'/test' FROM gateway RETURNING id
      ), thread AS (
        INSERT INTO messaging_conversations(tenant_id,connection_id,channel_type_id,external_conversation_id)
        SELECT $1,id,$2,'test-thread' FROM gateway RETURNING id
      ), address AS (
        INSERT INTO messaging_participant_addresses(tenant_id,conversation_id,address_type,address_value,address_sha256)
        SELECT $1,id,'PHONE',$6,encode(digest($6::text,'sha256'),'hex') FROM thread RETURNING id
      ), message AS (
        INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,
          sender_address_id,recipient_addresses,message_type,sent_at)
        SELECT $1,thread.id,'original','INBOUND',address.id,
          jsonb_build_array(jsonb_build_object('type','PHONE','value',$5::text)),'TEXT',now() FROM thread,address
      )
      SELECT gateway.id AS "connectionId",revision.id AS "revisionId",route.id AS "routeId",thread.id AS conversation
      FROM gateway,revision,route,thread`,
      [tenantId, channel, provider, snapshot, sender, recipient],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
      [binding.revisionId, binding.connectionId],
    );
    return {
      ...binding,
      tenantId,
      provider,
      connectionVersion: "2",
      routeVersion: "1",
    };
  });
}

export async function verifySmsDelivery(admin, workerConfig, otherTenant) {
  const tenantId = randomUUID(),
    channel = randomUUID();
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'SMS',$2,'ACTIVE')",
      [tenantId, "sms-" + tenantId],
    );
    await admin.query(
      "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES($1,$2,'SMS','SMS')",
      [channel, tenantId],
    );
  });
  const pool = new Pool(workerConfig);
  const privacy = new PrivacyRepository(pool);
  const transaction = async (fn, tenant = tenantId) => {
    const client = await pool.connect();
    try {
      return await withFixtureTenant(client, tenant, () => fn(client));
    } finally {
      client.release();
    }
  };
  const submit = async (route, partIds, outcome = "ACCEPTED", beforeCommit) => {
    const job = { id: randomUUID(), lease: randomUUID(), attempts: 1 };
    const { connectionId, conversation } = route;
    await transaction(async (client) => {
      await client.query(
        `WITH reserved AS (INSERT INTO delivery_outbox
        (id,tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,
         attempts,lease_id,lease_expires_at,channel_type,messaging_connection_id,messaging_conversation_record_id,
         messaging_conversation_id,messaging_message_id)
        VALUES ($1::uuid,$2,'17',$1::text,'Synthetic','text/plain',$1::text,'SENDING',1,$3,now()+interval '1 minute',
         'SMS',$4,$5,'test-thread','original') RETURNING id)
        INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state) SELECT $2,id,1,'SENDING' FROM reserved`,
        [job.id, tenantId, job.lease, connectionId, conversation],
      );
    });
    await transaction(async (client) => {
      const writer = createSmsSubmissionWriter(client, route, job);
      const data = {
        tenantId,
        connectionId,
        messageId: job.id,
        sender,
        submission: {
          recipient,
          partIds,
          outcome,
          errorCodes: outcome === "PARTIAL" ? ["4"] : [],
          retryable: false,
        },
      };
      await assert.rejects(
        writer({ ...data, tenantId: otherTenant }),
        /binding/,
      );
      await assert.rejects(writer({ ...data, sender: recipient }), /binding/);
      await writer(data);
      await writer(data);
      if (beforeCommit) await beforeCommit();
      const state = outcome === "ACCEPTED" ? "SENT" : "OUTCOME_UNKNOWN";
      await client.query(
        `UPDATE delivery_outbox SET state=$2,external_message_id=$3,lease_id=NULL,lease_expires_at=NULL
        WHERE id=$1`,
        [job.id, state, state === "SENT" ? partIds[0] : null],
      );
      await client.query(
        "UPDATE delivery_attempts SET state=$2,finished_at=now() WHERE delivery_id=$1",
        [job.id, state],
      );
    });
    return job.id;
  };
  const status = async (id) => {
    const sql = "SELECT state FROM delivery_outbox WHERE id=$1";
    return (await transaction((c) => c.query(sql, [id]))).rows[0].state;
  };
  const exportSms = (scope) =>
    privacyOperation(
      admin,
      privacy,
      tenantId,
      "EXPORT",
      scope,
      "smsDeliveries",
    );
  const at = "2026-02-01T00:00:00.000Z";
  const replayUntilMs = Date.parse("2099-01-01T00:00:00Z");
  try {
    const route = await seed(admin, tenantId, channel, "vonage-sms");
    const store = (binding = route, admit = assert.fail) =>
      createSmsWebhookStore(transaction, binding, admit);
    const receipt = (
      externalId,
      nonce,
      status = "delivered",
      binding = route,
      to = recipient,
    ) => {
      const event = {
        type: "PART_RECEIPT",
        externalId,
        nonce,
        replayUntilMs,
        status,
        from: sender,
        to,
        timestamp: at,
        errorCode: "0",
      };
      return store(binding).persistWebhook({ ...binding, event }, (stored) => {
        const value = normalizeVonageReceipt(event, stored, () => {
          throw new Error("Mismatch");
        });
        return value ? [{ type: "RECEIPT", receipt: value }] : [];
      });
    };
    const id = await submit(route, ["a", "b", "c"], "ACCEPTED", async () => {
      await assert.rejects(receipt("a", "race"), /Missing SMS submission/);
    });
    assert.deepEqual(
      (await Promise.all([receipt("a", "race"), receipt("a", "race")])).sort(),
      [false, true],
    );
    assert.equal(await status(id), "SENT");
    for (const patch of [
      { revisionId: randomUUID() },
      { connectionVersion: "1" },
      { routeVersion: "2" },
      { tenantId: otherTenant },
    ]) {
      await assert.rejects(
        receipt("b", "next", "delivered", { ...route, ...patch }),
        /binding/,
      );
    }
    await assert.rejects(
      receipt("b", "next", "delivered", route, sender),
      /Mismatch/,
    );
    await Promise.all([receipt("b", "next"), receipt("c", "last")]);
    assert.equal(await status(id), "DELIVERED");
    const projected = await transaction((c) =>
      c.query(
        "SELECT delivery_state,external_message_id FROM zammad_status_outbox WHERE delivery_id=$1",
        [id],
      ),
    );
    assert.deepEqual(projected.rows, [
      { delivery_state: "DELIVERED", external_message_id: "a" },
    ]);
    await receipt("b", "late", "failed");
    assert.equal(await status(id), "DELIVERED");
    const failure = await submit(route, ["x", "y"]);
    await receipt("x", "failure", "expired");
    await receipt("y", "after-failure");
    assert.equal(await status(failure), "FAILED_TERMINAL");
    const partial = await submit(route, ["part"], "PARTIAL");
    const unknown = await submit(route, ["uncertain"], "UNKNOWN");
    const empty = await submit(route, [], "UNKNOWN");
    await receipt("part", "partial");
    await receipt("uncertain", "unknown");
    for (const key of [partial, unknown, empty])
      assert.equal(await status(key), "OUTCOME_UNKNOWN");
    await assert.rejects(submit(route, ["a"]), { code: "23505" });
    const parts = (client) => client.query("SELECT * FROM sms_delivery_parts");
    assert.equal((await transaction(parts, otherTenant)).rowCount, 0);
    const inbound = {
      ...route,
      event: { type: "MESSAGE", nonce: "stop", replayUntilMs },
    };
    const normalize = () => [
      { type: "MESSAGE", message: { metadata: { smsOptOut: true } } },
    ];
    await assert.rejects(
      store(route, async () => {
        throw new Error("STOP failed");
      }).persistWebhook(inbound, normalize),
      /STOP failed/,
    );
    let admissions = 0;
    await assert.rejects(
      store().persistWebhook(
        { ...route, event: { ...inbound.event, replayUntilMs: 0 } },
        normalize,
      ),
      { code: "23514" },
    );
    const stop = store(route, async (client) => {
      assert.equal(client.getTransactionStatus(), "T");
      admissions++;
    });
    assert.equal(await stop.persistWebhook(inbound, normalize), true);
    assert.equal(await stop.persistWebhook(inbound, normalize), false);
    assert.equal(admissions, 1);
    const twilio = await seed(admin, tenantId, channel, "twilio-sms");
    const sid = "SM" + "a".repeat(32);
    const twilioId = await submit(twilio, [sid]);
    const lookup = await store(twilio).resolveDelivery({
      ...twilio,
      externalMessageId: sid,
    });
    assert.equal(lookup.recipient, recipient);
    assert.equal(lookup.messageId, twilioId);
    const sent = {
      messageId: twilioId,
      externalMessageId: sid,
      provider: twilio.provider,
      status: "SENT",
      receivedAt: at,
    };
    assert.equal(await store(twilio).persistReceipt(sent), true);
    assert.equal(await store(twilio).persistReceipt(sent), false);
    assert.equal(
      await store(twilio).persistReceipt({ ...sent, status: "FAILED" }),
      true,
    );
    assert.equal(
      await store(twilio).persistReceipt({ ...sent, status: "DELIVERED" }),
      false,
    );
    assert.equal(await status(twilioId), "FAILED_TERMINAL");
    const unifonic = await seed(admin, tenantId, channel, "unifonic-sms");
    const externalMessageId = "923456789012345678";
    const unifonicId = await submit(unifonic, [externalMessageId]);
    const dlr = {
      recipient,
      receipt: {
        externalMessageId,
        provider: unifonic.provider,
        status: "DELIVERED",
        receivedAt: at,
      },
    };
    await assert.rejects(
      store(unifonic).persistReceipt({ ...dlr, recipient: sender }),
      /binding/,
    );
    assert.equal(await store(unifonic).persistReceipt(dlr), true);
    assert.equal(await store(unifonic).persistReceipt(dlr), false);
    assert.equal(await status(unifonicId), "DELIVERED");
    // Changing the canonical address cannot redirect a receipt or participant export.
    await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        `UPDATE messaging_participant_addresses SET address_value=$2,
        address_sha256=encode(sha256(convert_to($2,'UTF8')),'hex') WHERE conversation_id=$1`,
        [route.conversation, sender],
      ),
    );
    await assert.rejects(
      receipt("a", "redirected", "delivered", route, sender),
      /Missing SMS submission/,
    );
    const records = await exportSms(recipient);
    assert.equal(records.length, 10);
    assert.deepEqual(
      records
        .filter((row) => row.delivery_id === failure)
        .map((row) => row.status),
      ["FAILED", "DELIVERED"],
    );
    assert.equal(
      records.find((row) => row.delivery_id === partial).status,
      "DELIVERED",
    );
    assert.equal(
      records.find((row) => row.delivery_id === empty).external_id,
      null,
    );
    assert.equal(await exportSms(sender), undefined);
    const audit = await admin.query(
      "SELECT * FROM audit_events WHERE tenant_id=$1 AND target_type='sms_delivery_parts'",
      [tenantId],
    );
    assert.ok(audit.rowCount > 0);
    for (const secret of [sender, recipient, sid, externalMessageId])
      assert.ok(!JSON.stringify(audit.rows).includes(secret));
    await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        "UPDATE messaging_messages SET retention_expires_at=now() WHERE conversation_id=$1",
        [twilio.conversation],
      ),
    );
    await privacyOperation(admin, privacy, tenantId, "RETENTION_SWEEP");
    assert.equal((await exportSms(recipient)).length, 9);
    await privacyOperation(admin, privacy, tenantId, "DELETE", recipient);
    assert.equal(await exportSms(recipient), undefined);
    assert.equal((await transaction(parts)).rowCount, 0);
  } finally {
    await privacy.close();
  }
}
