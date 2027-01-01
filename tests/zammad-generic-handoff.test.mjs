import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from "../services/control-api/node_modules/@nestjs/common/index.js";
import { SignJWT } from "jose";
import { ChannelCapabilitiesSchema } from "../packages/core/dist/messaging-contract.js";
import { ServiceAuthService } from "../services/control-api/dist/service-auth.service.js";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";
import { parseMigrationReview } from "../scripts/release/migration-format.mjs";

const tenantA = "10000000-0000-4000-8000-000000000001";
const tenantB = "20000000-0000-4000-8000-000000000002";
const instanceA = "11000000-0000-4000-8000-000000000001";
const instanceB = "22000000-0000-4000-8000-000000000002";
const neutralConnTelegram = "31000000-0000-4000-8000-000000000001";
const neutralConvTelegram = "32000000-0000-4000-8000-000000000001";
const neutralConnSlack = "31000000-0000-4000-8000-000000000002";
const neutralConvSlack = "32000000-0000-4000-8000-000000000002";
const foreignConnB = "41000000-0000-4000-8000-000000000002";
const legacyWahaConn = "12000000-0000-4000-8000-000000000001";
const legacyMetaConn = "12000000-0000-4000-8000-000000000002";
const legacyBindingId = "15000000-0000-4000-8000-000000000001";
const legacyBotConvId = "16000000-0000-4000-8000-000000000001";
const signingSecret = "zammad-generic-handoff-test-secret-0123456789";
const secretRef = `secret://tenants/${tenantA}/zammad/service`;

const directCapabilities = ChannelCapabilitiesSchema.parse({
  text: true,
  media: false,
  location: false,
  choices: "NONE",
  templates: false,
  flows: false,
  reactions: false,
  direct: true,
  groups: false,
  customerServiceWindowSeconds: 3600,
});
const handoffId = "51000000-0000-4000-8000-000000000001";
const sourceId = "52000000-0000-4000-8000-000000000001";
const revisionId = "53000000-0000-4000-8000-000000000001";
const handoffFixture = (overrides = {}) => ({
  tenant_id: tenantA,
  zammad_instance_id: instanceA,
  zammad_ticket_id: "501",
  zammad_group_id: "4",
  messaging_connection_id: neutralConnTelegram,
  connection_id: null,
  messaging_conversation_record_id: neutralConvTelegram,
  external_conversation_id: "tg-chat-987654",
  channel_type: "TELEGRAM",
  provider_key: "telegram",
  mc_state: "WORKING",
  ct_state: "ACTIVE",
  adapter_state: "ACTIVE",
  conv_state: "OPEN",
  handoff_state: "OPEN",
  ...overrides,
});

const wahaBindingFixture = () => ({
  tenant_id: tenantA,
  connection_id: legacyWahaConn,
  external_group_id: "1203630001@g.us",
  ticket_id: "42",
  zammad_group_id: "4",
  row: {
    connection_id: legacyWahaConn,
    binding_id: legacyBindingId,
    group_workspace_group_id: null,
    bot_conversation_id: null,
    external_chat_id: null,
    provider: "WAHA",
    agent_prefix: "Support:",
    agent_identity_placement: "HEADER",
    media_enabled: true,
  },
});

const outboundPayload = (overrides = {}) => ({
  tenant_id: tenantA,
  connection_id: neutralConnTelegram,
  ticket_id: 501,
  article_id: 901,
  body: "Reply text",
  content_type: "text/plain",
  idempotency_key: "zammad:default:501:901",
  internal: false,
  agent: { id: 17, display_name: "Support Agent" },
  ...overrides,
});

async function issueToken(scope, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({
    tenant_id: tenantA,
    instance_id: instanceA,
    scope,
    zammad_user_id: "17",
    zammad_membership_revision: 8,
    zammad_group_ids: ["4"],
    zammad_group_admin: false,
    ...overrides,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("wasalx-zammad")
    .setAudience("wasalx-control")
    .setSubject(instanceA)
    .setIssuedAt(now)
    .setExpirationTime(now + 120)
    .setJti(randomUUID())
    .sign(new TextEncoder().encode(signingSecret));
  return `Bearer ${jwt}`;
}

function createAuthService() {
  const consumed = new Set();
  const rows = async (tenantId, sql, values) => {
    assert.equal(tenantId, tenantA);
    if (sql.includes("FROM native_membership_projections"))
      return [{ allowed: true, revision: 8, role: "agent" }];
    assert.match(sql, /service_secret_reference/u);
    return values[1] === instanceA
      ? [
          {
            id: instanceA,
            tenant_id: tenantA,
            service_secret_reference: secretRef,
          },
        ]
      : [];
  };
  return new ServiceAuthService(
    {
      rows,
      withTenant: async (_tenant, operation) =>
        operation({
          query: async (sql, values = []) => ({
            rows: sql.includes("zammad_service_assertion_jtis")
              ? consumed.has(values[2])
                ? []
                : (consumed.add(values[2]), [{ jti: values[2] }])
              : await rows(tenantA, sql, values),
          }),
        }),
    },
    {
      resolveSigningSecret: async (reference, owner) => {
        assert.equal(reference, secretRef);
        assert.deepEqual(owner, { tenantId: tenantA, instanceId: instanceA });
        return signingSecret;
      },
    },
  );
}

/** In-memory SQL fixture modeling tenant-scoped neutral handoffs, legacy WhatsApp routes, and delivery_outbox. */
function createOutboxHarness({
  neutralHandoffs = [],
  readiness,
  source = {},
  policy = {},
  legacyBindings = [],
  legacyDirectConversations = [],
} = {}) {
  const deliveries = new Map();
  const queries = [];
  const wakes = [];

  const client = {
    query: async (sql, values = []) => {
      queries.push({ sql, values });
      if (sql.includes("pg_advisory_xact_lock"))
        return { rows: [], rowCount: 1 };
      if (sql.includes("FROM ticket_event_executions execution"))
        return { rows: [], rowCount: 0 };
      if (sql.includes("FROM messaging_ticket_handoffs handoff")) {
        const [
          tenantId,
          instanceId,
          ticketId,
          connectionId,
          externalConvId,
          groupIds,
          groupAdmin,
        ] = values;
        const normalizedConn = String(connectionId).toLowerCase();
        const match = neutralHandoffs.find(
          (h) =>
            h.tenant_id === tenantId &&
            h.zammad_instance_id === instanceId &&
            h.zammad_ticket_id === ticketId &&
            (h.messaging_connection_id.toLowerCase() === normalizedConn ||
              h.connection_id?.toLowerCase() === normalizedConn) &&
            h.external_conversation_id === externalConvId &&
            h.mc_state === "WORKING" &&
            h.ct_state === "ACTIVE" &&
            h.adapter_state === "ACTIVE" &&
            h.conv_state === "OPEN" &&
            ["OPEN", "RESOLVED"].includes(h.handoff_state) &&
            ((h.zammad_group_id !== null &&
              groupIds.includes(h.zammad_group_id)) ||
              (h.zammad_group_id === null && groupAdmin === true)),
        );
        return {
          rows: match
            ? [
                {
                  handoff_id: handoffId,
                  native_group_id: match.zammad_group_id,
                  messaging_connection_id: match.messaging_connection_id,
                  connection_id: match.connection_id ?? null,
                  messaging_conversation_record_id:
                    match.messaging_conversation_record_id,
                  external_conversation_id: match.external_conversation_id,
                  channel_type: match.channel_type,
                  provider_key: match.provider_key,
                },
              ]
            : [],
        };
      }
      if (
        sql.includes(
          "SELECT delivery.id,delivery.state,delivery.manual_retry_allowed",
        )
      )
        return {
          rows: [
            {
              id: values[1],
              state: "FAILED_RETRYABLE",
              neutral_reply: true,
            },
          ],
        };
      if (sql.includes("FROM audit_events")) return { rows: [] };
      if (sql.includes("app.lock_current_operator_principal")) {
        assert.deepEqual(values.slice(4, 8), [instanceA, "17", 8, "4"]);
        return {
          rows: policy.missing
            ? []
            : [
                {
                  role: "agent",
                  capabilities: directCapabilities,
                  revision_id: revisionId,
                  source_id: sourceId,
                  connection_version: "2",
                  inbound_text: "Hello",
                  peer: "+12025550124",
                  destination: "+12025550125",
                  ...source,
                },
              ],
        };
      }
      if (sql.includes("app.lock_zammad_reply_source")) {
        assert.deepEqual(values, [handoffId, sourceId]);
        return { rows: [{ valid: policy.completed ?? true }] };
      }
      if (sql.includes("app.sms_sending_allowed")) {
        assert.deepEqual(values, [tenantA, "+12025550124"]);
        return { rows: [{ allowed: policy.sms }] };
      }
      if (sql.includes("app.platform_sending_enabled")) {
        return { rows: [{ allowed: policy.allowed ?? true }] };
      }
      if (sql.includes("JOIN group_bindings b")) {
        const [tenantId, connectionId, groupId, , groupIds, , ticketId] =
          values;
        const match = legacyBindings.find(
          (item) =>
            item.tenant_id === tenantId &&
            item.connection_id.toLowerCase() ===
              String(connectionId).toLowerCase() &&
            item.external_group_id === groupId &&
            item.ticket_id === ticketId &&
            groupIds.includes(item.zammad_group_id),
        );
        return { rows: match ? [match.row] : [] };
      }
      if (sql.includes("JOIN group_workspace_settings workspace"))
        return { rows: [] };
      if (
        sql.includes("FROM bot_conversations conversation") &&
        sql.includes("JOIN bot_assignments")
      ) {
        const [tenantId, connectionId, chatId, ticketId] = values;
        const match = legacyDirectConversations.find(
          (item) =>
            item.tenant_id === tenantId &&
            item.connection_id.toLowerCase() ===
              String(connectionId).toLowerCase() &&
            item.external_chat_id === chatId &&
            item.ticket_id === ticketId,
        );
        return { rows: match ? [match.row] : [] };
      }
      if (
        sql.includes(
          "jsonb_typeof(version.definition->'keepOpenPolicy')='object' AS enabled",
        )
      )
        return { rows: [{ enabled: false }] };
      if (sql.includes("app.meta_customer_window_open"))
        return { rows: [{ open: true }] };
      if (
        sql.includes("FROM message_links") ||
        sql.includes("FROM case_correlations") ||
        sql.includes("SELECT reply_to_message_id FROM delivery_outbox")
      )
        return { rows: [] };
      if (
        sql.includes("FROM delivery_outbox delivery LEFT JOIN delivery_media")
      ) {
        const existing = deliveries.get(`${values[0]}:${values[1]}`);
        return {
          rows: existing
            ? [
                {
                  id: existing.id,
                  state: existing.state,
                  request_sha256: existing.request_sha256,
                  message_text: existing.message_body,
                  participant_name: existing.agent_display_name,
                  provider_timestamp: existing.created_at,
                  media_filename: null,
                  media_mime_type: null,
                  media_available: null,
                },
              ]
            : [],
        };
      }
      if (sql.includes("INSERT INTO delivery_outbox")) {
        const row = {
          id: `delivery-${deliveries.size + 1}`,
          tenant_id: values[0],
          connection_id: values[1],
          group_binding_id: values[2],
          group_workspace_group_id: values[3],
          bot_conversation_id: values[4],
          external_chat_id: values[5],
          zammad_ticket_id: values[6],
          zammad_article_id: values[7],
          message_body: values[8],
          content_type: values[9],
          reply_to_message_id: values[10],
          idempotency_key: values[11],
          request_sha256: values[12],
          agent_display_name: values[13],
          direct_origin: values[18],
          delivery_origin: values[19],
          channel_type: values[26],
          messaging_conversation_id: values[27],
          messaging_message_id: values[28],
          messaging_connection_id: values[29],
          messaging_conversation_record_id: values[30],
          state: "QUEUED",
          created_at: "2027-01-01T00:00:00.000Z",
        };
        const key = `${row.tenant_id}:${row.idempotency_key}`;
        if (deliveries.has(key)) return { rows: [] };
        deliveries.set(key, row);
        return {
          rows: [
            {
              id: row.id,
              state: row.state,
              message_text: row.message_body,
              participant_name: row.agent_display_name,
              provider_timestamp: row.created_at,
            },
          ],
        };
      }
      throw new Error(`Unexpected SQL in test harness: ${sql}`);
    },
  };

  const database = {
    rows: async (_tenant, sql) =>
      sql.includes("FROM zammad_instances") ? [{ id: instanceA }] : [],
    withTenant: async (_tenant, operation) => operation(client),
  };

  const controller = new ZammadInternalController(
    database,
    createAuthService(),
    {
      wake: async (tenant) => {
        wakes.push(tenant);
      },
    },
    undefined,
    undefined,
    readiness,
  );
  return { controller, deliveries, queries, wakes };
}

test("(a) neutral non-WhatsApp handoff succeeds without WhatsApp group_id or group_bindings", async () => {
  const { controller, deliveries, queries, wakes } = createOutboxHarness({
    readiness: { canSend: async () => true },
    neutralHandoffs: [
      handoffFixture(),
      handoffFixture({
        zammad_ticket_id: "502",
        messaging_connection_id: neutralConnSlack,
        messaging_conversation_record_id: neutralConvSlack,
        external_conversation_id: "C01234567",
        channel_type: "SLACK",
        provider_key: "slack",
      }),
    ],
  });

  const telegramResult = await controller.outbound(
    await issueToken("zammad:outbound"),
    outboundPayload({
      instance_id: instanceA,
      channel: "TELEGRAM",
      conversation_id: "tg-chat-987654",
      message_id: "tg-msg-42",
      native_group_id: "4",
      body: "Hello from Zammad to Telegram",
      idempotency_key: "zammad:telegram:501:901",
    }),
  );
  assert.equal(telegramResult.id, "delivery-1");
  assert.equal(telegramResult.state, "QUEUED");
  assert.deepEqual(wakes, [tenantA]);
  assert.equal(
    queries.some(
      (q) =>
        q.sql.includes("JOIN group_bindings") ||
        q.sql.includes("JOIN bot_assignments"),
    ),
    false,
  );

  assert.ok(
    queries.some((q) =>
      q.sql.includes("NOT EXISTS (SELECT FROM bot_conversations"),
    ),
  );
  const storedTelegram = deliveries.get(`${tenantA}:zammad:telegram:501:901`);
  assert.equal(storedTelegram.connection_id, null);
  assert.equal(storedTelegram.group_binding_id, null);
  assert.equal(storedTelegram.group_workspace_group_id, null);
  assert.equal(storedTelegram.bot_conversation_id, null);
  assert.equal(storedTelegram.messaging_connection_id, neutralConnTelegram);
  assert.equal(
    storedTelegram.messaging_conversation_record_id,
    neutralConvTelegram,
  );
  assert.equal(storedTelegram.channel_type, "TELEGRAM");
  assert.equal(storedTelegram.messaging_conversation_id, "tg-chat-987654");
  assert.equal(storedTelegram.messaging_message_id, "tg-msg-42");
  assert.equal(storedTelegram.delivery_origin, "TICKET");

  // A source is mandatory for new sends, even for an otherwise matching ticket.
  await assert.rejects(
    controller.outbound(
      await issueToken("zammad:outbound"),
      outboundPayload({
        connection_id: neutralConnSlack,
        channel: "SLACK",
        conversation_id: "C01234567",
        ticket_id: 502,
        article_id: 902,
        native_group_id: "4",
      }),
    ),
    { status: 409 },
  );
  assert.equal(deliveries.size, 1);
  const slackResult = await controller.outbound(
    await issueToken("zammad:outbound"),
    outboundPayload({
      connection_id: neutralConnSlack,
      channel: "SLACK",
      conversation_id: "C01234567",
      ticket_id: 502,
      article_id: 902,
      body: "Hello Slack",
      message_id: "slack-source",
      native_group_id: "4",
      idempotency_key: "zammad:slack:502:902",
    }),
  );
  assert.equal(slackResult.id, "delivery-2");
  assert.equal(
    deliveries.get(`${tenantA}:zammad:slack:502:902`).messaging_message_id,
    "slack-source",
  );

  // Neutral preflight and reply-preview work without WhatsApp group_id.
  assert.deepEqual(
    await controller.outboundPreflight(
      await issueToken("zammad:outbound"),
      neutralConnTelegram,
      undefined,
      "501",
      undefined,
      "TELEGRAM",
      "tg-chat-987654",
      "tg-msg-42",
      "4",
    ),
    { available: true, keep_open: false, direct_text_reply: true },
  );
  assert.deepEqual(
    await controller.replyPreview(await issueToken("zammad:outbound"), {
      tenant_id: tenantA,
      connection_id: neutralConnTelegram,
      channel: "TELEGRAM",
      conversation_id: "tg-chat-987654",
      ticket_id: 501,
      body: "Preview neutral reply",
      content_type: "text/plain",
      has_attachments: false,
      agent: { id: 17, display_name: "Support Agent" },
    }),
    { text: "Preview neutral reply", replyToMessageId: null },
  );
});

test("(b) invalid inputs, cross-tenant/ticket mismatches, and channel/provider mismatches fail closed", async () => {
  const { controller, deliveries, queries, wakes } = createOutboxHarness({
    neutralHandoffs: [
      handoffFixture({
        messaging_connection_id: neutralConnSlack,
        messaging_conversation_record_id: neutralConvSlack,
        external_conversation_id: "C01234567",
        channel_type: "SLACK",
        provider_key: "slack",
      }),
      handoffFixture({
        tenant_id: tenantB,
        zammad_instance_id: instanceB,
        messaging_connection_id: foreignConnB,
        messaging_conversation_record_id:
          "42000000-0000-4000-8000-000000000002",
        external_conversation_id: "tg-foreign-1",
      }),
    ],
    legacyBindings: [wahaBindingFixture()],
  });
  const base = outboundPayload({
    connection_id: neutralConnSlack,
    idempotency_key: "zammad:invalid:1",
  });

  for (const invalidPayload of [
    { ...base },
    { ...base, channel: "SLACK" },
    { ...base, conversation_id: "C01234567" },
    { ...base, message_id: "m1" },
    { ...base, channel: "slack", conversation_id: "C01234567" },
    { ...base, channel: "1SLACK", conversation_id: "C01234567" },
    { ...base, channel: "SLACK", conversation_id: "  C01234567  " },
    { ...base, channel: "SLACK", conversation_id: "C012\n345" },
    { ...base, channel: "SLACK", conversation_id: "C01234567", message_id: "" },
    {
      ...base,
      channel: "SLACK",
      conversation_id: "C01234567",
      group_id: "DIFFERENT",
    },
  ]) {
    await assert.rejects(
      async () =>
        controller.outbound(
          await issueToken("zammad:outbound"),
          invalidPayload,
        ),
      BadRequestException,
    );
  }

  // Tenant/instance mismatch -> 401.
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...base,
        tenant_id: tenantB,
        channel: "TELEGRAM",
        conversation_id: "tg-foreign-1",
      }),
    UnauthorizedException,
  );
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...base,
        instance_id: instanceB,
        channel: "SLACK",
        conversation_id: "C01234567",
      }),
    UnauthorizedException,
  );

  // Cross-tenant connection, unbound ticket, and unauthorized Zammad group -> 404.
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...base,
        connection_id: foreignConnB,
        channel: "TELEGRAM",
        conversation_id: "tg-foreign-1",
      }),
    NotFoundException,
  );
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...base,
        ticket_id: 999,
        channel: "SLACK",
        conversation_id: "C01234567",
      }),
    NotFoundException,
  );
  await assert.rejects(
    async () =>
      controller.outbound(
        await issueToken("zammad:outbound", {
          zammad_group_ids: ["99"],
          zammad_group_admin: false,
        }),
        { ...base, channel: "SLACK", conversation_id: "C01234567" },
      ),
    NotFoundException,
  );

  // Channel mismatch against bound Slack connection -> 400.
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...base,
        channel: "TELEGRAM",
        conversation_id: "C01234567",
      }),
    (error) =>
      error instanceof BadRequestException &&
      /Channel does not match/u.test(error.message),
  );

  // Legacy WAHA connection called with non-WhatsApp channel never routes to WhatsApp.
  const before = queries.length;
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...base,
        connection_id: legacyWahaConn,
        group_id: "1203630001@g.us",
        channel: "TELEGRAM",
        conversation_id: "1203630001@g.us",
        ticket_id: 42,
      }),
    NotFoundException,
  );
  assert.equal(
    queries.slice(before).some((q) => q.sql.includes("JOIN group_bindings")),
    false,
  );
  assert.equal(deliveries.size, 0);
  assert.equal(wakes.length, 0);
});

test("(c) idempotent retries return existing delivery while conflicting payloads fail closed with 409", async () => {
  const { controller, deliveries } = createOutboxHarness({
    readiness: { canSend: async () => true },
    neutralHandoffs: [handoffFixture()],
    legacyBindings: [wahaBindingFixture()],
  });

  const genericBody = outboundPayload({
    channel: "TELEGRAM",
    conversation_id: "tg-chat-987654",
    message_id: "tg-msg-1",
    native_group_id: "4",
    body: "Original neutral reply",
    idempotency_key: "zammad:generic:501:901",
  });
  const firstGeneric = await controller.outbound(
    await issueToken("zammad:outbound"),
    genericBody,
  );
  const replayGeneric = await controller.outbound(
    await issueToken("zammad:outbound"),
    {
      ...genericBody,
      connection_id: neutralConnTelegram.toUpperCase(),
    },
  );
  assert.equal(replayGeneric.id, firstGeneric.id);
  assert.equal(deliveries.size, 1);

  for (const conflicting of [
    { ...genericBody, message_id: "tg-msg-2-drifted" },
    { ...genericBody, body: "Mutated body" },
  ]) {
    await assert.rejects(
      async () =>
        controller.outbound(await issueToken("zammad:outbound"), conflicting),
      (error) =>
        error instanceof ConflictException && error.getStatus() === 409,
    );
  }

  const legacyBody = outboundPayload({
    connection_id: legacyWahaConn,
    group_id: "1203630001@g.us",
    ticket_id: 42,
    article_id: 9,
    body: "Legacy WAHA reply",
    idempotency_key: "zammad:legacy:42:9",
  });
  const expectedLegacySha = createHash("sha256")
    .update(
      JSON.stringify({
        connectionId: legacyWahaConn,
        groupId: "1203630001@g.us",
        ticketId: "42",
        body: "Legacy WAHA reply",
        contentType: "text/plain",
        replyToMessageId: null,
        agentId: "17",
        agentDisplayName: "Support Agent",
        articleId: "9",
        idempotencyKey: "zammad:legacy:42:9",
        attachments: [],
      }),
    )
    .digest("hex");

  const firstLegacy = await controller.outbound(
    await issueToken("zammad:outbound"),
    legacyBody,
  );
  assert.equal(
    deliveries.get(`${tenantA}:zammad:legacy:42:9`).request_sha256,
    expectedLegacySha,
  );
  const replayLegacy = await controller.outbound(
    await issueToken("zammad:outbound"),
    legacyBody,
  );
  assert.equal(replayLegacy.id, firstLegacy.id);
  assert.equal(deliveries.size, 2);

  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...legacyBody,
        channel: "WHATSAPP",
        conversation_id: "1203630001@g.us",
        message_id: "wamid.1",
      }),
    (error) => error instanceof ConflictException && error.getStatus() === 409,
  );
});

test("(d) legacy WAHA group, dual-field WhatsApp group, and Meta direct conversations continue working", async () => {
  const { controller, deliveries, wakes } = createOutboxHarness({
    legacyBindings: [wahaBindingFixture()],
    legacyDirectConversations: [
      {
        tenant_id: tenantA,
        connection_id: legacyMetaConn,
        external_chat_id: "15558880100",
        ticket_id: "77",
        row: {
          connection_id: legacyMetaConn,
          binding_id: null,
          group_workspace_group_id: null,
          bot_conversation_id: legacyBotConvId,
          external_chat_id: "15558880100",
          provider: "META",
          agent_prefix: "Agent:",
          agent_identity_placement: "FOOTER",
          media_enabled: true,
        },
      },
    ],
  });

  await controller.outbound(
    await issueToken("zammad:outbound"),
    outboundPayload({
      connection_id: legacyWahaConn,
      group_id: "1203630001@g.us",
      ticket_id: 42,
      article_id: 10,
      body: "WAHA group reply",
      idempotency_key: "zammad:waha:42:10",
    }),
  );
  const wahaRow = deliveries.get(`${tenantA}:zammad:waha:42:10`);
  assert.equal(wahaRow.connection_id, legacyWahaConn);
  assert.equal(wahaRow.group_binding_id, legacyBindingId);
  assert.equal(wahaRow.channel_type, null);
  assert.equal(wahaRow.messaging_connection_id, null);

  await controller.outbound(
    await issueToken("zammad:outbound"),
    outboundPayload({
      connection_id: legacyWahaConn,
      group_id: "1203630001@g.us",
      channel: "WHATSAPP",
      conversation_id: "1203630001@g.us",
      message_id: "wamid.group.1",
      ticket_id: 42,
      article_id: 11,
      body: "WAHA dual-field reply",
      idempotency_key: "zammad:waha-dual:42:11",
    }),
  );
  const dualRow = deliveries.get(`${tenantA}:zammad:waha-dual:42:11`);
  assert.equal(dualRow.group_binding_id, legacyBindingId);
  assert.equal(dualRow.channel_type, "WHATSAPP");
  assert.equal(dualRow.messaging_conversation_id, "1203630001@g.us");
  assert.equal(dualRow.messaging_message_id, "wamid.group.1");

  await controller.outbound(
    await issueToken("zammad:outbound"),
    outboundPayload({
      connection_id: legacyMetaConn,
      group_id: "15558880100",
      ticket_id: 77,
      article_id: 21,
      body: "Meta direct reply",
      idempotency_key: "zammad:meta-direct:77:21",
    }),
  );
  const metaRow = deliveries.get(`${tenantA}:zammad:meta-direct:77:21`);
  assert.equal(metaRow.bot_conversation_id, legacyBotConvId);
  assert.equal(metaRow.direct_origin, "HUMAN");
  assert.equal(wakes.length, 3);
});

test("(e) timestamp migration and review sidecar enforce RLS, composite tenant FKs, and matching checksum", async () => {
  const migrationFile = "20270101001800_zammad_generic_handoff.sql";
  const sqlBytes = await readFile(
    new URL(
      `../services/control-api/migrations/${migrationFile}`,
      import.meta.url,
    ),
  );
  const sql = sqlBytes.toString("utf8");
  const sidecarRaw = await readFile(
    new URL(
      `../scripts/release/migration-reviews/${migrationFile}.json`,
      import.meta.url,
    ),
    "utf8",
  );
  const review = parseMigrationReview(sidecarRaw, migrationFile);
  assert.equal(review.file, migrationFile);
  assert.equal(review.destructive, false);
  assert.equal(
    review.sha256,
    createHash("sha256").update(sqlBytes).digest("hex"),
  );

  for (const pattern of [
    /CREATE TABLE public\.messaging_ticket_handoffs/u,
    /ENABLE ROW LEVEL SECURITY/u,
    /FORCE ROW LEVEL SECURITY/u,
    /CREATE POLICY tenant_isolation ON public\.messaging_ticket_handoffs/u,
    /FOREIGN KEY \(tenant_id, messaging_connection_id\)/u,
    /FOREIGN KEY \(tenant_id, messaging_conversation_id\)/u,
    /FOREIGN KEY \(tenant_id, messaging_conversation_record_id\)/u,
    /ADD CONSTRAINT delivery_outbox_one_route CHECK/u,
    /ADD CONSTRAINT delivery_outbox_route_connection_match CHECK/u,
    /ADD CONSTRAINT delivery_outbox_generic_handoff_shape CHECK/u,
    /CREATE OR REPLACE FUNCTION app\.snapshot_delivery_capabilities\(\)/u,
  ]) {
    assert.match(sql, pattern);
  }
});

test("an ordinary handoff and client claims never authorize a direct reply", async () => {
  const { controller, deliveries, wakes, preflight, send } = smsHarness({
    unregistered: true,
  });
  const auth = await issueToken("zammad:outbound");
  const bare = { message_id: undefined, native_group_id: undefined };
  assert.deepEqual(await preflight(auth, bare), {
    available: true,
    keep_open: false,
  });
  await assert.rejects(preflight(auth), { status: 409 });
  await assert.rejects(send(auth, { direct_text_reply: true }), {
    status: 409,
  });
  await assert.rejects(send(auth, bare), { status: 409 });
  await assert.rejects(
    controller.retry(await issueToken("zammad:retry"), {
      tenant_id: tenantA,
      instance_id: instanceA,
      actor_id: "17",
      ticket_id: "501",
      article_id: "901",
      delivery_id: randomUUID(),
      idempotency_key: "retry:501:901",
    }),
    { status: 409 },
  );
  assert.equal(deliveries.size, 0);
  assert.deepEqual(wakes, []);
});

function smsHarness(overrides = {}) {
  const calls = [];
  const policy = { sms: true, eligible: true, ...overrides.policy };
  const harness = createOutboxHarness({
    neutralHandoffs: [
      handoffFixture({
        channel_type: "SMS",
        provider_key: "synthetic",
        ...overrides.route,
      }),
    ],
    source: overrides.source,
    policy,
    readiness: overrides.unregistered
      ? undefined
      : {
          canSend: async (_client, binding) => {
            calls.push(binding);
            return policy.eligible;
          },
        },
  });
  const payload = outboundPayload({
    channel: "SMS",
    conversation_id: "tg-chat-987654",
    message_id: "inbound",
    native_group_id: "4",
  });
  const preflight = (auth, changes = {}) => {
    const target = { ...payload, ...changes };
    return harness.controller.outboundPreflight(
      auth,
      target.connection_id,
      target.group_id,
      String(target.ticket_id),
      undefined,
      target.channel,
      target.conversation_id,
      target.message_id,
      target.native_group_id,
    );
  };
  const send = (auth, changes = {}) =>
    harness.controller.outbound(auth, { ...payload, ...changes });
  return { ...harness, calls, policy, preflight, send };
}

test("both phases bind the actor and the exact current source, then recheck STOP and expiry", async () => {
  const auth = await issueToken("zammad:outbound");
  const { calls, policy, preflight, send, deliveries, wakes } = smsHarness();
  assert.deepEqual(await preflight(auth), {
    available: true,
    keep_open: false,
    direct_text_reply: true,
  });
  assert.deepEqual(calls, [
    {
      tenantId: tenantA,
      instanceId: instanceA,
      userId: "17",
      ticketId: "501",
      groupId: "4",
      handoffId,
      provider: "synthetic",
      channelType: "SMS",
      connectionId: neutralConnTelegram,
      connectionVersion: "2",
      revisionId,
      conversationId: neutralConvTelegram,
      messageId: sourceId,
      capabilities: directCapabilities,
    },
  ]);
  for (const control of ["sms", "allowed", "eligible"]) {
    policy[control] = false;
    await assert.rejects(send(auth), { status: 409 });
    await assert.rejects(preflight(auth), { status: 409 });
    policy[control] = true;
  }
  assert.equal(deliveries.size, 0);
  assert.deepEqual(wakes, []);
  const receipt = await send(auth);
  assert.equal(receipt.state, "QUEUED");
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1).replyText, "Reply text");
  policy.sms = false;
  assert.equal((await send(auth)).id, receipt.id);
  assert.equal(calls.length, 8);
  assert.equal(deliveries.size, 1);
});

test("missing, stale, mixed, public and ambiguous evidence denies both phases", async () => {
  const auth = await issueToken("zammad:outbound");
  for (const overrides of [
    { route: { connection_id: legacyWahaConn } },
    { route: { provider_key: "meta" } },
    { policy: { completed: false } },
    { policy: { completed: "true" } },
    { policy: { eligible: "true" } },
    { policy: { missing: true } },
    { policy: { sms: null } },
    { source: { role: "auditor" } },
    { source: { role: null } },
    { source: { inbound_text: " STOP " } },
    { source: { inbound_text: "توقف" } },
    { source: { peer: "invalid" } },
    { source: { destination: "invalid" } },
    ...[
      { groups: true },
      { threads: true },
      { storyReplies: true },
      { publicComments: true },
      { publicCommentReplies: true },
      { privateReplyFromCommentWindowSeconds: 60 },
      { direct: false },
      { text: false },
      { publicComments: undefined },
      { futureFlag: true },
    ].map((delta) => ({
      source: { capabilities: { ...directCapabilities, ...delta } },
    })),
  ]) {
    const { send, preflight, deliveries, wakes } = smsHarness(overrides);
    await assert.rejects(preflight(auth), { status: 409 });
    await assert.rejects(send(auth), { status: 409 });
    assert.equal(deliveries.size, 0);
    assert.deepEqual(wakes, []);
  }
  const { send, preflight, deliveries, wakes } = smsHarness();
  for (const change of [
    { message_id: undefined },
    { native_group_id: undefined },
    { native_group_id: "5" },
    { connection_id: foreignConnB },
    { ticket_id: 777 },
    { group_id: "wrong" },
    { conversation_id: "other" },
  ]) {
    await assert.rejects(
      preflight(auth, change),
      /unavailable|not found|do not match/,
    );
    await assert.rejects(
      send(auth, change),
      /unavailable|not found|do not match/,
    );
  }
  for (const claim of [
    { zammad_user_id: undefined },
    { zammad_membership_revision: 7 },
    { zammad_group_ids: ["5"] },
  ]) {
    const invalid = await issueToken("zammad:outbound", claim);
    await assert.rejects(preflight(invalid), /identity|token|not found/);
    await assert.rejects(send(invalid), /identity|token|not found/);
  }
  const broad = await issueToken("zammad:outbound", {
    zammad_group_ids: ["4", "5"],
  });
  await assert.rejects(preflight(broad), { status: 409 });
  await assert.rejects(send(broad), { status: 409 });
  await assert.rejects(send(auth, { agent: { id: 18 } }), { status: 401 });
  for (const change of [
    { content_type: "text/html" },
    { reply_to_message_id: "inbound" },
    { reply_to_article_id: 124 },
    { native_reply_intent_id: randomUUID() },
    {
      attachments: [
        { id: 6, filename: "a.txt", content_type: "text/plain", size: 1 },
      ],
    },
  ]) {
    await assert.rejects(send(auth, change), { status: 409 });
  }
  assert.equal(deliveries.size, 0);
  assert.deepEqual(wakes, []);
});

test("native email and WhatsApp never receive the neutral composer grant", async () => {
  for (const channel of ["EMAIL", "WHATSAPP"]) {
    const { preflight, send, calls, deliveries } = smsHarness({
      route: {
        channel_type: channel,
        provider_key: channel === "EMAIL" ? "email" : "waha",
      },
    });
    const auth = await issueToken("zammad:outbound");
    const legacy = { channel, native_group_id: undefined };
    assert.deepEqual(await preflight(auth, legacy), {
      available: true,
      keep_open: false,
    });
    await send(auth, legacy);
    assert.equal(deliveries.size, 1);
    assert.deepEqual(calls, []);
  }
});
