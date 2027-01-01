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

async function issueToken(scope, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({
    tenant_id: tenantA,
    instance_id: instanceA,
    scope,
    zammad_user_id: "17",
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
    if (sql.includes("FROM native_membership_projections")) return [];
    assert.match(sql, /service_secret_reference/u);
    return values[1] === instanceA
      ? [{ id: instanceA, tenant_id: tenantA, service_secret_reference: secretRef }]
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
  legacyBindings = [],
  legacyDirectConversations = [],
} = {}) {
  const deliveries = new Map();
  const queries = [];
  const wakes = [];

  const client = {
    query: async (sql, values = []) => {
      queries.push({ sql, values });

      if (sql.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM ticket_event_executions execution")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM messaging_ticket_handoffs handoff")) {
        const [tenantId, instanceId, ticketId, connectionId, externalConvId, groupIds, groupAdmin] = values;
        const normalizedConn = String(connectionId).toLowerCase();
        const match = neutralHandoffs.find(
          (item) =>
            item.tenant_id === tenantId &&
            item.zammad_instance_id === instanceId &&
            item.zammad_ticket_id === ticketId &&
            (item.messaging_connection_id.toLowerCase() === normalizedConn ||
              item.connection_id?.toLowerCase() === normalizedConn) &&
            item.external_conversation_id === externalConvId &&
            item.mc_state === "WORKING" &&
            item.ct_state === "ACTIVE" &&
            item.adapter_state === "ACTIVE" &&
            item.conv_state === "OPEN" &&
            ["OPEN", "RESOLVED"].includes(item.handoff_state) &&
            ((item.zammad_group_id !== null && groupIds.includes(item.zammad_group_id)) ||
              (item.zammad_group_id === null && groupAdmin === true)),
        );
        return {
          rows: match
            ? [
                {
                  messaging_connection_id: match.messaging_connection_id,
                  connection_id: match.connection_id ?? null,
                  messaging_conversation_record_id: match.messaging_conversation_record_id,
                  external_conversation_id: match.external_conversation_id,
                  channel_type: match.channel_type,
                  provider_key: match.provider_key,
                },
              ]
            : [],
        };
      }
      if (sql.includes("JOIN group_bindings b")) {
        const [tenantId, connectionId, groupId, , groupIds, , ticketId] = values;
        const match = legacyBindings.find(
          (item) =>
            item.tenant_id === tenantId &&
            item.connection_id.toLowerCase() === String(connectionId).toLowerCase() &&
            item.external_group_id === groupId &&
            item.ticket_id === ticketId &&
            groupIds.includes(item.zammad_group_id),
        );
        return { rows: match ? [match.row] : [] };
      }
      if (sql.includes("JOIN group_workspace_settings workspace")) {
        return { rows: [] };
      }
      if (sql.includes("FROM bot_conversations conversation") && sql.includes("JOIN bot_assignments")) {
        const [tenantId, connectionId, chatId, ticketId] = values;
        const match = legacyDirectConversations.find(
          (item) =>
            item.tenant_id === tenantId &&
            item.connection_id.toLowerCase() === String(connectionId).toLowerCase() &&
            item.external_chat_id === chatId &&
            item.ticket_id === ticketId,
        );
        return { rows: match ? [match.row] : [] };
      }
      if (sql.includes("jsonb_typeof(version.definition->'keepOpenPolicy')='object' AS enabled")) {
        return { rows: [{ enabled: false }] };
      }
      if (sql.includes("app.meta_customer_window_open")) {
        return { rows: [{ open: true }] };
      }
      if (sql.includes("FROM message_links") || sql.includes("FROM case_correlations")) {
        return { rows: [] };
      }
      if (sql.includes("FROM delivery_outbox delivery LEFT JOIN delivery_media")) {
        const [tenantId, idempotencyKey] = values;
        const existing = deliveries.get(`${tenantId}:${idempotencyKey}`);
        if (!existing) return { rows: [] };
        return {
          rows: [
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
          ],
        };
      }
      if (sql.includes("SELECT reply_to_message_id FROM delivery_outbox")) {
        return { rows: [] };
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
          agent_prefix_snapshot: values[14],
          direct_origin: values[18],
          delivery_origin: values[19],
          agent_identity_placement_snapshot: values[21],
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
      if (sql.includes("SELECT delivery.id,delivery.state,delivery.manual_retry_allowed")) {
        const [tenantId, deliveryId, ticketId, articleId, , groupIds, groupAdmin] = values;
        const found = [...deliveries.values()].find(
          (row) =>
            row.tenant_id === tenantId &&
            row.id === deliveryId &&
            row.zammad_ticket_id === ticketId &&
            row.zammad_article_id === articleId,
        );
        if (!found) return { rows: [] };
        const handoff = neutralHandoffs.find(
          (item) =>
            item.tenant_id === tenantId &&
            item.messaging_connection_id === found.messaging_connection_id &&
            item.messaging_conversation_record_id === found.messaging_conversation_record_id &&
            item.zammad_ticket_id === ticketId &&
            ["OPEN", "RESOLVED"].includes(item.handoff_state) &&
            ((item.zammad_group_id !== null && groupIds.includes(item.zammad_group_id)) ||
              (item.zammad_group_id === null && groupAdmin === true)),
        );
        return {
          rows: handoff
            ? [
                {
                  id: found.id,
                  state: "FAILED_RETRYABLE",
                  manual_retry_allowed: false,
                  safe_error: "Temporary failure",
                  bot_conversation_id: null,
                  direct_origin: null,
                },
              ]
            : [],
        };
      }
      if (sql.includes("FROM audit_events") || sql.includes("FROM group_disclosure_deliveries")) {
        return { rows: [] };
      }
      if (sql.includes("UPDATE delivery_outbox SET state='QUEUED'")) {
        return { rows: [{ id: values[1], state: "QUEUED" }] };
      }
      if (sql.includes("UPDATE group_disclosure_deliveries") || sql.includes("INSERT INTO audit_events")) {
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in test harness: ${sql}`);
    },
  };

  const database = {
    rows: async (_tenant, sql) => {
      if (sql.includes("FROM zammad_instances")) return [{ id: instanceA }];
      return [];
    },
    withTenant: async (_tenant, operation) => operation(client),
  };

  const controller = new ZammadInternalController(database, createAuthService(), {
    wake: async (tenant) => {
      wakes.push(tenant);
    },
  });

  return { controller, deliveries, queries, wakes };
}

test("(a) neutral non-WhatsApp handoff succeeds without WhatsApp group_id or group_bindings", async () => {
  const { controller, deliveries, queries, wakes } = createOutboxHarness({
    neutralHandoffs: [
      {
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
      },
      {
        tenant_id: tenantA,
        zammad_instance_id: instanceA,
        zammad_ticket_id: "502",
        zammad_group_id: "4",
        messaging_connection_id: neutralConnSlack,
        connection_id: null,
        messaging_conversation_record_id: neutralConvSlack,
        external_conversation_id: "C01234567",
        channel_type: "SLACK",
        provider_key: "slack",
        mc_state: "WORKING",
        ct_state: "ACTIVE",
        adapter_state: "ACTIVE",
        conv_state: "OPEN",
        handoff_state: "OPEN",
      },
    ],
  });

  const telegramResult = await controller.outbound(await issueToken("zammad:outbound"), {
    tenant_id: tenantA,
    instance_id: instanceA,
    connection_id: neutralConnTelegram,
    channel: "TELEGRAM",
    conversation_id: "tg-chat-987654",
    message_id: "tg-msg-42",
    ticket_id: 501,
    article_id: 901,
    body: "Hello from Zammad to Telegram",
    content_type: "text/plain",
    idempotency_key: "zammad:telegram:501:901",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  });

  assert.equal(telegramResult.id, "delivery-1");
  assert.equal(telegramResult.state, "QUEUED");
  assert.deepEqual(wakes, [tenantA]);

  // Verify neutral route never queried legacy WhatsApp group_bindings or bot_conversations.
  assert.equal(
    queries.some(
      (q) => q.sql.includes("JOIN group_bindings") || q.sql.includes("FROM bot_conversations"),
    ),
    false,
  );

  const storedTelegram = deliveries.get(`${tenantA}:zammad:telegram:501:901`);
  assert.equal(storedTelegram.connection_id, null);
  assert.equal(storedTelegram.group_binding_id, null);
  assert.equal(storedTelegram.group_workspace_group_id, null);
  assert.equal(storedTelegram.bot_conversation_id, null);
  assert.equal(storedTelegram.messaging_connection_id, neutralConnTelegram);
  assert.equal(storedTelegram.messaging_conversation_record_id, neutralConvTelegram);
  assert.equal(storedTelegram.channel_type, "TELEGRAM");
  assert.equal(storedTelegram.messaging_conversation_id, "tg-chat-987654");
  assert.equal(storedTelegram.messaging_message_id, "tg-msg-42");
  assert.equal(storedTelegram.delivery_origin, "TICKET");

  // Neutral Slack handoff without optional message_id also succeeds.
  const slackResult = await controller.outbound(await issueToken("zammad:outbound"), {
    tenant_id: tenantA,
    connection_id: neutralConnSlack,
    channel: "SLACK",
    conversation_id: "C01234567",
    ticket_id: 502,
    article_id: 902,
    body: "Hello Slack",
    content_type: "text/plain",
    idempotency_key: "zammad:slack:502:902",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  });
  assert.equal(slackResult.id, "delivery-2");
  const storedSlack = deliveries.get(`${tenantA}:zammad:slack:502:902`);
  assert.equal(storedSlack.channel_type, "SLACK");
  assert.equal(storedSlack.messaging_conversation_id, "C01234567");
  assert.equal(storedSlack.messaging_message_id, null);

  // Neutral preflight and reply-preview also succeed without group_id.
  const preflight = await controller.outboundPreflight(
    await issueToken("zammad:outbound"),
    neutralConnTelegram,
    undefined,
    "501",
    undefined,
    "TELEGRAM",
    "tg-chat-987654",
  );
  assert.deepEqual(preflight, { available: true, keep_open: false });

  const preview = await controller.replyPreview(await issueToken("zammad:outbound"), {
    tenant_id: tenantA,
    connection_id: neutralConnTelegram,
    channel: "TELEGRAM",
    conversation_id: "tg-chat-987654",
    ticket_id: 501,
    body: "Preview neutral reply",
    content_type: "text/plain",
    has_attachments: false,
    agent: { id: 17, display_name: "Support Agent" },
  });
  assert.equal(preview.text, "Preview neutral reply");
  assert.equal(preview.replyToMessageId, null);
});

test("(b) invalid inputs, cross-tenant/ticket mismatches, and channel/provider mismatches fail closed", async () => {
  const { controller, deliveries, queries, wakes } = createOutboxHarness({
    neutralHandoffs: [
      {
        tenant_id: tenantA,
        zammad_instance_id: instanceA,
        zammad_ticket_id: "501",
        zammad_group_id: "4",
        messaging_connection_id: neutralConnSlack,
        connection_id: null,
        messaging_conversation_record_id: neutralConvSlack,
        external_conversation_id: "C01234567",
        channel_type: "SLACK",
        provider_key: "slack",
        mc_state: "WORKING",
        ct_state: "ACTIVE",
        adapter_state: "ACTIVE",
        conv_state: "OPEN",
        handoff_state: "OPEN",
      },
      {
        tenant_id: tenantB,
        zammad_instance_id: instanceB,
        zammad_ticket_id: "501",
        zammad_group_id: "4",
        messaging_connection_id: foreignConnB,
        connection_id: null,
        messaging_conversation_record_id: "42000000-0000-4000-8000-000000000002",
        external_conversation_id: "tg-foreign-1",
        channel_type: "TELEGRAM",
        provider_key: "telegram",
        mc_state: "WORKING",
        ct_state: "ACTIVE",
        adapter_state: "ACTIVE",
        conv_state: "OPEN",
        handoff_state: "OPEN",
      },
    ],
    legacyBindings: [
      {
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
      },
    ],
  });

  const base = {
    tenant_id: tenantA,
    connection_id: neutralConnSlack,
    ticket_id: 501,
    article_id: 901,
    body: "Attempt",
    content_type: "text/plain",
    idempotency_key: "zammad:invalid:1",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  };

  // Invalid generic inputs rejected with 400 before DB routing.
  for (const invalidPayload of [
    { ...base }, // neither group_id nor generic handoff
    { ...base, channel: "SLACK" }, // missing conversation_id
    { ...base, conversation_id: "C01234567" }, // missing channel
    { ...base, message_id: "m1" }, // message_id alone
    { ...base, channel: "slack", conversation_id: "C01234567" }, // lowercase channel
    { ...base, channel: "1SLACK", conversation_id: "C01234567" }, // invalid channel prefix
    { ...base, channel: "SLACK", conversation_id: "  C01234567  " }, // untrimmed conversation_id
    { ...base, channel: "SLACK", conversation_id: "C012\n345" }, // control character
    { ...base, channel: "SLACK", conversation_id: "C01234567", message_id: "" }, // empty message_id
    { ...base, channel: "SLACK", conversation_id: "C01234567", group_id: "DIFFERENT" }, // destination mismatch
  ]) {
    await assert.rejects(
      async () => controller.outbound(await issueToken("zammad:outbound"), invalidPayload),
      BadRequestException,
    );
  }

  // Tenant/instance mismatch fails with 401.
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

  // Cross-tenant connection fails closed with 404 (no existence leak).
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

  // Unbound ticket_id in same tenant fails closed with 404.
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

  // Unauthorized Zammad agent group fails closed with 404.
  await assert.rejects(
    async () =>
      controller.outbound(
        await issueToken("zammad:outbound", { zammad_group_ids: ["99"], zammad_group_admin: false }),
        {
          ...base,
          channel: "SLACK",
          conversation_id: "C01234567",
        },
      ),
    NotFoundException,
  );

  // Channel mismatch against bound Slack connection fails closed with 400.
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

  // Legacy WhatsApp WAHA connection called with non-WhatsApp channel never falls back to WhatsApp.
  const queryCountBefore = queries.length;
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
  const queriesAfter = queries.slice(queryCountBefore);
  assert.equal(
    queriesAfter.some((q) => q.sql.includes("JOIN group_bindings")),
    false,
    "non-WhatsApp channel must never route through legacy WhatsApp group_bindings",
  );

  assert.equal(deliveries.size, 0);
  assert.equal(wakes.length, 0);
});

test("(c) idempotent retries return existing delivery while conflicting payloads fail closed with 409", async () => {
  const { controller, deliveries } = createOutboxHarness({
    neutralHandoffs: [
      {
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
      },
    ],
    legacyBindings: [
      {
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
      },
    ],
  });

  // Generic neutral send + exact replay (including uppercase UUID replay tolerance).
  const genericBody = {
    tenant_id: tenantA,
    connection_id: neutralConnTelegram,
    channel: "TELEGRAM",
    conversation_id: "tg-chat-987654",
    message_id: "tg-msg-1",
    ticket_id: 501,
    article_id: 901,
    body: "Original neutral reply",
    content_type: "text/plain",
    idempotency_key: "zammad:generic:501:901",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  };
  const firstGeneric = await controller.outbound(await issueToken("zammad:outbound"), genericBody);
  const replayGeneric = await controller.outbound(await issueToken("zammad:outbound"), {
    ...genericBody,
    connection_id: neutralConnTelegram.toUpperCase(),
  });
  assert.equal(replayGeneric.id, firstGeneric.id);
  assert.equal(replayGeneric.state, "QUEUED");
  assert.equal(deliveries.size, 1);

  // Conflicting message_id (immutable per-article snapshot violation) returns 409 Conflict.
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...genericBody,
        message_id: "tg-msg-2-drifted",
      }),
    (error) => error instanceof ConflictException && error.getStatus() === 409,
  );

  // Conflicting body under same idempotency_key returns 409 Conflict.
  await assert.rejects(
    async () =>
      controller.outbound(await issueToken("zammad:outbound"), {
        ...genericBody,
        body: "Mutated body",
      }),
    (error) => error instanceof ConflictException && error.getStatus() === 409,
  );

  // Legacy WhatsApp payload fingerprint remains bit-for-bit identical to pre-generic contract.
  const legacyBody = {
    tenant_id: tenantA,
    connection_id: legacyWahaConn,
    group_id: "1203630001@g.us",
    ticket_id: 42,
    article_id: 9,
    body: "Legacy WAHA reply",
    content_type: "text/plain",
    idempotency_key: "zammad:legacy:42:9",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  };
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

  const firstLegacy = await controller.outbound(await issueToken("zammad:outbound"), legacyBody);
  assert.equal(
    deliveries.get(`${tenantA}:zammad:legacy:42:9`).request_sha256,
    expectedLegacySha,
    "legacy fingerprint must stay bit-for-bit identical for in-flight replay compatibility",
  );
  const replayLegacy = await controller.outbound(await issueToken("zammad:outbound"), legacyBody);
  assert.equal(replayLegacy.id, firstLegacy.id);
  assert.equal(deliveries.size, 2);

  // Mutating a legacy replay to add generic metadata under the same idempotency key fails with 409.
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
    legacyBindings: [
      {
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
      },
    ],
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

  // 1. Pure legacy WAHA group reply.
  const wahaLegacy = await controller.outbound(await issueToken("zammad:outbound"), {
    tenant_id: tenantA,
    connection_id: legacyWahaConn,
    group_id: "1203630001@g.us",
    ticket_id: 42,
    article_id: 10,
    body: "WAHA group reply",
    content_type: "text/plain",
    idempotency_key: "zammad:waha:42:10",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  });
  assert.equal(wahaLegacy.state, "QUEUED");
  const wahaRow = deliveries.get(`${tenantA}:zammad:waha:42:10`);
  assert.equal(wahaRow.connection_id, legacyWahaConn);
  assert.equal(wahaRow.group_binding_id, legacyBindingId);
  assert.equal(wahaRow.channel_type, null);
  assert.equal(wahaRow.messaging_conversation_id, null);
  assert.equal(wahaRow.messaging_message_id, null);
  assert.equal(wahaRow.messaging_connection_id, null);
  assert.equal(wahaRow.messaging_conversation_record_id, null);

  // 2. Dual-field WhatsApp group reply (add-on PR #179 format).
  const wahaDual = await controller.outbound(await issueToken("zammad:outbound"), {
    tenant_id: tenantA,
    connection_id: legacyWahaConn,
    group_id: "1203630001@g.us",
    channel: "WHATSAPP",
    conversation_id: "1203630001@g.us",
    message_id: "wamid.group.1",
    ticket_id: 42,
    article_id: 11,
    body: "WAHA dual-field reply",
    content_type: "text/plain",
    idempotency_key: "zammad:waha-dual:42:11",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  });
  assert.equal(wahaDual.state, "QUEUED");
  const dualRow = deliveries.get(`${tenantA}:zammad:waha-dual:42:11`);
  assert.equal(dualRow.connection_id, legacyWahaConn);
  assert.equal(dualRow.group_binding_id, legacyBindingId);
  assert.equal(dualRow.channel_type, "WHATSAPP");
  assert.equal(dualRow.messaging_conversation_id, "1203630001@g.us");
  assert.equal(dualRow.messaging_message_id, "wamid.group.1");

  // 3. Legacy Meta direct conversation reply.
  const metaDirect = await controller.outbound(await issueToken("zammad:outbound"), {
    tenant_id: tenantA,
    connection_id: legacyMetaConn,
    group_id: "15558880100",
    ticket_id: 77,
    article_id: 21,
    body: "Meta direct reply",
    content_type: "text/plain",
    idempotency_key: "zammad:meta-direct:77:21",
    internal: false,
    agent: { id: 17, display_name: "Support Agent" },
  });
  assert.equal(metaDirect.state, "QUEUED");
  const metaRow = deliveries.get(`${tenantA}:zammad:meta-direct:77:21`);
  assert.equal(metaRow.connection_id, legacyMetaConn);
  assert.equal(metaRow.bot_conversation_id, legacyBotConvId);
  assert.equal(metaRow.external_chat_id, "15558880100");
  assert.equal(metaRow.direct_origin, "HUMAN");

  assert.equal(wakes.length, 3);
});

test("(e) timestamp migration and review sidecar enforce RLS, composite tenant FKs, and matching checksum", async () => {
  const migrationFile = "20270101001800_zammad_generic_handoff.sql";
  const sqlBytes = await readFile(
    new URL(`../services/control-api/migrations/${migrationFile}`, import.meta.url),
  );
  const sql = sqlBytes.toString("utf8");
  const sidecarRaw = await readFile(
    new URL(`../scripts/release/migration-reviews/${migrationFile}.json`, import.meta.url),
    "utf8",
  );
  const review = parseMigrationReview(sidecarRaw, migrationFile);
  assert.equal(review.file, migrationFile);
  assert.equal(review.destructive, false);
  assert.equal(review.sha256, createHash("sha256").update(sqlBytes).digest("hex"));

  assert.match(sql, /CREATE TABLE public\.messaging_ticket_handoffs/u);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/u);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/u);
  assert.match(sql, /CREATE POLICY tenant_isolation ON public\.messaging_ticket_handoffs/u);
  assert.match(sql, /FOREIGN KEY \(tenant_id, messaging_connection_id\)/u);
  assert.match(sql, /FOREIGN KEY \(tenant_id, messaging_conversation_id\)/u);
  assert.match(sql, /FOREIGN KEY \(tenant_id, messaging_conversation_record_id\)/u);
  assert.match(sql, /ADD CONSTRAINT delivery_outbox_one_route CHECK/u);
  assert.match(sql, /ADD CONSTRAINT delivery_outbox_route_connection_match CHECK/u);
  assert.match(sql, /ADD CONSTRAINT delivery_outbox_generic_handoff_shape CHECK/u);
});
