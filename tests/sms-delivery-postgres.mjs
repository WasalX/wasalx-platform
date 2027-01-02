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
const snapshot = `{"text":true,"direct":true,"groups":false,"media":false,"templates":false,
  "choices":"NONE","flows":false,"reactions":false,"location":false,"customerServiceWindowSeconds":null}`;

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
          jsonb_build_array(jsonb_build_object('type','PHONE','value',$5::text)),'TEXT',now() FROM thread,address RETURNING id
      )
      SELECT gateway.id AS "connectionId",revision.id AS "revisionId",route.id AS "routeId",thread.id AS conversation,
             message.id AS "sourceRecordId"
      FROM gateway,revision,route,thread,message`,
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
  const query = (sql, params) => transaction((c) => c.query(sql, params));
  const submit = async (route, partIds, options = {}) => {
    const { outcome = "ACCEPTED", beforeCommit, retry } = options;
    const job = {
      id: retry ?? randomUUID(),
      lease: randomUUID(),
      attempts: retry ? 2 : 1,
    };
    const { connectionId, conversation } = route;
    // Only an explicit quarantine decision requeues an uncertain send.
    if (retry)
      await query(
        "UPDATE delivery_outbox SET state='QUEUED' WHERE id=$1 AND state='OUTCOME_UNKNOWN'",
        [retry],
      );
    else
      await query(
        `INSERT INTO delivery_outbox
        (id,tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,
         channel_type,messaging_connection_id,messaging_conversation_record_id,messaging_conversation_id,messaging_message_id)
        VALUES ($1::uuid,$2,'17',$1::text,'Synthetic','text/plain',$1::text,'QUEUED','SMS',$3,$4,'test-thread',$5)`,
        [
          job.id,
          tenantId,
          connectionId,
          conversation,
          options.source ?? "original",
        ],
      );
    await query(
      `WITH reserved AS (UPDATE delivery_outbox SET state='SENDING',attempts=attempts+1,
        lease_id=$2,lease_expires_at=now()+interval '1 minute' WHERE id=$1 AND state='QUEUED'
        RETURNING tenant_id,id,attempts)
      INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state)
      SELECT tenant_id,id,attempts,'SENDING' FROM reserved`,
      [job.id, job.lease],
    );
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
      for (const patch of [{ tenantId: otherTenant }, { sender: recipient }])
        await assert.rejects(writer({ ...data, ...patch }), /binding/);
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
        "UPDATE delivery_attempts SET state=$2,finished_at=now() WHERE delivery_id=$1 AND attempt_number=$3",
        [job.id, state, job.attempts],
      );
    });
    return job.id;
  };
  const status = async (id) =>
    (await query("SELECT state FROM delivery_outbox WHERE id=$1", [id])).rows[0]
      .state;
  const operate = privacyOperation.bind(null, admin, privacy, tenantId);
  const exportSms = (scope) => operate("EXPORT", scope, "smsDeliveries");
  const expire = ({ conversation }) =>
    query(
      "UPDATE messaging_messages SET retention_expires_at=now() WHERE conversation_id=$1",
      [conversation],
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
      patch = {},
      to = recipient,
    ) => {
      const binding = { ...route, ...patch };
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
    const beforeCommit = () =>
      assert.rejects(receipt("a", "race"), /Missing SMS submission/);
    const id = await submit(route, ["a", "b", "c"], { beforeCommit });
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
      await assert.rejects(receipt("b", "next", "delivered", patch), /binding/);
    }
    await assert.rejects(
      receipt("b", "next", "delivered", {}, sender),
      /Mismatch/,
    );
    await Promise.all([receipt("b", "next"), receipt("c", "last")]);
    assert.equal(await status(id), "DELIVERED");
    const projected = await query(
      "SELECT delivery_state,external_message_id FROM zammad_status_outbox WHERE delivery_id=$1",
      [id],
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
    const partial = await submit(route, ["part"], { outcome: "PARTIAL" });
    const unknown = await submit(route, ["uncertain"], { outcome: "UNKNOWN" });
    const empty = await submit(route, [], { outcome: "UNKNOWN" });
    await receipt("part", "partial");
    await receipt("uncertain", "unknown", "buffered");
    for (const key of [partial, unknown, empty])
      assert.equal(await status(key), "OUTCOME_UNKNOWN");
    await submit(route, ["retry"], { retry: unknown });
    await receipt("uncertain", "old");
    assert.equal(await status(unknown), "SENT");
    await receipt("retry", "new");
    assert.equal(await status(unknown), "DELIVERED");
    await assert.rejects(submit(route, ["a"]), { code: "23505" });
    const parts = (client) => client.query("SELECT * FROM sms_delivery_parts");
    assert.equal((await transaction(parts, otherTenant)).rowCount, 0);
    const event = { type: "MESSAGE", nonce: "stop", replayUntilMs };
    const inbound = { ...route, event };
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
        { ...route, event: { ...event, replayUntilMs: 0 } },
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
    const twilioId = await submit(twilio, [sid], {
      source: twilio.sourceRecordId,
    });
    const lookup = await store(twilio).resolveDelivery({
      ...twilio,
      externalMessageId: sid,
    });
    assert.equal(lookup.recipient, recipient);
    assert.equal(lookup.messageId, twilioId);
    const twilioReceipt = (status) =>
      store(twilio).persistReceipt({
        messageId: twilioId,
        externalMessageId: sid,
        provider: twilio.provider,
        status,
        receivedAt: at,
      });
    assert.equal(await twilioReceipt("SENT"), true);
    assert.equal(await twilioReceipt("SENT"), false);
    assert.equal(await twilioReceipt("FAILED"), true);
    assert.equal(await twilioReceipt("DELIVERED"), false);
    assert.equal(await status(twilioId), "FAILED_TERMINAL");
    const unifonic = await seed(admin, tenantId, channel, "unifonic-sms");
    const externalMessageId = "923456789012345678";
    const earlier = "923456789012345677";
    const unifonicId = await submit(unifonic, [earlier], {
      outcome: "UNKNOWN",
    });
    await submit(unifonic, [externalMessageId], { retry: unifonicId });
    const persistDlr = store(unifonic).persistUnifonicWebhook("test-account");
    const callback = {
      ...unifonic,
      externalMessageId,
      recipient,
      accountId: "test-account",
      dedupeKey: "a".repeat(64),
    };
    const late = { ...callback, externalMessageId: earlier };
    const report = {
      provider: unifonic.provider,
      externalMessageId: earlier,
      receivedAt: at,
    };
    for (const result of ["DELIVERED", "FAILED"]) {
      assert.equal(
        await persistDlr(late, assert.fail, { ...report, status: result }),
        false,
      );
      assert.equal(await status(unifonicId), "SENT");
    }
    const oldPart = await query(
      "SELECT status FROM sms_delivery_parts WHERE delivery_id=$1 AND external_id=$2",
      [unifonicId, earlier],
    );
    assert.deepEqual(oldPart.rows, [{ status: "DELIVERED" }]);
    const dlr = (recipient) =>
      store(unifonic).persistReceipt({
        recipient,
        receipt: {
          externalMessageId,
          provider: unifonic.provider,
          status: "DELIVERED",
          receivedAt: at,
        },
      });
    await assert.rejects(dlr(sender), /binding/);
    assert.equal(await dlr(recipient), true);
    assert.equal(await dlr(recipient), false);
    await assert.rejects(
      persistDlr({ ...callback, accountId: "different" }, assert.fail),
      /binding/,
    );
    await assert.rejects(
      persistDlr({ ...callback, recipient: sender }, assert.fail),
      /binding/,
    );
    let previous;
    assert.equal(
      await persistDlr(callback, (stored) => {
        previous = stored;
        return [];
      }),
      false,
    );
    assert.equal(previous.messageId, unifonicId);
    assert.equal(previous.status, "DELIVERED");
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
      receipt("a", "redirected", "delivered", {}, sender),
      /Missing SMS submission/,
    );
    const records = await exportSms(recipient);
    assert.equal(records.length, 12);
    const evidence = (id) => records.filter((row) => row.delivery_id === id);
    assert.deepEqual(
      evidence(unknown).map((r) => [r.attempt_number, r.external_id, r.status]),
      [
        [1, "uncertain", "DELIVERED"],
        [2, "retry", "DELIVERED"],
      ],
    );
    assert.deepEqual(
      evidence(failure).map((row) => row.status),
      ["FAILED", "DELIVERED"],
    );
    assert.equal(evidence(partial)[0].status, "DELIVERED");
    assert.equal(evidence(empty)[0].external_id, null);
    assert.equal(await exportSms(sender), undefined);
    const audit = await admin.query(
      "SELECT * FROM audit_events WHERE tenant_id=$1 AND target_type='sms_delivery_parts'",
      [tenantId],
    );
    assert.ok(audit.rowCount > 0);
    for (const secret of [sender, recipient, sid, externalMessageId])
      assert.ok(!JSON.stringify(audit.rows).includes(secret));
    // A second row may use the original UUID as its external ID. Never
    // reinterpret a receipt using that second source.
    await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,
          sender_address_id,recipient_addresses,message_type,sent_at)
        SELECT tenant_id,conversation_id,id::text,direction,sender_address_id,recipient_addresses,message_type,sent_at
        FROM messaging_messages WHERE tenant_id=$1 AND id=$2`,
        [tenantId, twilio.sourceRecordId],
      ),
    );
    await assert.rejects(
      store(twilio).resolveDelivery({ ...twilio, externalMessageId: sid }),
      /Missing SMS submission/,
    );
    await expire(twilio);
    await operate("RETENTION_SWEEP");
    assert.equal((await exportSms(recipient)).length, 11);
    const blocked = { code: "DELIVERY_OUTCOME_UNRESOLVED" };
    await assert.rejects(operate("DELETE", recipient), blocked);
    await expire(route);
    await assert.rejects(operate("RETENTION_SWEEP"), blocked);
    assert.equal((await exportSms(recipient)).length, 11);
    await query(
      "UPDATE delivery_outbox SET state='SENT' WHERE state='OUTCOME_UNKNOWN'",
    );
    await operate("RETENTION_SWEEP");
    assert.equal((await exportSms(recipient)).length, 2);
    await operate("DELETE", recipient);
    assert.equal(await exportSms(recipient), undefined);
    assert.equal((await transaction(parts)).rowCount, 0);
  } finally {
    await privacy.close();
  }
}
