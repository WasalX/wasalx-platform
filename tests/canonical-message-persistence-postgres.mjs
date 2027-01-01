import { equal, deepEqual, rejects } from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { admitZammadMessage } from "../services/control-api/dist/messaging-intake.js";
import { channelCapabilitiesForProvider } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { smsSendingAllowed } from "../services/connector-worker/dist/services/connector-worker/src/sms-suppression.js";
import { admitVerifiedWebhookMessage } from "../services/connector-worker/dist/services/connector-worker/src/canonical-inbound.js";
import { persistCanonicalMessage } from "../services/connector-worker/dist/packages/core/src/canonical-message-persistence.js";

// Reuse the direct worker fixture's assigned WAHA line, transaction and role savepoints.
export async function verifyCanonicalMessagePersistence(client, fixture) {
  const { tenantId, foreignTenantId, userId, scoped, trial } = fixture;
  const { connectionId, direct, processDirect } = fixture;
  const worker = (run, tenant = tenantId) =>
    scoped(tenant, "wasalx_connector_worker", run);
  const read = async (sql, args = []) => (await client.query(sql, args)).rows;
  const asWorker = (sql, args, tenant) => worker(() => read(sql, args), tenant);
  const checkRows = async (sql, args, expected) =>
    deepEqual(await read(sql, args), expected);
  const repo = Object.create(InboundRepository.prototype);
  repo.tenant = (tenant, run) => worker(() => run(client), tenant);
  async function makeChannel(key) {
    const [row] = await read(
      `INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
      VALUES ($1,$2,'Synthetic channel') RETURNING id`,
      [tenantId, key],
    );
    return row.id;
  }
  const channel = await makeChannel("WHATSAPP");
  async function bind(provider, legacy, channelId = channel, config = {}) {
    const capabilities = channelCapabilitiesForProvider(
      legacy ? provider : "waha",
    );
    const [adapter] = await read(
      `INSERT INTO messaging_provider_adapters
        (tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
      VALUES ($1,$2,$3,'Synthetic provider',$4)
      ON CONFLICT (tenant_id,channel_type_id,provider_key) DO UPDATE SET state='ACTIVE'
      RETURNING id`,
      [tenantId, channelId, provider, capabilities],
    );
    const [{ id: connectionId }] = await read(
      `INSERT INTO messaging_connections
        (tenant_id,channel_type_id,provider_adapter_id,legacy_connection_id,name,secret_reference,state)
      VALUES ($1,$2,$3,$4,'Synthetic line','secret://synthetic/line','WORKING')
      RETURNING id`,
      [tenantId, channelId, adapter.id, legacy],
    );
    const [{ id: revisionId }] = await read(
      `INSERT INTO messaging_connection_revisions
        (tenant_id,connection_id,revision_no,state,capability_snapshot,activated_at,configuration)
      VALUES ($1,$2,1,'ACTIVE',$3,now(),$4) RETURNING id`,
      [tenantId, connectionId, capabilities, config],
    );
    await activate(revisionId, connectionId);
    return { tenantId, connectionId, revisionId, provider };
  }
  const activate = (revision, line) =>
    client.query(
      `UPDATE messaging_connections SET active_revision_id=$1,version=version+1
      WHERE tenant_id=$2 AND id=$3`,
      [revision, tenantId, line],
    );
  const audit = () =>
    read(
      "SELECT count(*) AS n FROM audit_events WHERE tenant_id=$1 AND action LIKE 'messaging.%'",
      [tenantId],
    );
  const projected = (id) =>
    asWorker(
      `SELECT m.message_type,m.text_content,m.direction,m.content,
        m.recipient_addresses,s.address_value,s.address_type,v.external_conversation_id,
        v.legacy_whatsapp_group_id,v.connection_id,n.external_message_id,
        m.retention_expires_at=m.sent_at+interval '7 days' AS expires
      FROM messaging_messages m
      JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
      JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id AND s.id=m.sender_address_id
        AND s.conversation_id=v.id
      JOIN normalized_messages n ON n.tenant_id=m.tenant_id AND n.id=m.legacy_normalized_message_id
      WHERE m.tenant_id=$1 AND m.external_message_id=$2`,
      [tenantId, id],
    );
  deepEqual(
    await asWorker(
      `SELECT current_user AS role, row_security_active('public.messaging_messages') AS secured`,
    ),
    [{ role: "wasalx_connector_worker", secured: true }],
  );
  const waha = await bind("waha", connectionId);
  const counters = { appended: 0 };
  equal((await processDirect(counters)).duplicate, false);
  const auditBeforeReplay = await audit();
  equal((await processDirect(counters)).duplicate, true);
  equal(counters.appended, 1);
  deepEqual(await audit(), auditBeforeReplay);
  deepEqual(await projected(direct.messageId), [
    {
      message_type: "TEXT",
      text_content: direct.input.text,
      direction: "INBOUND",
      content: { replyToExternalId: direct.quotedMessageId },
      recipient_addresses: [{ type: "EXTERNAL_ID", value: connectionId }],
      address_value: direct.senderId,
      address_type: "EXTERNAL_ID",
      external_conversation_id: direct.chatId,
      legacy_whatsapp_group_id: null,
      connection_id: waha.connectionId,
      external_message_id: direct.messageId,
      expires: null,
    },
  ]);
  await checkRows(
    "SELECT id FROM delivery_outbox WHERE tenant_id=$1 AND connection_id=$2",
    [tenantId, connectionId],
    [],
  );
  const metaLine = randomUUID(),
    groupId = randomUUID();
  const group = " " + "g".repeat(511);
  const captured = "m".repeat(512);
  await client.query(
    `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
    VALUES ($1,$2,'Synthetic group line','META','CLOUD_API','WORKING',$3)`,
    [metaLine, tenantId, `secret://${tenantId}/connections/${metaLine}/meta`],
  );
  await client.query(
    "UPDATE tenant_settings SET group_workspace_enabled=true WHERE tenant_id=$1",
    [tenantId],
  );
  async function capture(line, id, chat) {
    await client.query(
      `INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name)
    VALUES ($1,$2,$3,$4,'Synthetic group')`,
      [id, tenantId, line, chat],
    );
    await client.query(
      `INSERT INTO group_workspace_settings
      (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
    VALUES ($1,$2,true,'2027-01-01T00:00:00Z',7,'RESTRICTED',$3)`,
      [tenantId, id, userId],
    );
  }
  await capture(metaLine, groupId, group);
  async function inbox(provider, connectionId) {
    const id = randomUUID();
    const kind = provider === "meta" ? "messages" : "message";
    await client.query(
      `INSERT INTO event_inbox
      (id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
      VALUES ($1,$2,$3,$4,$5,$6,'{}',repeat('0',64),'PROCESSED')`,
      [id, tenantId, connectionId, provider.toUpperCase(), id, kind],
    );
    return { id, tenantId, connectionId, provider };
  }
  const event = await inbox("meta", metaLine);
  const message = {
    provider: "meta",
    connectionId: metaLine,
    groupId: group,
    participantId: "+15550101001",
    timestamp: "2027-01-01T00:00:00Z",
    text: "Test caption",
    quotedMessageId: "q".repeat(512),
    fromApi: false,
    fromMe: false,
    media: { type: "image", url: "https://example.invalid/private" },
  };
  const normalize = (messageId, changes = {}, capture = true) =>
    repo.normalize(event, { ...message, messageId, ...changes }, capture);
  equal(await normalize("unmapped"), "new");
  deepEqual(await projected("unmapped"), []);
  const meta = await bind("meta", metaLine);
  equal(await normalize("unmapped"), "resume");
  deepEqual(await projected("unmapped"), []);
  const beforeCapture = { timestamp: "2026-12-31T23:59:59Z" };
  equal(await normalize("before", beforeCapture), "skipped");
  await trial(async () => {
    await client.query(
      "UPDATE group_workspace_settings SET capture_enabled=false WHERE whatsapp_group_id=$1",
      [groupId],
    );
    equal(await normalize("excluded"), "skipped");
    equal(await normalize("case-only", {}, false), "new");
    deepEqual(await projected("case-only"), []);
  });
  equal(await normalize(captured), "new");
  equal(await normalize(captured), "resume");
  const replay = await inbox("meta", metaLine);
  const changed = { ...message, messageId: captured, text: "changed" };
  equal(await repo.normalize(replay, changed, true), "duplicate");
  deepEqual(await projected(captured), [
    {
      message_type: "MEDIA",
      text_content: "Test caption",
      content: { replyToExternalId: message.quotedMessageId },
      direction: "INBOUND",
      recipient_addresses: [{ type: "EXTERNAL_ID", value: group }],
      address_value: message.participantId,
      address_type: "PHONE",
      external_conversation_id: group,
      legacy_whatsapp_group_id: groupId,
      connection_id: meta.connectionId,
      external_message_id: captured,
      expires: true,
    },
  ]);
  const chat = "a".repeat(507) + "@g.us";
  await capture(connectionId, randomUUID(), chat);
  const wahaEvent = await inbox("waha", connectionId);
  // A full-width UTF-8 key fits the legacy index but not an extra tenant UUID.
  const wide = Array.from({ length: 820 }, (_, i) =>
    String.fromCharCode(0x4e00 + i),
  );
  const prefix = wide.join("") + "g".repeat(203);
  for (const suffix of ["a", "b"]) {
    const messageId = prefix + suffix;
    const route = { provider: "waha", connectionId, groupId: chat };
    const quotedMessageId = direct.messageId;
    const input = { ...message, ...route, messageId, quotedMessageId };
    equal(await repo.normalize(wahaEvent, input, true), "new");
    equal(await repo.normalize(wahaEvent, input, true), "resume");
    const rows = await projected(messageId);
    equal(rows.length, 1);
    equal(rows[0].external_message_id, messageId);
    equal(rows[0].external_conversation_id, chat);
    equal(rows[0].content.replyToExternalId, direct.messageId);
  }
  const normalized =
    "SELECT id FROM normalized_messages WHERE connection_id=$1 AND external_message_id=$2";
  const absent = (id) => checkRows(normalized, [metaLine, id], []);
  await trial(async () => {
    await bind("meta", metaLine);
    await rejects(normalize("ambiguous"), { code: "21000" });
    await absent("ambiguous");
  });
  await trial(async () => {
    // The tenant FK alone allows another connection's active revision.
    await activate(waha.revisionId, meta.connectionId);
    await rejects(normalize("stale"), /binding unavailable/u);
    await absent("stale");
  });
  await trial(async () => {
    await client.query(
      "UPDATE messaging_provider_adapters SET state='RETIRED' WHERE tenant_id=$1 AND provider_key='meta'",
      [tenantId],
    );
    await rejects(normalize("retired"), /binding unavailable/u);
  });
  await trial(async () => {
    const digest = createHash("sha256")
      .update(`WHATSAPP_GROUP\0${groupId}`)
      .digest("hex");
    await client.query(
      `INSERT INTO privacy_legal_holds(tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
      VALUES ($1,'WHATSAPP_GROUP',$2,$3,'Synthetic hold',$4)`,
      [tenantId, groupId, digest, userId],
    );
    deepEqual(
      await asWorker(
        `SELECT app.messaging_privacy_hold_active(tenant_id,'MESSAGING_MESSAGE',id) AS held
      FROM messaging_messages WHERE tenant_id=$1 AND external_message_id=$2`,
        [tenantId, captured],
      ),
      [{ held: true }],
    );
  });

  await trial(async () => {
    await client.query(
      "UPDATE messaging_channel_types SET channel_key='OTHER' WHERE id=$1",
      [channel],
    );
    await rejects(normalize("wrong-channel"), /binding unavailable/u);
  });
  const channelType = "SYNTHETIC";
  const generic = await makeChannel(channelType);
  const scope = { ...(await bind("synthetic", null, generic)), channelType };
  const asset = { type: "IMAGE", providerMediaId: "asset" };
  const canonical = {
    id: "logical-id",
    conversationId: "logical-chat",
    provider: "synthetic",
    externalId: "remote-item",
    direction: "INBOUND",
    sender: { type: "EMAIL", value: "tester@example.invalid" },
    recipients: [{ type: "USERNAME", value: "test-inbox" }],
    type: "COMMENT",
    text: "Synthetic comment",
    sentAt: message.timestamp,
    metadata: { token: "private" },
    mediaAttachments: [{ ...asset, url: "https://example.invalid/private" }],
  };
  await trial(async () => {
    const channelId = await makeChannel("EMAIL");
    const input = {
      id: "article",
      externalId: "article",
      conversationId: "shared-external-id",
      provider: "email",
      direction: "INBOUND",
      type: "TEXT",
      text: "Synthetic article",
      sender: canonical.sender,
      recipients: [{ type: "EMAIL", value: "support@example.invalid" }],
      sentAt: canonical.sentAt,
    };
    const [{ id: instanceId, expiry }] = await read(
      `SELECT id, floor(extract(epoch FROM clock_timestamp()))::bigint + 300 AS expiry
       FROM zammad_instances WHERE tenant_id=$1 AND state='WORKING'`,
      [tenantId],
    );
    const claims = {
      tenantId,
      instanceId,
      subject: instanceId,
      expiresAt: Number(expiry),
    };
    const db = {
      withTenant: (tenant, run) =>
        scoped(tenant, "wasalx_app", () => run(client)),
    };
    async function mailbox(mailboxId) {
      const { connectionId, revisionId } = await bind("email", null, channelId);
      const [{ version: connectionVersion }] = await read(
        `UPDATE messaging_connections SET provider_connection_id=$1,version=version+1
         WHERE tenant_id=$2 AND id=$3 RETURNING version`,
        [mailboxId, tenantId, connectionId],
      );
      const [{ id }] = await read(
        `INSERT INTO messaging_conversations
          (tenant_id,connection_id,channel_type_id,external_conversation_id)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [tenantId, connectionId, channelId, input.conversationId],
      );
      return {
        id,
        pin: { mailboxId, connectionId, revisionId, connectionVersion },
      };
    }
    const first = await mailbox("31");
    const second = await mailbox("32");
    const pin = { ...first.pin, ticketId: "101", teamId: "41" };
    const submit = (change = {}, service = {}, body = input) =>
      admitZammadMessage(
        db,
        { ...claims, ...service },
        { ...pin, ...change },
        body,
      );
    const denied = /intake unavailable/u;
    await rejects(submit(), denied);
    const [{ id: handoff }] = await read(
      `INSERT INTO messaging_ticket_handoffs
       (tenant_id,messaging_connection_id,messaging_conversation_id,channel_type_id,
        zammad_instance_id,zammad_ticket_id,zammad_group_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        tenantId,
        pin.connectionId,
        first.id,
        channelId,
        instanceId,
        pin.ticketId,
        pin.teamId,
      ],
    );
    const result = await submit();
    equal(result.inserted, true);
    equal(result.conversationId, first.id);
    deepEqual(await submit(), { ...result, inserted: false });
    await rejects(submit({}, { expiresAt: 1 }), denied);
    await rejects(submit({}, { tenantId: foreignTenantId }), denied);
    for (const change of [
      { ticketId: "102" },
      { mailboxId: second.pin.mailboxId },
      { teamId: "42" },
      { revisionId: second.pin.revisionId },
      { connectionVersion: "1" },
      { connectionId: second.pin.connectionId },
      second.pin,
    ])
      await rejects(submit(change), denied);
    await rejects(
      submit({}, {}, { ...input, conversationId: "missing" }),
      /conversation unavailable/u,
    );
    for (const change of [
      "state='DETACHED'",
      "zammad_group_id=NULL",
      "zammad_group_id='42'",
    ])
      await trial(async () => {
        await client.query(
          `UPDATE messaging_ticket_handoffs SET ${change} WHERE id=$1`,
          [handoff],
        );
        await rejects(submit(), denied);
      });
    await trial(async () => {
      await client.query(
        `UPDATE messaging_ticket_handoffs SET messaging_conversation_id=$2 WHERE id=$1`,
        [handoff, second.id],
      );
      await rejects(submit(), /conversation unavailable/u);
      await client.query(
        `UPDATE messaging_ticket_handoffs SET messaging_connection_id=$2 WHERE id=$1`,
        [handoff, second.pin.connectionId],
      );
      await rejects(submit(), denied);
      equal((await submit(second.pin)).conversationId, second.id);
    });
    await trial(async () => {
      const [{ version: connectionVersion }] = await read(
        `UPDATE messaging_connections SET provider_connection_id=NULL,version=version+1
         WHERE id=$1 RETURNING version`,
        [pin.connectionId],
      );
      await rejects(submit({ connectionVersion }), denied);
    });
    await trial(async () => {
      await client.query(
        "UPDATE messaging_provider_adapters SET provider_key='other' WHERE channel_type_id=$1",
        [channelId],
      );
      await rejects(submit(), denied);
    });
    await trial(async () => {
      await client.query(
        "UPDATE messaging_channel_types SET channel_key='OTHER' WHERE id=$1",
        [channelId],
      );
      await rejects(submit(), denied);
    });
    await trial(async () => {
      await client.query(
        "UPDATE zammad_instances SET state='DEGRADED' WHERE id=$1",
        [instanceId],
      );
      await rejects(submit(), denied);
    });
    await client.query(
      `UPDATE messaging_conversations SET state='CLOSED',closed_at=now(),version=version+1
       WHERE id=$1`,
      [first.id],
    );
    await rejects(submit(), /conversation unavailable/u);
    await rejects(
      submit({}, {}, { ...input, id: "new", externalId: "new" }),
      /conversation unavailable/u,
    );
    await checkRows(
      "SELECT conversation_id,id FROM messaging_messages WHERE conversation_id IN ($1,$2)",
      [first.id, second.id],
      [{ conversation_id: first.id, id: result.messageId }],
    );
  });
  await trial(async () => {
    const sender = "+15550101001";
    const sms = await bind("synthetic", null, await makeChannel("SMS"), {
      sender,
    });
    const [webhook] = await read(
      `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
       VALUES ($1,$2::uuid,encode(digest($2::uuid::text,'sha256'),'hex'),'synthetic')
       RETURNING id AS "routeId", version AS "routeVersion"`,
      [tenantId, sms.connectionId],
    );
    const route = {
      ...sms,
      ...webhook,
      channelType: "SMS",
      connectionVersion: "2",
      requestId: randomUUID(),
    };
    const peer = { type: "PHONE", value: "+15550101002" };
    const input = {
      id: "m",
      externalId: "m",
      direction: "INBOUND",
      type: "TEXT",
      provider: sms.provider,
      conversationId: peer.value,
      sender: peer,
      recipients: [{ type: "PHONE", value: sender }],
      sentAt: message.timestamp,
      text: "Hello",
    };
    const calls = [];
    const enqueueAutomation = async (tx, ids) => {
      equal(tx, client);
      calls.push(ids);
    };
    const submit = (change = {}, body = input) =>
      worker(() =>
        admitVerifiedWebhookMessage(client, { ...route, ...change }, body, {
          enqueueAutomation,
        }),
      );
    for (const change of [
      { routeVersion: "2" },
      { connectionVersion: "1" },
      { tenantId: foreignTenantId },
      { revisionId: meta.revisionId },
      { connectionId: meta.connectionId },
      { channelType: "OTHER" },
    ]) {
      await rejects(submit(change), /route unavailable/u);
    }
    const { messageId, conversationId, inserted } = await submit();
    equal(inserted, true);
    equal((await submit()).inserted, false);
    const allowed = () =>
      worker(() => smsSendingAllowed(client, tenantId, peer.value));
    equal(await allowed(), true);
    const stop = { ...input, id: "stop", externalId: "stop", text: "STOP" };
    await trial(async () => {
      equal((await submit({}, stop)).suppressed, true);
      equal(await allowed(), false);
      equal((await submit({}, stop)).inserted, false);
    });
    equal(await allowed(), true);
    equal((await submit({}, stop)).inserted, true);
    deepEqual(calls, [{ messageId, conversationId }]);
  });
  await trial(async () => {
    const chat = {
      ...(await bind("web-chat", null, await makeChannel("WEB_CHAT"))),
      channelType: "WEB_CHAT",
      timestampSource: "SERVER_RECEIPT",
    };
    const input = {
      ...canonical,
      provider: chat.provider,
      type: "TEXT",
      sender: { type: "EXTERNAL_ID", value: "visitor" },
    };
    const submit = (change = {}, binding = chat) =>
      scoped(tenantId, "wasalx_app", () =>
        persistCanonicalMessage(client, binding, { ...input, ...change }),
      );
    const first = await submit();
    const later = { sentAt: "2027-01-01T00:03:00Z" };
    deepEqual(await submit(later), { ...first, inserted: false });
    await rejects(submit({ ...later, text: "conflict" }), /identity conflict/u);
    await copyRedacted(first);
    await rejects(
      submit({ id: "removed", externalId: "removed", text: "changed" }),
      /identity conflict/u,
    );
    await rejects(
      submit({}, { ...chat, validUntil: new Date(0) }),
      /binding unavailable/u,
    );
    await checkRows(
      "SELECT sent_at=$2 AS original FROM messaging_messages WHERE id=$1",
      [first.messageId, input.sentAt],
      [{ original: true }],
    );
  });
  const conversation = {
    id: canonical.conversationId,
    externalId: "remote-chat",
    provider: scope.provider,
    channelType: scope.channelType,
    participants: [
      { address: canonical.sender },
      { address: { type: "EXTERNAL_ID", value: "participant" } },
    ],
    createdAt: canonical.sentAt,
    updatedAt: canonical.sentAt,
  };
  const write = (change = {}, binding = scope) => {
    const input = { ...canonical, ...change };
    return worker(() =>
      persistCanonicalMessage(client, binding, input, conversation),
    );
  };
  const result = await write();
  equal(result.inserted, true);
  const before = await audit();
  deepEqual(await write(), { ...result, inserted: false });
  await rejects(
    write({ sentAt: "2027-01-01T00:03:00Z" }),
    /identity conflict/u,
  );
  await rejects(write({ text: "conflicting replay" }), /identity conflict/u);
  const stale = { ...scope, revisionId: meta.revisionId };
  const foreign = { ...scope, tenantId: foreignTenantId };
  await rejects(write({}, stale), /binding unavailable/u);
  await rejects(write({}, foreign), /tenant write unavailable/u);
  deepEqual(await audit(), before);
  const lookup = "SELECT id FROM messaging_messages WHERE id=$1";
  deepEqual(await asWorker(lookup, [result.messageId], foreignTenantId), []);
  await checkRows(
    `SELECT v.external_conversation_id,m.message_type,m.content,
    (SELECT count(*)::int FROM messaging_participant_addresses WHERE conversation_id=v.id) AS participants
    FROM messaging_messages m JOIN messaging_conversations v ON m.conversation_id=v.id WHERE m.id=$1`,
    [result.messageId],
    [
      {
        external_conversation_id: "remote-chat",
        message_type: "COMMENT",
        content: { mediaAttachments: [asset] },
        participants: 3,
      },
    ],
  );
  async function copyRedacted({ messageId }) {
    await client.query(
      `INSERT INTO messaging_messages
      (tenant_id,conversation_id,external_message_id,direction,sender_address_id,recipient_addresses,message_type,sent_at,redacted_at,content)
    SELECT tenant_id,conversation_id,'removed',direction,sender_address_id,recipient_addresses,message_type,sent_at,now(),'{"redacted":true}'
    FROM messaging_messages WHERE id=$1`,
      [messageId],
    );
  }
  await copyRedacted(result);
  equal((await write({ externalId: "removed" })).inserted, false);
  await checkRows(
    "SELECT text_content,content FROM messaging_messages WHERE conversation_id=$1 AND external_message_id='removed'",
    [result.conversationId],
    [{ text_content: null, content: { redacted: true } }],
  );
  await write({ externalId: "older", sentAt: "2026-12-31T23:59:59Z" });
  await checkRows(
    `SELECT last_message_at=$2::timestamptz AS current,version::int,
    (SELECT count(*)::int FROM messaging_participant_addresses WHERE conversation_id=$1) AS participants
    FROM messaging_conversations WHERE id=$1`,
    [result.conversationId, canonical.sentAt],
    [{ current: true, version: 2, participants: 3 }],
  );
}
