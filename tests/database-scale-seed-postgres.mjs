import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

export const BASE_TIMESTAMP = "2025-01-01T00:00:00Z";
export const FUTURE_TIMESTAMP = "2099-01-01T00:00:00Z";
const UUID_PREFIX = "d5ca";

export const KIND = Object.freeze({
  TENANT: 1,
  USER: 2,
  MEMBERSHIP: 3,
  ZAMMAD: 4,
  RULE_SET: 5,
  TRIGGER_RULE: 6,
  CONNECTION: 7,
  SESSION: 8,
  WEBHOOK_ROUTE: 9,
  GROUP: 10,
  BINDING: 11,
  FLOW_FAMILY: 12,
  FLOW_VERSION: 13,
  BOT_ASSIGNMENT: 14,
  CONVERSATION: 15,
  CORRELATION: 16,
  EVENT_INBOX: 17,
  MESSAGE: 18,
  DELIVERY: 19,
  RECEIPT: 20,
  QUARANTINE: 21,
  AUDIT: 22,
  NOTIFICATION: 23,
  LEASE: 24,
  SYNC_OP: 25,
  RULE_FAMILY: 26,
});

const SMALL_TIER = Object.freeze({
  groups: 10,
  capturedGroups: 5,
  participantsPerCapturedGroup: 5,
  eventInbox: 120,
  eventInboxQueued: 20,
  messages: 100,
  conversations: 60,
  correlations: 60,
  deliveries: 120,
  deliveriesQueued: 20,
  receipts: 100,
  auditEvents: 120,
  quarantine: 20,
  quarantineOpen: 5,
  notifications: 30,
});

export const SCALE_PROFILES = Object.freeze({
  ci: Object.freeze({
    name: "ci",
    tenantCount: 120,
    dueBackgroundTenants: 5,
    measureIterations: 5,
    ingestionBatchSize: 40,
    large: Object.freeze({
      groups: 200,
      capturedGroups: 20,
      participantsPerCapturedGroup: 100,
      eventInbox: 12_000,
      eventInboxQueued: 50,
      messages: 12_000,
      conversations: 8_000,
      correlations: 8_000,
      deliveries: 12_000,
      deliveriesQueued: 50,
      receipts: 11_950,
      auditEvents: 15_000,
      quarantine: 1_000,
      quarantineOpen: 100,
      notifications: 2_000,
    }),
    small: SMALL_TIER,
    background: Object.freeze({
      groups: 3,
      capturedGroups: 1,
      participantsPerCapturedGroup: 10,
      eventInbox: 50,
      eventInboxQueued: 5,
      messages: 50,
      conversations: 25,
      correlations: 25,
      deliveries: 50,
      deliveriesQueued: 5,
      receipts: 45,
      auditEvents: 40,
      quarantine: 5,
      quarantineOpen: 1,
      notifications: 10,
    }),
  }),
  large: Object.freeze({
    name: "large",
    tenantCount: 200,
    dueBackgroundTenants: 10,
    measureIterations: 7,
    ingestionBatchSize: 150,
    large: Object.freeze({
      groups: 400,
      capturedGroups: 40,
      participantsPerCapturedGroup: 100,
      eventInbox: 80_100,
      eventInboxQueued: 100,
      messages: 80_000,
      conversations: 80_000,
      correlations: 40_000,
      deliveries: 80_100,
      deliveriesQueued: 100,
      receipts: 80_000,
      auditEvents: 80_000,
      quarantine: 4_000,
      quarantineOpen: 200,
      notifications: 5_000,
    }),
    small: SMALL_TIER,
    background: Object.freeze({
      groups: 3,
      capturedGroups: 1,
      participantsPerCapturedGroup: 10,
      eventInbox: 120,
      eventInboxQueued: 5,
      messages: 120,
      conversations: 120,
      correlations: 60,
      deliveries: 120,
      deliveriesQueued: 5,
      receipts: 115,
      auditEvents: 120,
      quarantine: 10,
      quarantineOpen: 1,
      notifications: 20,
    }),
  }),
});

export function scaleUuid(kindCode, tenantNum, rowNum) {
  const k = kindCode.toString(16).padStart(4, "0");
  const t = tenantNum.toString(16).padStart(4, "0");
  const r = rowNum.toString(16).padStart(12, "0");
  return `${UUID_PREFIX}${k}-${t}-4000-8000-${r}`;
}

function u(kindCode, tenantExpr = "t", rowExpr = "1") {
  const k = kindCode.toString(16).padStart(4, "0");
  return `('${UUID_PREFIX}${k}-' || lpad(to_hex((${tenantExpr})::bigint), 4, '0') || '-4000-8000-' || lpad(to_hex((${rowExpr})::bigint), 12, '0'))::uuid`;
}

export function resolveScaleProfile(
  name = process.env.WASALX_PG_SCALE_SIZE ?? "ci",
) {
  const profile = SCALE_PROFILES[String(name).trim().toLowerCase()];
  if (!profile) {
    throw new Error(
      `Unsupported WASALX_PG_SCALE_SIZE "${name}"; expected "ci" or "large"`,
    );
  }
  return profile;
}

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

const FLOW_DEFINITION_JSON = JSON.stringify({
  schemaVersion: 1,
  name: "Scale synthetic workflow",
  start: "start",
  nodes: [
    { id: "start", type: "message", text: "Synthetic welcome", next: "done" },
    { id: "done", type: "resolve", message: "Synthetic resolved" },
  ],
});
const FLOW_SNAPSHOT_SHA256 = sha256Hex(FLOW_DEFINITION_JSON);
const EMPTY_PAYLOAD_SHA256 = sha256Hex("{}");

const COUNTED_TABLES = [
  "event_inbox",
  "normalized_messages",
  "bot_conversations",
  "case_correlations",
  "delivery_outbox",
  "delivery_receipts",
  "audit_events",
  "quarantine_records",
  "notifications",
];

const CLEANUP_TABLES = [
  "delivery_receipts",
  "delivery_attempts",
  "delivery_ticket_links",
  "delivery_media",
  "audit_target_events",
  "audit_events",
  "notifications",
  "quarantine_records",
  "normalized_messages",
  "bot_conversation_events",
  "delivery_outbox",
  "case_correlations",
  "bot_conversations",
  "event_inbox",
  "connection_operations",
  "group_workspace_participants",
  "group_workspace_settings",
  "group_bindings",
  "whatsapp_groups",
  "trigger_rules",
  "rule_sets",
  "rule_families",
  "bot_assignments",
  "bot_flow_versions",
  "bot_flow_families",
  "webhook_routes",
  "provider_sessions",
  "connections",
  "zammad_instances",
  "retention_policies",
  "tenant_settings",
  "tenant_memberships",
];

function tenantDescriptor(tenantNum, tier) {
  const tenantId = scaleUuid(KIND.TENANT, tenantNum, 1);
  const metaConnectionId = scaleUuid(KIND.CONNECTION, tenantNum, 1);
  const wahaConnectionId = scaleUuid(KIND.CONNECTION, tenantNum, 2);
  const wahaRouteTokenHash = sha256Hex(`scale-waha-route-${tenantNum}`);
  const metaExternalKey = `scale-meta-phone-${tenantNum}`;
  return {
    tenantNum,
    tenantId,
    ownerUserId: scaleUuid(KIND.USER, tenantNum, 1),
    metaConnectionId,
    wahaConnectionId,
    zammadInstanceId: scaleUuid(KIND.ZAMMAD, tenantNum, 1),
    firstGroupId: scaleUuid(KIND.GROUP, tenantNum, 1),
    firstBindingId: scaleUuid(KIND.BINDING, tenantNum, 1),
    wahaRouteTokenHash,
    wahaOpaqueSession: `scale-waha-session-${tenantNum}`,
    wahaRoute: {
      tenant_id: tenantId,
      connection_id: wahaConnectionId,
      provider: "WAHA",
      hmac_secret_reference: `secret://${tenantId}/connections/${wahaConnectionId}/webhook`,
    },
    metaExternalKey,
    metaRoute: {
      tenant_id: tenantId,
      connection_id: metaConnectionId,
      provider: "META",
      hmac_secret_reference: `secret://${tenantId}/connections/${metaConnectionId}/webhook`,
    },
    sampleDeliveryId: scaleUuid(
      KIND.DELIVERY,
      tenantNum,
      Math.max(1, tier.deliveries - 10),
    ),
    sampleTicketNumber: String(
      tenantNum * 1_000_000 + Math.max(1, tier.correlations - 5),
    ),
    sampleAuditTargetId: scaleUuid(KIND.DELIVERY, tenantNum, 1),
    counts: tier,
  };
}

/**
 * Seeds a deterministic multi-tenant dataset using set-based INSERT ... SELECT generate_series.
 * Bulk loads synthetic data, appends audit rows through the chain triggers, then runs ANALYZE.
 */
export async function seedScaleDataset(admin, profile) {
  const startedAt = performance.now();
  const tenantIds = Array.from({ length: profile.tenantCount }, (_, i) =>
    scaleUuid(KIND.TENANT, i + 1, 1),
  );
  const multiTenantUserId = scaleUuid(KIND.USER, 0, 1);
  const multiTenantSubject = "scale-oidc-multitenant-user";
  const userIds = [
    multiTenantUserId,
    ...Array.from({ length: profile.tenantCount }, (_, i) =>
      scaleUuid(KIND.USER, i + 1, 1),
    ),
  ];

  await cleanupScaleDataset(
    admin,
    { tenantIds, userIds },
    { rebuildTables: false },
  );

  const ts = "$2::timestamptz";
  const tenantId = u(KIND.TENANT);
  const userId = u(KIND.USER);
  const metaConn = u(KIND.CONNECTION, "t", "1");
  const wahaConn = u(KIND.CONNECTION, "t", "2");
  const groupId = (g) => u(KIND.GROUP, "t", g);
  const bindingId = (g) => u(KIND.BINDING, "t", g);

  const baseStatements = [
    [
      `INSERT INTO tenants (id, name, slug, state, retention_days, created_at, updated_at)
      SELECT ${tenantId}, 'Scale Tenant ' || lpad(t::text, 4, '0'), 'scale-tenant-' || lpad(t::text, 4, '0'),
             'ACTIVE', 90, ${ts} + (t * interval '1 second'), ${ts} + (t * interval '1 second')
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO users (id, oidc_subject, email, display_name, created_at)
      VALUES ($1, $2, 'scale-multi@example.invalid', 'Scale Multi-Tenant Operator', $3::timestamptz)`,
      [multiTenantUserId, multiTenantSubject, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO users (id, oidc_subject, email, display_name, created_at)
      SELECT ${userId}, 'scale-oidc-owner-' || lpad(t::text, 4, '0'),
             'scale-owner-' || lpad(t::text, 4, '0') || '@example.invalid',
             'Scale Owner ' || lpad(t::text, 4, '0'), ${ts} + (t * interval '1 second')
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, role, state, created_at, updated_at)
      SELECT ${u(KIND.MEMBERSHIP, "t", "1")}, ${tenantId}, ${userId}, 'tenant_owner', 'ACTIVE', ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t
      UNION ALL
      SELECT ${u(KIND.MEMBERSHIP, "t", "2")}, ${tenantId}, $3::uuid, 'tenant_admin', 'ACTIVE', ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP, multiTenantUserId],
    ],
    [
      `INSERT INTO tenant_settings (tenant_id, group_workspace_enabled, group_history_default_retention_days, group_history_default_visibility)
      SELECT ${tenantId}, true, 90, 'ALL_AGENTS' FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount],
    ],
    [
      `INSERT INTO retention_policies (tenant_id, state, resolved_case_days, include_open_cases, media_days,
        unmatched_diagnostic_hours, export_ttl_hours, next_sweep_at, created_at, updated_at)
      SELECT ${tenantId}, 'ACTIVE', 90, false, 90, 24, 24, $3::timestamptz, ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP, FUTURE_TIMESTAMP],
    ],
    [
      `INSERT INTO zammad_instances (id, tenant_id, base_url, version, state, database_reference,
        search_namespace, storage_prefix, service_secret_reference, privacy_secret_reference, agent_base_url, last_healthy_at, created_at)
      SELECT ${u(KIND.ZAMMAD)}, ${tenantId}, 'https://zammad-' || t || '.example.invalid', '6.4.1', 'WORKING',
             'db://scale/' || t, 'scale_' || t, 'storage://scale/' || t,
             'secret://tenants/' || (${tenantId})::text || '/zammad/service',
             'secret://tenants/' || (${tenantId})::text || '/zammad/privacy',
             'https://agent-' || t || '.example.invalid', $3::timestamptz, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP, FUTURE_TIMESTAMP],
    ],
    [
      `INSERT INTO connections (id, tenant_id, name, provider, engine, phone_e164, state, secret_reference, created_at, updated_at)
      SELECT ${metaConn}, ${tenantId}, 'Scale Meta ' || lpad(t::text, 4, '0'), 'META', 'CLOUD_API',
             '+1555' || lpad(t::text, 7, '0'), 'WORKING',
             'secret://' || (${tenantId})::text || '/connections/' || (${metaConn})::text || '/meta',
             ${ts} + (t * interval '1 second'), ${ts} + (t * interval '1 second')
        FROM generate_series(1, $1::int) AS t
      UNION ALL
      SELECT ${wahaConn}, ${tenantId}, 'Scale WAHA ' || lpad(t::text, 4, '0'), 'WAHA', 'GOWS',
             '+1666' || lpad(t::text, 7, '0'), 'WORKING',
             'secret://' || (${tenantId})::text || '/connections/' || (${wahaConn})::text || '/waha',
             ${ts} + (t * interval '1 second') + interval '500 milliseconds',
             ${ts} + (t * interval '1 second') + interval '500 milliseconds'
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO provider_sessions (id, tenant_id, connection_id, opaque_session_id, state,
        session_storage_reference, ownership_state, provider_state_data, created_at)
      SELECT ${u(KIND.SESSION, "t", "1")}, ${tenantId}, ${metaConn}, 'scale-meta-phone-' || t, 'WORKING',
             'meta-cloud://scale-waba-' || t || '/scale-meta-phone-' || t, 'ACTIVE',
             jsonb_build_object('wabaId', 'scale-waba-' || t), ${ts}
        FROM generate_series(1, $1::int) AS t
      UNION ALL
      SELECT ${u(KIND.SESSION, "t", "2")}, ${tenantId}, ${wahaConn}, 'scale-waha-session-' || t, 'WORKING',
             'storage://scale/waha/' || t, 'ACTIVE', '{}'::jsonb, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO webhook_routes (id, tenant_id, connection_id, provider, route_token_sha256, external_key,
        hmac_secret_reference, state, admission_opened_at, created_at, updated_at)
      SELECT ${u(KIND.WEBHOOK_ROUTE, "t", "1")}, ${tenantId}, ${metaConn}, 'META', NULL, 'scale-meta-phone-' || t,
             'secret://' || (${tenantId})::text || '/connections/' || (${metaConn})::text || '/webhook',
             'ACTIVE', ${ts}, ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t
      UNION ALL
      SELECT ${u(KIND.WEBHOOK_ROUTE, "t", "2")}, ${tenantId}, ${wahaConn}, 'WAHA',
             encode(public.digest('scale-waha-route-' || t, 'sha256'), 'hex'), NULL,
             'secret://' || (${tenantId})::text || '/connections/' || (${wahaConn})::text || '/webhook',
             'ACTIVE', ${ts}, ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO rule_families (id, tenant_id, name, created_by, created_at)
      SELECT ${u(KIND.RULE_FAMILY)}, ${tenantId}, 'Scale Default Rules', ${userId}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO rule_sets (id, tenant_id, family_id, name, version, state, snapshot_sha256, created_by, created_at, activated_at)
      SELECT ${u(KIND.RULE_SET)}, ${tenantId}, ${u(KIND.RULE_FAMILY)}, 'Scale Default Rules', 1, 'ACTIVE', $3, ${userId}, ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP, EMPTY_PAYLOAD_SHA256],
    ],
    [
      `INSERT INTO trigger_rules (id, tenant_id, rule_set_id, name, matcher_type, pattern, matcher_options, priority, enabled)
      SELECT ${u(KIND.TRIGGER_RULE)}, ${tenantId}, ${u(KIND.RULE_SET)}, 'Case Reference', 'prefix_length',
             'CASE-', '{"prefix":"CASE-","digitLength":6}'::jsonb, 1, true
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount],
    ],
    [
      `INSERT INTO bot_flow_families (id, tenant_id, name, created_by, created_at)
      SELECT ${u(KIND.FLOW_FAMILY)}, ${tenantId}, 'Scale Direct Flow', ${userId}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO bot_flow_versions (id, tenant_id, family_id, version, state, revision, definition,
        snapshot_sha256, created_by, activated_by, created_at, activated_at)
      SELECT ${u(KIND.FLOW_VERSION)}, ${tenantId}, ${u(KIND.FLOW_FAMILY)}, 1, 'ACTIVE', 1, $3::jsonb, $4,
             ${userId}, ${userId}, ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [
        profile.tenantCount,
        BASE_TIMESTAMP,
        FLOW_DEFINITION_JSON,
        FLOW_SNAPSHOT_SHA256,
      ],
    ],
    [
      `INSERT INTO bot_assignments (id, tenant_id, connection_id, flow_family_id, flow_version_id,
        zammad_group_id, state, revision, created_by, updated_by, created_at, updated_at)
      SELECT ${u(KIND.BOT_ASSIGNMENT)}, ${tenantId}, ${metaConn}, ${u(KIND.FLOW_FAMILY)}, ${u(KIND.FLOW_VERSION)},
             '2', 'ACTIVE', 1, ${userId}, ${userId}, ${ts}, ${ts}
        FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    ],
    // 2 captured WAHA groups on large & small tenants for synchronizeGroups roster sync
    [
      `INSERT INTO whatsapp_groups (id, tenant_id, connection_id, external_group_id, display_name,
        participant_count, participant_count_known, sync_state, last_synced_at, updated_at)
      SELECT ${groupId("10000 + g")}, ${tenantId}, ${wahaConn},
             '120363' || lpad(t::text, 4, '0') || '9' || lpad(g::text, 5, '0') || '@g.us',
             'Scale WAHA Group ' || lpad(t::text, 4, '0') || '-' || g, 25, true, 'ACTIVE', $1::timestamptz, $1::timestamptz
        FROM generate_series(1, 2) AS t CROSS JOIN generate_series(1, 2) AS g`,
      [BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO group_workspace_settings (tenant_id, whatsapp_group_id, capture_enabled, enabled_at,
        retention_days, visibility, version, updated_by, created_at, updated_at)
      SELECT ${tenantId}, ${groupId("10000 + g")}, true, $1::timestamptz, 90, 'ALL_AGENTS', 1, ${userId}, $1::timestamptz, $1::timestamptz
        FROM generate_series(1, 2) AS t CROSS JOIN generate_series(1, 2) AS g`,
      [BASE_TIMESTAMP],
    ],
    [
      `INSERT INTO group_workspace_participants (tenant_id, whatsapp_group_id, external_participant_id,
        normalized_phone, display_name, synchronized_at)
      SELECT ${tenantId}, ${groupId("10000 + g")},
             (200000000000::bigint + t::bigint * 1000000 + g::bigint * 1000 + p::bigint)::text || '@s.whatsapp.net',
             '+' || (200000000000::bigint + t::bigint * 1000000 + g::bigint * 1000 + p::bigint)::text,
             'WAHA Member ' || p, $1::timestamptz
        FROM generate_series(1, 2) AS t CROSS JOIN generate_series(1, 2) AS g CROSS JOIN generate_series(1, 25) AS p`,
      [BASE_TIMESTAMP],
    ],
  ];

  const dueCutoff = 2 + profile.dueBackgroundTenants;
  const tiers = [
    { tStart: 1, tEnd: 1, counts: profile.large, isBg: false },
    { tStart: 2, tEnd: 2, counts: profile.small, isBg: false },
    {
      tStart: 3,
      tEnd: profile.tenantCount,
      counts: profile.background,
      isBg: true,
    },
  ];
  const isDue = (bg, cut) =>
    `(NOT ${bg}::boolean OR t <= ${cut}::int) AND n > ($3::int - $4::int)`;
  const tierTableStatements = (tier) => {
    const c = tier.counts;
    const range = [tier.tStart, tier.tEnd];
    return [
      [
        `INSERT INTO whatsapp_groups (id, tenant_id, connection_id, external_group_id, display_name,
          participant_count, participant_count_known, sync_state, last_synced_at, updated_at)
        SELECT ${groupId("g")}, ${tenantId}, ${metaConn},
               '120363' || lpad(t::text, 4, '0') || lpad(g::text, 6, '0') || '@g.us',
               'Scale Group ' || lpad(t::text, 4, '0') || '-' || lpad(g::text, 4, '0'),
               CASE WHEN g <= $4::int THEN $5::int ELSE 10 END, true, 'ACTIVE', $6::timestamptz, $6::timestamptz
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS g`,
        [
          ...range,
          c.groups,
          c.capturedGroups,
          c.participantsPerCapturedGroup,
          BASE_TIMESTAMP,
        ],
      ],
      [
        `INSERT INTO group_bindings (id, tenant_id, whatsapp_group_id, rule_set_id, zammad_group_id,
          default_priority, assignment_mode, acknowledgement_template, agent_prefix, max_identifiers,
          media_enabled, retention_days, state, routing_provider, routing_group_id, created_at, updated_at)
        SELECT ${bindingId("g")}, ${tenantId}, ${groupId("g")}, ${u(KIND.RULE_SET)}, '2', 'normal',
               'zammad_auto', 'Ticket #{ticket_number}', 'Agent:', 20, true, 90, 'ACTIVE', 'META',
               '120363' || lpad(t::text, 4, '0') || lpad(g::text, 6, '0') || '@g.us', $4::timestamptz, $4::timestamptz
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS g`,
        [...range, c.groups, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO group_workspace_settings (tenant_id, whatsapp_group_id, capture_enabled, enabled_at,
          retention_days, visibility, version, updated_by, created_at, updated_at)
        SELECT ${tenantId}, ${groupId("g")}, true, $4::timestamptz, 90, 'ALL_AGENTS', 1, ${userId}, $4::timestamptz, $4::timestamptz
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS g`,
        [...range, c.capturedGroups, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO group_workspace_participants (tenant_id, whatsapp_group_id, external_participant_id,
          normalized_phone, display_name, synchronized_at)
        SELECT ${tenantId}, ${groupId("g")},
               (100000000000::bigint + t::bigint * 1000000 + g::bigint * 1000 + p::bigint)::text || '@s.whatsapp.net',
               '+' || (100000000000::bigint + t::bigint * 1000000 + g::bigint * 1000 + p::bigint)::text,
               'Scale Member ' || p, $5::timestamptz
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS g
          CROSS JOIN generate_series(1, $4::int) AS p`,
        [
          ...range,
          c.capturedGroups,
          c.participantsPerCapturedGroup,
          BASE_TIMESTAMP,
        ],
      ],
      [
        `INSERT INTO event_inbox (id, tenant_id, connection_id, provider, provider_event_id, provider_event_id_sha256,
          event_type, payload, payload_sha256, status, attempts, available_at, received_at, processed_at, updated_at)
        SELECT ${u(KIND.EVENT_INBOX, "t", "n")}, ${tenantId}, ${metaConn}, 'META',
               'scale-evt-' || t || '-' || n,
               app.webhook_event_id_sha256(${tenantId}, ${metaConn}, 'META', 'scale-evt-' || t || '-' || n),
               'messages', '{}'::jsonb, $6, CASE WHEN ${isDue("$7", "$8")} THEN 'ACCEPTED' ELSE 'PROCESSED' END, 0,
               $5::timestamptz + (n * interval '1 second'), $5::timestamptz + (n * interval '1 second'),
               CASE WHEN ${isDue("$7", "$8")} THEN NULL ELSE $5::timestamptz + (n * interval '1 second') END,
               $5::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [
          ...range,
          c.eventInbox,
          c.eventInboxQueued,
          BASE_TIMESTAMP,
          EMPTY_PAYLOAD_SHA256,
          tier.isBg,
          dueCutoff,
        ],
      ],
      [
        `INSERT INTO normalized_messages (id, tenant_id, event_inbox_id, connection_id, external_message_id,
          external_group_id, external_participant_id, participant_name, message_text, from_api, from_me,
          provider_timestamp, provider_metadata, processing_status, history_captured_at, created_at)
        SELECT ${u(KIND.MESSAGE, "t", "n")}, ${tenantId}, ${u(KIND.EVENT_INBOX, "t", "n")}, ${metaConn},
               'wamid.in.' || t || '.' || n,
               '120363' || lpad(t::text, 4, '0') || lpad((((n - 1) % $4::int) + 1)::text, 6, '0') || '@g.us',
               (100000000000::bigint + t::bigint * 1000000 + (((n - 1) % $5::int) + 1)::bigint * 1000 + (((n - 1) % 5) + 1)::bigint)::text || '@s.whatsapp.net',
               'Scale Sender ' || (((n - 1) % 20) + 1), 'Synthetic scale message ' || n, false, false,
               $6::timestamptz + (n * interval '1 second'), '{}'::jsonb, 'COMPLETE',
               CASE WHEN (((n - 1) % $4::int) + 1) <= $5::int THEN $6::timestamptz + (n * interval '1 second') ELSE NULL END,
               $6::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [...range, c.messages, c.groups, c.capturedGroups, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO bot_conversations (id, tenant_id, assignment_id, connection_id, flow_version_id,
          external_chat_id, normalized_reference, state, current_node_id, variables, step_count, fencing_token,
          zammad_ticket_id, zammad_ticket_number, last_activity_at, resolved_at, created_at, updated_at)
        SELECT ${u(KIND.CONVERSATION, "t", "n")}, ${tenantId}, ${u(KIND.BOT_ASSIGNMENT)}, ${metaConn}, ${u(KIND.FLOW_VERSION)},
               '1555' || lpad(t::text, 4, '0') || lpad(n::text, 8, '0'),
               'BOT-' || upper(lpad(to_hex(t::bigint * 1000000 + n::bigint), 12, '0')),
               'BOT', 'start', '{}'::jsonb, 1, 1,
               (t::bigint * 1000000 + n::bigint)::text, (t::bigint * 1000000 + n::bigint)::text,
               $4::timestamptz + (n * interval '1 second'), NULL,
               $4::timestamptz + (n * interval '1 second'), $4::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [...range, c.conversations, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO case_correlations (id, tenant_id, group_binding_id, normalized_reference,
          zammad_ticket_id, zammad_ticket_number, state, generation, version, created_at, updated_at)
        SELECT ${u(KIND.CORRELATION, "t", "n")}, ${tenantId}, ${bindingId("((n - 1) % $4::int) + 1")},
               'CASE-' || lpad(n::text, 7, '0'), (t::bigint * 1000000 + n::bigint)::text,
               (t::bigint * 1000000 + n::bigint)::text, CASE WHEN n % 4 = 0 THEN 'RESOLVED' ELSE 'OPEN' END,
               1, 1, $5::timestamptz + (n * interval '1 second'), $5::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [...range, c.correlations, c.groups, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO delivery_outbox (id, tenant_id, connection_id, group_binding_id, zammad_ticket_id,
          zammad_article_id, delivery_origin, message_body, content_type, idempotency_key, state, attempts,
          available_at, external_message_id, external_message_id_sha256, created_at, updated_at)
        SELECT ${u(KIND.DELIVERY, "t", "n")}, ${tenantId}, ${metaConn}, ${bindingId("((n - 1) % $5::int) + 1")},
               (t::bigint * 1000000 + (((n - 1) % $6::int) + 1)::bigint)::text, (100000 + n)::text,
               'TICKET', 'Synthetic outbound reply ' || n, 'text/plain', 'scale-del-' || t || '-' || n,
               CASE WHEN ${isDue("$8", "$9")} THEN 'QUEUED' ELSE 'DELIVERED' END,
               CASE WHEN ${isDue("$8", "$9")} THEN 0 ELSE 1 END,
               $7::timestamptz + (n * interval '1 second'),
               CASE WHEN ${isDue("$8", "$9")} THEN NULL ELSE 'wamid.out.' || t || '.' || n END,
               CASE WHEN ${isDue("$8", "$9")} THEN NULL
                    ELSE app.delivery_external_message_sha256(${tenantId}, ${metaConn}, 'wamid.out.' || t || '.' || n) END,
               $7::timestamptz + (n * interval '1 second'), $7::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [
          ...range,
          c.deliveries,
          c.deliveriesQueued,
          c.groups,
          c.correlations,
          BASE_TIMESTAMP,
          tier.isBg,
          dueCutoff,
        ],
      ],
      [
        `INSERT INTO delivery_receipts (id, tenant_id, delivery_id, connection_id, event_inbox_id, provider,
          external_message_id, receipt_key_sha256, receipt_scope, receipt_status, provider_status,
          provider_timestamp, applied_state, created_at)
        SELECT ${u(KIND.RECEIPT, "t", "n")}, ${tenantId}, ${u(KIND.DELIVERY, "t", "n")}, ${metaConn},
               ${u(KIND.EVENT_INBOX, "t", "n")}, 'META', 'wamid.out.' || t || '.' || n,
               encode(public.digest('scale-rcpt-' || t || '-' || n, 'sha256'), 'hex'),
               'MESSAGE', 'DELIVERED', 'DELIVERED', $4::timestamptz + (n * interval '1 second'),
               'DELIVERED', $4::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [...range, c.receipts, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO quarantine_records (id, tenant_id, source_kind, reason_code, state, connection_id,
          group_binding_id, source_event_inbox_id, safe_summary, version, resolution_code, resolved_at, created_at, updated_at)
        SELECT ${u(KIND.QUARANTINE, "t", "n")}, ${tenantId}, 'INBOUND', 'IDENTIFIER_LIMIT_EXCEEDED',
               CASE WHEN n > ($3::int - $4::int) THEN 'OPEN' ELSE 'RESOLVED' END, ${metaConn},
               ${bindingId("((n - 1) % $5::int) + 1")}, ${u(KIND.EVENT_INBOX, "t", "n")},
               'Synthetic scale review item ' || n, 1,
               CASE WHEN n > ($3::int - $4::int) THEN NULL ELSE 'REVIEWED_NO_ACTION' END,
               CASE WHEN n > ($3::int - $4::int) THEN NULL ELSE $6::timestamptz + (n * interval '1 second') END,
               $6::timestamptz + (n * interval '1 second'), $6::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [...range, c.quarantine, c.quarantineOpen, c.groups, BASE_TIMESTAMP],
      ],
      [
        `INSERT INTO notifications (id, tenant_id, user_id, kind, dedupe_key, params, in_app, occurrences,
          raised_at, read_at, resolved_at, created_at)
        SELECT ${u(KIND.NOTIFICATION, "t", "n")}, ${tenantId}, ${userId}, 'message.not_sent',
               'scale-notif-' || n, jsonb_build_object('count', 1), true, 1,
               $4::timestamptz + (n * interval '1 second'),
               CASE WHEN n % 3 = 0 THEN NULL ELSE $4::timestamptz + (n * interval '1 second') END,
               CASE WHEN n % 5 = 0 THEN NULL ELSE $4::timestamptz + (n * interval '1 second') END,
               $4::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [...range, c.notifications, BASE_TIMESTAMP],
      ],
    ];
  };

  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = 'replica'");
    for (const [sql, params] of baseStatements) await admin.query(sql, params);
    for (const tier of tiers) {
      for (const [sql, params] of tierTableStatements(tier))
        await admin.query(sql, params);
    }
    // Let the real per-tenant chain trigger assign every audit sequence and hash.
    await admin.query("SET LOCAL session_replication_role = 'origin'");
    for (const { tStart, tEnd, counts } of tiers) {
      await admin.query(
        `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, request_id, created_at)
        SELECT ${u(KIND.AUDIT, "t", "n")}, ${tenantId},
               CASE WHEN n % 2 = 0 THEN 'USER' ELSE 'SYSTEM' END,
               CASE WHEN n % 2 = 0 THEN (${userId})::text ELSE 'connector-worker' END,
               CASE WHEN n % 3 = 0 THEN 'delivery.retry_requested' ELSE 'group.binding_updated' END,
               'delivery', (${u(KIND.DELIVERY, "t", "((n - 1) % 20) + 1")})::text,
               'scale-req-' || t || '-' || n, $4::timestamptz + (n * interval '1 second')
          FROM generate_series($1::int, $2::int) AS t CROSS JOIN generate_series(1, $3::int) AS n`,
        [tStart, tEnd, counts.auditEvents, BASE_TIMESTAMP],
      );
    }
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  await admin.query(`ANALYZE tenants, users, ${CLEANUP_TABLES.join(", ")}`);

  const seedDurationMs = Math.round(performance.now() - startedAt);
  const countCols = COUNTED_TABLES.map(
    (t) =>
      `(SELECT count(*)::int FROM ${t} WHERE tenant_id = ANY($1::uuid[])) AS ${t}`,
  ).join(", ");
  const {
    rows: [summary],
  } = await admin.query(
    `SELECT (SELECT count(*)::int FROM tenants WHERE id = ANY($1::uuid[])) AS tenants, ${countCols},
            pg_database_size(current_database())::bigint AS database_bytes`,
    [tenantIds],
  );

  return {
    profile,
    seedDurationMs,
    rowCounts: summary,
    tenantIds,
    userIds,
    multiTenantUserId,
    multiTenantSubject,
    large: tenantDescriptor(1, profile.large),
    small: tenantDescriptor(2, profile.small),
    background: tenantDescriptor(3, profile.background),
  };
}

/**
 * Removes every seeded row and any runtime rows written under the scale tenants,
 * leaving other scenarios in the same shard untouched.
 */
export async function cleanupScaleDataset(
  admin,
  { tenantIds, userIds },
  { rebuildTables = true } = {},
) {
  let deletedRows = 0;
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = 'replica'");
    for (const table of CLEANUP_TABLES) {
      const result = await admin.query(
        `DELETE FROM public.${table} WHERE tenant_id = ANY($1::uuid[])`,
        [tenantIds],
      );
      deletedRows += result.rowCount ?? 0;
    }
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  await admin.query("BEGIN");
  try {
    const tDel = await admin.query(
      "DELETE FROM public.tenants WHERE id = ANY($1::uuid[])",
      [tenantIds],
    );
    const uDel = await admin.query(
      "DELETE FROM public.users WHERE id = ANY($1::uuid[])",
      [userIds],
    );
    deletedRows += (tDel.rowCount ?? 0) + (uDel.rowCount ?? 0);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  const {
    rows: [remaining],
  } = await admin.query(
    `SELECT (SELECT count(*)::int FROM tenants WHERE id = ANY($1::uuid[])) AS tenants,
            (SELECT count(*)::int FROM users WHERE id = ANY($2::uuid[])) AS users`,
    [tenantIds, userIds],
  );
  assert.deepEqual(
    remaining,
    { tenants: 0, users: 0 },
    "Scale dataset cleanup left rows behind",
  );
  // Rebuild written tables outside a transaction so dead tuples and larger indexes
  // never skew query plans or memory for other scenarios in the same shard.
  if (rebuildTables || deletedRows > 0) {
    for (const table of ["tenants", "users", ...CLEANUP_TABLES]) {
      await admin.query(`VACUUM (FULL, ANALYZE) public.${table}`);
    }
  }
}
