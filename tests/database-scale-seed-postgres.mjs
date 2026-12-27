import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

export const BASE_TIMESTAMP = "2025-01-01T00:00:00Z";
export const FUTURE_TIMESTAMP = "2099-01-01T00:00:00Z";

const UUID_PREFIX = "d5ca";

export const KIND = {
  TENANT: 0x0001,
  USER: 0x0002,
  MEMBERSHIP: 0x0003,
  ZAMMAD: 0x0004,
  RULE_SET: 0x0005,
  TRIGGER_RULE: 0x0006,
  CONNECTION: 0x0007,
  SESSION: 0x0008,
  WEBHOOK_ROUTE: 0x0009,
  GROUP: 0x000a,
  BINDING: 0x000b,
  FLOW_FAMILY: 0x000c,
  FLOW_VERSION: 0x000d,
  BOT_ASSIGNMENT: 0x000e,
  CONVERSATION: 0x000f,
  CORRELATION: 0x0010,
  EVENT_INBOX: 0x0011,
  MESSAGE: 0x0012,
  DELIVERY: 0x0013,
  RECEIPT: 0x0014,
  QUARANTINE: 0x0015,
  AUDIT: 0x0016,
  NOTIFICATION: 0x0017,
  LEASE: 0x0018,
  SYNC_OP: 0x0019,
};

/**
 * Deterministic RFC 4122 v4-shaped UUID with reserved `d5ca` prefix so scale rows
 * never collide with other scenarios and require zero randomness.
 */
export function scaleUuid(kindCode, tenantNum, rowNum) {
  const k = kindCode.toString(16).padStart(4, "0");
  const t = tenantNum.toString(16).padStart(4, "0");
  const r = rowNum.toString(16).padStart(12, "0");
  return `${UUID_PREFIX}${k}-${t}-4000-8000-${r}`;
}

function sqlUuidExpr(kindCode, tenantExpr, rowExpr) {
  const k = kindCode.toString(16).padStart(4, "0");
  return `('${UUID_PREFIX}${k}-' || lpad(to_hex((${tenantExpr})::bigint), 4, '0') || '-4000-8000-' || lpad(to_hex((${rowExpr})::bigint), 12, '0'))::uuid`;
}

export const SCALE_PROFILES = Object.freeze({
  ci: Object.freeze({
    name: "ci",
    tenantCount: 120,
    dueBackgroundTenants: 5,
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
    small: Object.freeze({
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
    }),
    background: Object.freeze({
      groups: 3,
      capturedGroups: 1,
      participantsPerCapturedGroup: 10,
      eventInbox: 50,
      eventInboxQueuedPerDueTenant: 5,
      messages: 50,
      conversations: 25,
      correlations: 25,
      deliveries: 50,
      deliveriesQueuedPerDueTenant: 5,
      receipts: 45,
      auditEvents: 40,
      quarantine: 5,
      quarantineOpen: 1,
      notifications: 10,
    }),
    measureIterations: 5,
    ingestionBatchSize: 40,
  }),
  large: Object.freeze({
    name: "large",
    tenantCount: 200,
    dueBackgroundTenants: 10,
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
    small: Object.freeze({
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
    }),
    background: Object.freeze({
      groups: 3,
      capturedGroups: 1,
      participantsPerCapturedGroup: 10,
      eventInbox: 120,
      eventInboxQueuedPerDueTenant: 5,
      messages: 120,
      conversations: 120,
      correlations: 60,
      deliveries: 120,
      deliveriesQueuedPerDueTenant: 5,
      receipts: 115,
      auditEvents: 120,
      quarantine: 10,
      quarantineOpen: 1,
      notifications: 20,
    }),
    measureIterations: 7,
    ingestionBatchSize: 150,
  }),
});

export function resolveScaleProfile(name = process.env.WASALX_PG_SCALE_SIZE ?? "ci") {
  const normalized = String(name).trim().toLowerCase();
  const profile = SCALE_PROFILES[normalized];
  if (!profile) {
    throw new Error(`Unsupported WASALX_PG_SCALE_SIZE "${name}"; expected "ci" or "large"`);
  }
  return profile;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function tenantDescriptor(tenantNum, tier) {
  const tenantId = scaleUuid(KIND.TENANT, tenantNum, 1);
  const ownerUserId = scaleUuid(KIND.USER, tenantNum, 1);
  const metaConnectionId = scaleUuid(KIND.CONNECTION, tenantNum, 1);
  const wahaConnectionId = scaleUuid(KIND.CONNECTION, tenantNum, 2);
  const metaSessionId = scaleUuid(KIND.SESSION, tenantNum, 1);
  const wahaSessionId = scaleUuid(KIND.SESSION, tenantNum, 2);
  const zammadInstanceId = scaleUuid(KIND.ZAMMAD, tenantNum, 1);
  const firstGroupId = scaleUuid(KIND.GROUP, tenantNum, 1);
  const firstBindingId = scaleUuid(KIND.BINDING, tenantNum, 1);
  const wahaRouteTokenHash = sha256Hex(`scale-waha-route-${tenantNum}`);
  const metaExternalKey = `scale-meta-phone-${tenantNum}`;
  const wahaOpaqueSession = `scale-waha-session-${tenantNum}`;
  const wahaHmacRef = `secret://tenants/${tenantId}/connections/${wahaConnectionId}/webhook`;
  const metaHmacRef = `secret://tenants/${tenantId}/connections/${metaConnectionId}/webhook`;
  return {
    tenantNum,
    tenantId,
    ownerUserId,
    metaConnectionId,
    wahaConnectionId,
    metaSessionId,
    wahaSessionId,
    zammadInstanceId,
    firstGroupId,
    firstBindingId,
    firstExternalGroupId: `120363${String(tenantNum).padStart(4, "0")}000001@g.us`,
    wahaRouteTokenHash,
    wahaOpaqueSession,
    wahaRoute: {
      tenant_id: tenantId,
      connection_id: wahaConnectionId,
      provider: "WAHA",
      hmac_secret_reference: wahaHmacRef,
    },
    metaExternalKey,
    metaRoute: {
      tenant_id: tenantId,
      connection_id: metaConnectionId,
      provider: "META",
      hmac_secret_reference: metaHmacRef,
    },
    sampleDeliveryId: scaleUuid(KIND.DELIVERY, tenantNum, Math.max(1, tier.deliveries - 10)),
    sampleTicketNumber: String(tenantNum * 1_000_000 + Math.max(1, tier.correlations - 5)),
    sampleAuditTargetId: scaleUuid(KIND.DELIVERY, tenantNum, 1),
    counts: tier,
  };
}

const FLOW_DEFINITION_JSON = JSON.stringify({
  schemaVersion: 1,
  name: "Scale synthetic workflow",
  start: "start",
  nodes: [
    {
      id: "start",
      type: "message",
      text: "Synthetic welcome",
      next: "done",
    },
    {
      id: "done",
      type: "resolve",
      message: "Synthetic resolved",
    },
  ],
});
const FLOW_SNAPSHOT_SHA256 = sha256Hex(FLOW_DEFINITION_JSON);
const EMPTY_PAYLOAD_SHA256 = sha256Hex("{}");

/**
 * Seeds a deterministic multi-tenant dataset using set-based INSERT ... SELECT generate_series.
 * Uses admin session with session_replication_role = 'replica' to bypass row triggers during bulk load,
 * explicitly populating every trigger-derived column, then runs ANALYZE on all seeded tables.
 */
export async function seedScaleDataset(admin, profile) {
  const startedAt = performance.now();
  const tenantIds = Array.from({ length: profile.tenantCount }, (_, index) =>
    scaleUuid(KIND.TENANT, index + 1, 1),
  );
  const multiTenantUserId = scaleUuid(KIND.USER, 0, 1);
  const multiTenantSubject = "scale-oidc-multitenant-user";
  const userIds = [
    multiTenantUserId,
    ...Array.from({ length: profile.tenantCount }, (_, index) =>
      scaleUuid(KIND.USER, index + 1, 1),
    ),
  ];

  // Clean up any leftovers from an interrupted previous run before seeding.
  await cleanupScaleDataset(admin, { tenantIds, userIds });

  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = 'replica'");

    // 1. Tenants (1..tenantCount)
    await admin.query(
      `INSERT INTO tenants (id, name, slug, state, retention_days, created_at, updated_at)
       SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'Scale Tenant ' || lpad(t::text, 4, '0'),
              'scale-tenant-' || lpad(t::text, 4, '0'),
              'ACTIVE',
              90,
              $2::timestamptz + (t * interval '1 second'),
              $2::timestamptz + (t * interval '1 second')
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );

    // 2. Users (1 owner per tenant + 1 multi-tenant user across all tenants)
    await admin.query(
      `INSERT INTO users (id, oidc_subject, email, display_name, created_at)
       VALUES ($1, $2, 'scale-multi@example.invalid', 'Scale Multi-Tenant Operator', $3::timestamptz)`,
      [multiTenantUserId, multiTenantSubject, BASE_TIMESTAMP],
    );
    await admin.query(
      `INSERT INTO users (id, oidc_subject, email, display_name, created_at)
       SELECT ${sqlUuidExpr(KIND.USER, "t", "1")},
              'scale-oidc-owner-' || lpad(t::text, 4, '0'),
              'scale-owner-' || lpad(t::text, 4, '0') || '@example.invalid',
              'Scale Owner ' || lpad(t::text, 4, '0'),
              $2::timestamptz + (t * interval '1 second')
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );

    // 3. Tenant memberships (owner per tenant + multi-tenant user across all tenants)
    await admin.query(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, role, state, created_at, updated_at)
       SELECT ${sqlUuidExpr(KIND.MEMBERSHIP, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              'tenant_owner',
              'ACTIVE',
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t
       UNION ALL
       SELECT ${sqlUuidExpr(KIND.MEMBERSHIP, "t", "2")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              $3::uuid,
              'tenant_admin',
              'ACTIVE',
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP, multiTenantUserId],
    );

    // 4. Tenant settings & retention policies (future next_sweep_at so privacy sweeps don't pollute due work)
    await admin.query(
      `INSERT INTO tenant_settings (
         tenant_id, group_workspace_enabled, group_history_default_retention_days,
         group_history_default_visibility
       )
       SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")}, true, 90, 'ALL_AGENTS'
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount],
    );
    await admin.query(
      `INSERT INTO retention_policies (
         tenant_id, state, resolved_case_days, include_open_cases, media_days,
         unmatched_diagnostic_hours, export_ttl_hours, next_sweep_at, created_at, updated_at
       )
       SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'ACTIVE', 90, false, 90, 24, 24, $2::timestamptz, $3::timestamptz, $3::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, FUTURE_TIMESTAMP, BASE_TIMESTAMP],
    );

    // 5. Zammad instances (1 WORKING instance per tenant)
    await admin.query(
      `INSERT INTO zammad_instances (
         id, tenant_id, base_url, version, state, database_reference,
         search_namespace, storage_prefix, service_secret_reference,
         agent_base_url, last_healthy_at, created_at
       )
       SELECT ${sqlUuidExpr(KIND.ZAMMAD, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'https://zammad-' || t::text || '.example.invalid',
              '6.4.1',
              'WORKING',
              'db://scale/' || t::text,
              'scale_' || t::text,
              'storage://scale/' || t::text,
              'secret://tenants/' || (${sqlUuidExpr(KIND.TENANT, "t", "1")})::text || '/zammad',
              'https://agent-' || t::text || '.example.invalid',
              $2::timestamptz,
              $3::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, FUTURE_TIMESTAMP, BASE_TIMESTAMP],
    );

    // 6. Connections (1 META + 1 WAHA per tenant)
    await admin.query(
      `INSERT INTO connections (
         id, tenant_id, name, provider, engine, phone_e164, state,
         secret_reference, created_at, updated_at
       )
       SELECT ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'Scale Meta ' || lpad(t::text, 4, '0'),
              'META',
              'CLOUD_API',
              '+1555' || lpad(t::text, 7, '0'),
              'WORKING',
              'secret://tenants/' || (${sqlUuidExpr(KIND.TENANT, "t", "1")})::text || '/connections/' || (${sqlUuidExpr(KIND.CONNECTION, "t", "1")})::text || '/meta',
              $2::timestamptz + (t * interval '1 second'),
              $2::timestamptz + (t * interval '1 second')
         FROM generate_series(1, $1::int) AS t
       UNION ALL
       SELECT ${sqlUuidExpr(KIND.CONNECTION, "t", "2")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'Scale WAHA ' || lpad(t::text, 4, '0'),
              'WAHA',
              'GOWS',
              '+1666' || lpad(t::text, 7, '0'),
              'WORKING',
              'secret://tenants/' || (${sqlUuidExpr(KIND.TENANT, "t", "1")})::text || '/connections/' || (${sqlUuidExpr(KIND.CONNECTION, "t", "2")})::text || '/waha',
              $2::timestamptz + (t * interval '1 second') + interval '500 milliseconds',
              $2::timestamptz + (t * interval '1 second') + interval '500 milliseconds'
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );

    // 7. Provider sessions (1 ACTIVE WORKING session per connection)
    await admin.query(
      `INSERT INTO provider_sessions (
         id, tenant_id, connection_id, opaque_session_id, state,
         session_storage_reference, ownership_state, provider_state_data, created_at
       )
       SELECT ${sqlUuidExpr(KIND.SESSION, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
              'scale-meta-phone-' || t::text,
              'WORKING',
              'meta-cloud://scale-waba-' || t::text || '/scale-meta-phone-' || t::text,
              'ACTIVE',
              jsonb_build_object('wabaId', 'scale-waba-' || t::text),
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t
       UNION ALL
       SELECT ${sqlUuidExpr(KIND.SESSION, "t", "2")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.CONNECTION, "t", "2")},
              'scale-waha-session-' || t::text,
              'WORKING',
              'storage://scale/waha/' || t::text,
              'ACTIVE',
              '{}'::jsonb,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );

    // 8. Webhook routes (1 META + 1 WAHA per tenant)
    await admin.query(
      `INSERT INTO webhook_routes (
         id, tenant_id, connection_id, provider, route_token_sha256, external_key,
         hmac_secret_reference, state, admission_opened_at, created_at, updated_at
       )
       SELECT ${sqlUuidExpr(KIND.WEBHOOK_ROUTE, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
              'META',
              NULL,
              'scale-meta-phone-' || t::text,
              'secret://tenants/' || (${sqlUuidExpr(KIND.TENANT, "t", "1")})::text || '/connections/' || (${sqlUuidExpr(KIND.CONNECTION, "t", "1")})::text || '/webhook',
              'ACTIVE',
              $2::timestamptz,
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t
       UNION ALL
       SELECT ${sqlUuidExpr(KIND.WEBHOOK_ROUTE, "t", "2")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.CONNECTION, "t", "2")},
              'WAHA',
              encode(public.digest('scale-waha-route-' || t::text, 'sha256'), 'hex'),
              NULL,
              'secret://tenants/' || (${sqlUuidExpr(KIND.TENANT, "t", "1")})::text || '/connections/' || (${sqlUuidExpr(KIND.CONNECTION, "t", "2")})::text || '/webhook',
              'ACTIVE',
              $2::timestamptz,
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );

    // 9. Rule sets & trigger rules (1 ACTIVE rule set + 1 trigger rule per tenant)
    await admin.query(
      `INSERT INTO rule_sets (id, tenant_id, name, version, state, created_by, created_at, activated_at)
       SELECT ${sqlUuidExpr(KIND.RULE_SET, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'Scale Default Rules',
              1,
              'ACTIVE',
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );
    await admin.query(
      `INSERT INTO trigger_rules (
         id, tenant_id, rule_set_id, name, matcher_type, pattern, matcher_options, priority, enabled
       )
       SELECT ${sqlUuidExpr(KIND.TRIGGER_RULE, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.RULE_SET, "t", "1")},
              'Case Reference',
              'prefix_length',
              'CASE-',
              '{"prefix":"CASE-","digitLength":6}'::jsonb,
              1,
              true
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount],
    );

    // 10. Bot flow families, versions, assignments (1 per tenant on META connection)
    await admin.query(
      `INSERT INTO bot_flow_families (id, tenant_id, name, created_by, created_at)
       SELECT ${sqlUuidExpr(KIND.FLOW_FAMILY, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              'Scale Direct Flow',
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );
    await admin.query(
      `INSERT INTO bot_flow_versions (
         id, tenant_id, family_id, version, state, revision, definition,
         snapshot_sha256, created_by, activated_by, created_at, activated_at
       )
       SELECT ${sqlUuidExpr(KIND.FLOW_VERSION, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.FLOW_FAMILY, "t", "1")},
              1,
              'ACTIVE',
              1,
              $3::jsonb,
              $4,
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP, FLOW_DEFINITION_JSON, FLOW_SNAPSHOT_SHA256],
    );
    await admin.query(
      `INSERT INTO bot_assignments (
         id, tenant_id, connection_id, flow_family_id, flow_version_id,
         zammad_group_id, state, revision, created_by, updated_by, created_at, updated_at
       )
       SELECT ${sqlUuidExpr(KIND.BOT_ASSIGNMENT, "t", "1")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
              ${sqlUuidExpr(KIND.FLOW_FAMILY, "t", "1")},
              ${sqlUuidExpr(KIND.FLOW_VERSION, "t", "1")},
              '2',
              'ACTIVE',
              1,
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              $2::timestamptz,
              $2::timestamptz
         FROM generate_series(1, $1::int) AS t`,
      [profile.tenantCount, BASE_TIMESTAMP],
    );

    // Helper expression for per-tenant counts: t=1 large, t=2 small, t>=3 background
    const tierSpec = [
      { label: "large", tStart: 1, tEnd: 1, counts: profile.large, queuedEventCount: () => profile.large.eventInboxQueued, queuedDeliveryCount: () => profile.large.deliveriesQueued },
      { label: "small", tStart: 2, tEnd: 2, counts: profile.small, queuedEventCount: () => profile.small.eventInboxQueued, queuedDeliveryCount: () => profile.small.deliveriesQueued },
      { label: "background", tStart: 3, tEnd: profile.tenantCount, counts: profile.background, queuedEventCount: () => profile.background.eventInboxQueuedPerDueTenant, queuedDeliveryCount: () => profile.background.deliveriesQueuedPerDueTenant },
    ];

    // 11. WhatsApp groups, group bindings, group workspace settings, participants
    for (const tier of tierSpec) {
      await admin.query(
        `INSERT INTO whatsapp_groups (
           id, tenant_id, connection_id, external_group_id, display_name,
           participant_count, participant_count_known, sync_state, last_synced_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.GROUP, "t", "g")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                '120363' || lpad(t::text, 4, '0') || lpad(g::text, 6, '0') || '@g.us',
                'Scale Group ' || lpad(t::text, 4, '0') || '-' || lpad(g::text, 4, '0'),
                CASE WHEN g <= $4::int THEN $5::int ELSE 10 END,
                true,
                'ACTIVE',
                $6::timestamptz,
                $6::timestamptz
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS g`,
        [
          tier.tStart,
          tier.tEnd,
          tier.counts.groups,
          tier.counts.capturedGroups,
          tier.counts.participantsPerCapturedGroup,
          BASE_TIMESTAMP,
        ],
      );

      await admin.query(
        `INSERT INTO group_bindings (
           id, tenant_id, whatsapp_group_id, rule_set_id, zammad_group_id,
           default_priority, assignment_mode, acknowledgement_template, agent_prefix,
           max_identifiers, media_enabled, retention_days, state,
           routing_provider, routing_group_id, created_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.BINDING, "t", "g")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.GROUP, "t", "g")},
                ${sqlUuidExpr(KIND.RULE_SET, "t", "1")},
                '2',
                'normal',
                'zammad_auto',
                'Ticket #{ticket_number}',
                'Agent:',
                20,
                true,
                90,
                'ACTIVE',
                'META',
                '120363' || lpad(t::text, 4, '0') || lpad(g::text, 6, '0') || '@g.us',
                $4::timestamptz,
                $4::timestamptz
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS g`,
        [tier.tStart, tier.tEnd, tier.counts.groups, BASE_TIMESTAMP],
      );

      await admin.query(
        `INSERT INTO group_workspace_settings (
           tenant_id, whatsapp_group_id, capture_enabled, enabled_at,
           retention_days, visibility, version, updated_by, created_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.GROUP, "t", "g")},
                true,
                $4::timestamptz,
                90,
                'ALL_AGENTS',
                1,
                ${sqlUuidExpr(KIND.USER, "t", "1")},
                $4::timestamptz,
                $4::timestamptz
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS g`,
        [tier.tStart, tier.tEnd, tier.counts.capturedGroups, BASE_TIMESTAMP],
      );

      await admin.query(
        `INSERT INTO group_workspace_participants (
           tenant_id, whatsapp_group_id, external_participant_id,
           normalized_phone, display_name, synchronized_at
         )
         SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.GROUP, "t", "g")},
                (100000000000::bigint + (t::bigint * 1000000) + (g::bigint * 1000) + p::bigint)::text || '@s.whatsapp.net',
                '+' || (100000000000::bigint + (t::bigint * 1000000) + (g::bigint * 1000) + p::bigint)::text,
                'Scale Member ' || p::text,
                $5::timestamptz
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS g
           CROSS JOIN generate_series(1, $4::int) AS p`,
        [
          tier.tStart,
          tier.tEnd,
          tier.counts.capturedGroups,
          tier.counts.participantsPerCapturedGroup,
          BASE_TIMESTAMP,
        ],
      );
    }

    // Seed 2 captured WAHA groups on large & small tenants so synchronizeGroups exercises roster sync too.
    await admin.query(
      `INSERT INTO whatsapp_groups (
         id, tenant_id, connection_id, external_group_id, display_name,
         participant_count, participant_count_known, sync_state, last_synced_at, updated_at
       )
       SELECT ${sqlUuidExpr(KIND.GROUP, "t", "10000 + g")},
              ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.CONNECTION, "t", "2")},
              '120363' || lpad(t::text, 4, '0') || '9' || lpad(g::text, 5, '0') || '@g.us',
              'Scale WAHA Group ' || lpad(t::text, 4, '0') || '-' || g::text,
              25,
              true,
              'ACTIVE',
              $1::timestamptz,
              $1::timestamptz
         FROM generate_series(1, 2) AS t
         CROSS JOIN generate_series(1, 2) AS g`,
      [BASE_TIMESTAMP],
    );
    await admin.query(
      `INSERT INTO group_workspace_settings (
         tenant_id, whatsapp_group_id, capture_enabled, enabled_at,
         retention_days, visibility, version, updated_by, created_at, updated_at
       )
       SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.GROUP, "t", "10000 + g")},
              true,
              $1::timestamptz,
              90,
              'ALL_AGENTS',
              1,
              ${sqlUuidExpr(KIND.USER, "t", "1")},
              $1::timestamptz,
              $1::timestamptz
         FROM generate_series(1, 2) AS t
         CROSS JOIN generate_series(1, 2) AS g`,
      [BASE_TIMESTAMP],
    );
    await admin.query(
      `INSERT INTO group_workspace_participants (
         tenant_id, whatsapp_group_id, external_participant_id,
         normalized_phone, display_name, synchronized_at
       )
       SELECT ${sqlUuidExpr(KIND.TENANT, "t", "1")},
              ${sqlUuidExpr(KIND.GROUP, "t", "10000 + g")},
              (200000000000::bigint + (t::bigint * 1000000) + (g::bigint * 1000) + p::bigint)::text || '@s.whatsapp.net',
              '+' || (200000000000::bigint + (t::bigint * 1000000) + (g::bigint * 1000) + p::bigint)::text,
              'WAHA Member ' || p::text,
              $1::timestamptz
         FROM generate_series(1, 2) AS t
         CROSS JOIN generate_series(1, 2) AS g
         CROSS JOIN generate_series(1, 25) AS p`,
      [BASE_TIMESTAMP],
    );

    // 12. High-volume tables per tier
    const dueBackgroundCutoff = 2 + profile.dueBackgroundTenants;
    for (const tier of tierSpec) {
      const isBg = tier.label === "background";

      // event_inbox
      await admin.query(
        `INSERT INTO event_inbox (
           id, tenant_id, connection_id, provider, provider_event_id, provider_event_id_sha256,
           event_type, payload, payload_sha256, status, attempts,
           available_at, received_at, processed_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.EVENT_INBOX, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                'META',
                'scale-evt-' || t::text || '-' || n::text,
                app.webhook_event_id_sha256(
                  ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                  ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                  'META',
                  'scale-evt-' || t::text || '-' || n::text
                ),
                'messages',
                '{}'::jsonb,
                $6,
                CASE WHEN (NOT $7::boolean OR t <= $8::int) AND n > ($3::int - $4::int) THEN 'ACCEPTED' ELSE 'PROCESSED' END,
                0,
                $5::timestamptz + (n * interval '1 second'),
                $5::timestamptz + (n * interval '1 second'),
                CASE WHEN (NOT $7::boolean OR t <= $8::int) AND n > ($3::int - $4::int) THEN NULL ELSE $5::timestamptz + (n * interval '1 second') END,
                $5::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [
          tier.tStart,
          tier.tEnd,
          tier.counts.eventInbox,
          tier.queuedEventCount(),
          BASE_TIMESTAMP,
          EMPTY_PAYLOAD_SHA256,
          isBg,
          dueBackgroundCutoff,
        ],
      );

      // normalized_messages
      await admin.query(
        `INSERT INTO normalized_messages (
           id, tenant_id, event_inbox_id, connection_id, external_message_id,
           external_group_id, external_participant_id, participant_name, message_text,
           from_api, from_me, provider_timestamp, provider_metadata,
           processing_status, history_captured_at, created_at
         )
         SELECT ${sqlUuidExpr(KIND.MESSAGE, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.EVENT_INBOX, "t", "n")},
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                'wamid.in.' || t::text || '.' || n::text,
                '120363' || lpad(t::text, 4, '0') || lpad((((n - 1) % $4::int) + 1)::text, 6, '0') || '@g.us',
                (100000000000::bigint + (t::bigint * 1000000) + (((n - 1) % $5::int) + 1)::bigint * 1000 + (((n - 1) % 5) + 1)::bigint)::text || '@s.whatsapp.net',
                'Scale Sender ' || (((n - 1) % 20) + 1)::text,
                'Synthetic scale message ' || n::text,
                false,
                false,
                $6::timestamptz + (n * interval '1 second'),
                '{}'::jsonb,
                'COMPLETE',
                CASE WHEN (((n - 1) % $4::int) + 1) <= $5::int THEN $6::timestamptz + (n * interval '1 second') ELSE NULL END,
                $6::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [
          tier.tStart,
          tier.tEnd,
          tier.counts.messages,
          tier.counts.groups,
          tier.counts.capturedGroups,
          BASE_TIMESTAMP,
        ],
      );

      // bot_conversations
      await admin.query(
        `INSERT INTO bot_conversations (
           id, tenant_id, assignment_id, connection_id, flow_version_id,
           external_chat_id, state, current_node_id, variables, step_count,
           fencing_token, zammad_ticket_id, zammad_ticket_number,
           last_activity_at, resolved_at, created_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.CONVERSATION, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.BOT_ASSIGNMENT, "t", "1")},
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                ${sqlUuidExpr(KIND.FLOW_VERSION, "t", "1")},
                '1555' || lpad(t::text, 4, '0') || lpad(n::text, 8, '0'),
                'BOT',
                'start',
                '{}'::jsonb,
                1,
                1,
                (t::bigint * 1000000 + n::bigint)::text,
                (t::bigint * 1000000 + n::bigint)::text,
                $4::timestamptz + (n * interval '1 second'),
                NULL,
                $4::timestamptz + (n * interval '1 second'),
                $4::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [tier.tStart, tier.tEnd, tier.counts.conversations, BASE_TIMESTAMP],
      );

      // case_correlations
      await admin.query(
        `INSERT INTO case_correlations (
           id, tenant_id, group_binding_id, normalized_reference,
           zammad_ticket_id, zammad_ticket_number, state,
           generation, version, created_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.CORRELATION, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.BINDING, "t", "((n - 1) % $4::int) + 1")},
                'CASE-' || lpad(n::text, 7, '0'),
                (t::bigint * 1000000 + n::bigint)::text,
                (t::bigint * 1000000 + n::bigint)::text,
                CASE WHEN n % 4 = 0 THEN 'RESOLVED' ELSE 'OPEN' END,
                1,
                1,
                $5::timestamptz + (n * interval '1 second'),
                $5::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [tier.tStart, tier.tEnd, tier.counts.correlations, tier.counts.groups, BASE_TIMESTAMP],
      );

      // delivery_outbox
      await admin.query(
        `INSERT INTO delivery_outbox (
           id, tenant_id, connection_id, group_binding_id,
           zammad_ticket_id, zammad_article_id, delivery_origin,
           message_body, content_type, idempotency_key, state, attempts,
           available_at, external_message_id, external_message_id_sha256,
           created_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.DELIVERY, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                ${sqlUuidExpr(KIND.BINDING, "t", "((n - 1) % $5::int) + 1")},
                (t::bigint * 1000000 + (((n - 1) % $6::int) + 1)::bigint)::text,
                (100000 + n)::text,
                'TICKET',
                'Synthetic outbound reply ' || n::text,
                'text/plain',
                'scale-del-' || t::text || '-' || n::text,
                CASE WHEN (NOT $8::boolean OR t <= $9::int) AND n > ($3::int - $4::int) THEN 'QUEUED' ELSE 'DELIVERED' END,
                CASE WHEN (NOT $8::boolean OR t <= $9::int) AND n > ($3::int - $4::int) THEN 0 ELSE 1 END,
                $7::timestamptz + (n * interval '1 second'),
                CASE WHEN (NOT $8::boolean OR t <= $9::int) AND n > ($3::int - $4::int) THEN NULL ELSE 'wamid.out.' || t::text || '.' || n::text END,
                CASE WHEN (NOT $8::boolean OR t <= $9::int) AND n > ($3::int - $4::int) THEN NULL
                     ELSE app.delivery_external_message_sha256(
                       ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                       ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                       'wamid.out.' || t::text || '.' || n::text
                     ) END,
                $7::timestamptz + (n * interval '1 second'),
                $7::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [
          tier.tStart,
          tier.tEnd,
          tier.counts.deliveries,
          tier.queuedDeliveryCount(),
          tier.counts.groups,
          tier.counts.correlations,
          BASE_TIMESTAMP,
          isBg,
          dueBackgroundCutoff,
        ],
      );

      // delivery_receipts (1 receipt per DELIVERED delivery up to tier.counts.receipts)
      await admin.query(
        `INSERT INTO delivery_receipts (
           id, tenant_id, delivery_id, connection_id, event_inbox_id, provider,
           external_message_id, receipt_key_sha256, receipt_scope, receipt_status,
           provider_status, provider_timestamp, applied_state, created_at
         )
         SELECT ${sqlUuidExpr(KIND.RECEIPT, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.DELIVERY, "t", "n")},
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                ${sqlUuidExpr(KIND.EVENT_INBOX, "t", "n")},
                'META',
                'wamid.out.' || t::text || '.' || n::text,
                encode(public.digest('scale-rcpt-' || t::text || '-' || n::text, 'sha256'), 'hex'),
                'MESSAGE',
                'DELIVERED',
                'DELIVERED',
                $4::timestamptz + (n * interval '1 second'),
                'DELIVERED',
                $4::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [tier.tStart, tier.tEnd, tier.counts.receipts, BASE_TIMESTAMP],
      );

      // quarantine_records
      await admin.query(
        `INSERT INTO quarantine_records (
           id, tenant_id, source_kind, reason_code, state, connection_id,
           group_binding_id, source_event_inbox_id, safe_summary, version,
           resolution_code, resolved_at, created_at, updated_at
         )
         SELECT ${sqlUuidExpr(KIND.QUARANTINE, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                'INBOUND',
                'IDENTIFIER_LIMIT_EXCEEDED',
                CASE WHEN n > ($3::int - $4::int) THEN 'OPEN' ELSE 'RESOLVED' END,
                ${sqlUuidExpr(KIND.CONNECTION, "t", "1")},
                ${sqlUuidExpr(KIND.BINDING, "t", "((n - 1) % $5::int) + 1")},
                ${sqlUuidExpr(KIND.EVENT_INBOX, "t", "n")},
                'Synthetic scale review item ' || n::text,
                1,
                CASE WHEN n > ($3::int - $4::int) THEN NULL ELSE 'REVIEWED_NO_ACTION' END,
                CASE WHEN n > ($3::int - $4::int) THEN NULL ELSE $6::timestamptz + (n * interval '1 second') END,
                $6::timestamptz + (n * interval '1 second'),
                $6::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [
          tier.tStart,
          tier.tEnd,
          tier.counts.quarantine,
          tier.counts.quarantineOpen,
          tier.counts.groups,
          BASE_TIMESTAMP,
        ],
      );

      // audit_events
      await admin.query(
        `INSERT INTO audit_events (
           id, tenant_id, actor_type, actor_id, action, target_type, target_id,
           request_id, created_at
         )
         SELECT ${sqlUuidExpr(KIND.AUDIT, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                CASE WHEN n % 2 = 0 THEN 'USER' ELSE 'SYSTEM' END,
                CASE WHEN n % 2 = 0 THEN (${sqlUuidExpr(KIND.USER, "t", "1")})::text ELSE 'connector-worker' END,
                CASE WHEN n % 3 = 0 THEN 'delivery.retry_requested' ELSE 'group.binding_updated' END,
                'delivery',
                (${sqlUuidExpr(KIND.DELIVERY, "t", "((n - 1) % 20) + 1")})::text,
                'scale-req-' || t::text || '-' || n::text,
                $4::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [tier.tStart, tier.tEnd, tier.counts.auditEvents, BASE_TIMESTAMP],
      );

      // notifications
      await admin.query(
        `INSERT INTO notifications (
           id, tenant_id, user_id, kind, dedupe_key, params, in_app, occurrences,
           raised_at, read_at, resolved_at, created_at
         )
         SELECT ${sqlUuidExpr(KIND.NOTIFICATION, "t", "n")},
                ${sqlUuidExpr(KIND.TENANT, "t", "1")},
                ${sqlUuidExpr(KIND.USER, "t", "1")},
                'message.not_sent',
                'scale-notif-' || n::text,
                jsonb_build_object('count', 1),
                true,
                1,
                $4::timestamptz + (n * interval '1 second'),
                CASE WHEN n % 3 = 0 THEN NULL ELSE $4::timestamptz + (n * interval '1 second') END,
                CASE WHEN n % 5 = 0 THEN NULL ELSE $4::timestamptz + (n * interval '1 second') END,
                $4::timestamptz + (n * interval '1 second')
           FROM generate_series($1::int, $2::int) AS t
           CROSS JOIN generate_series(1, $3::int) AS n`,
        [tier.tStart, tier.tEnd, tier.counts.notifications, BASE_TIMESTAMP],
      );
    }

    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  // Refresh planner statistics so EXPLAIN plans reflect the seeded multi-tenant distribution.
  await admin.query(`ANALYZE
    tenants, users, tenant_memberships, tenant_settings, retention_policies,
    zammad_instances, connections, provider_sessions, webhook_routes,
    rule_sets, trigger_rules, whatsapp_groups, group_bindings,
    group_workspace_settings, group_workspace_participants,
    bot_flow_families, bot_flow_versions, bot_assignments, bot_conversations,
    case_correlations, event_inbox, normalized_messages,
    delivery_outbox, delivery_attempts, delivery_receipts,
    quarantine_records, audit_events, notifications`);

  const seedDurationMs = Math.round(performance.now() - startedAt);
  const { rows: [summary] } = await admin.query(
    `SELECT
       (SELECT count(*)::int FROM tenants WHERE id = ANY($1::uuid[])) AS tenants,
       (SELECT count(*)::int FROM event_inbox WHERE tenant_id = ANY($1::uuid[])) AS event_inbox,
       (SELECT count(*)::int FROM normalized_messages WHERE tenant_id = ANY($1::uuid[])) AS normalized_messages,
       (SELECT count(*)::int FROM bot_conversations WHERE tenant_id = ANY($1::uuid[])) AS bot_conversations,
       (SELECT count(*)::int FROM case_correlations WHERE tenant_id = ANY($1::uuid[])) AS case_correlations,
       (SELECT count(*)::int FROM delivery_outbox WHERE tenant_id = ANY($1::uuid[])) AS delivery_outbox,
       (SELECT count(*)::int FROM delivery_receipts WHERE tenant_id = ANY($1::uuid[])) AS delivery_receipts,
       (SELECT count(*)::int FROM audit_events WHERE tenant_id = ANY($1::uuid[])) AS audit_events,
       (SELECT count(*)::int FROM quarantine_records WHERE tenant_id = ANY($1::uuid[])) AS quarantine_records,
       (SELECT count(*)::int FROM notifications WHERE tenant_id = ANY($1::uuid[])) AS notifications,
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
export async function cleanupScaleDataset(admin, dataset) {
  const { tenantIds, userIds } = dataset;
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = 'replica'");
    // Delete append-only and large child tables directly first to bypass append-only triggers
    // and avoid slow cascading trigger cascades across tens/hundreds of thousands of rows.
    for (const table of [
      "delivery_receipts",
      "delivery_attempts",
      "delivery_ticket_links",
      "delivery_media",
      "audit_events",
      "notifications",
      "quarantine_records",
      "normalized_messages",
      "bot_conversation_events",
      "delivery_outbox",
      "case_correlations",
      "bot_conversations",
      "event_inbox",
      "group_workspace_participants",
      "group_workspace_settings",
      "group_bindings",
      "whatsapp_groups",
      "trigger_rules",
      "rule_sets",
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
    ]) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = ANY($1::uuid[])`, [tenantIds]);
    }
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  // Normal-mode delete catches any smaller dependent rows created by product code via ON DELETE CASCADE.
  await admin.query("BEGIN");
  try {
    await admin.query("DELETE FROM public.tenants WHERE id = ANY($1::uuid[])", [tenantIds]);
    await admin.query("DELETE FROM public.users WHERE id = ANY($1::uuid[])", [userIds]);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  const { rows: [remaining] } = await admin.query(
    `SELECT
       (SELECT count(*)::int FROM tenants WHERE id = ANY($1::uuid[])) AS tenants,
       (SELECT count(*)::int FROM users WHERE id = ANY($2::uuid[])) AS users`,
    [tenantIds, userIds],
  );
  assert.deepEqual(remaining, { tenants: 0, users: 0 }, "Scale dataset cleanup left rows behind");
}
