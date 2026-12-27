import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Client, Pool } from "pg";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { CasesController } from "../services/control-api/dist/cases.controller.js";
import { ConnectionsController } from "../services/control-api/dist/connections.controller.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { DeliveriesController } from "../services/control-api/dist/deliveries.controller.js";
import { GroupsController } from "../services/control-api/dist/groups.controller.js";
import { ZammadGroupWorkspaceController } from "../services/control-api/dist/group-workspace.controller.js";
import { NotificationsController } from "../services/control-api/dist/notifications.controller.js";
import { QuarantineController } from "../services/control-api/dist/quarantine.controller.js";
import { synchronizeGroups } from "../services/connector-worker/dist/services/connector-worker/src/connection-operation-repository.js";
import { DurableSchedulerRepository } from "../services/connector-worker/dist/services/connector-worker/src/durable-scheduler-repository.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";
import {
  KIND,
  cleanupScaleDataset,
  resolveScaleProfile,
  scaleUuid,
  seedScaleDataset,
} from "./database-scale-seed-postgres.mjs";

const IGNORED_SQL =
  /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|SELECT\s+set_config\(|SELECT\s+pg_advisory_xact_lock\()/iu;

const LEAF_SCAN_TYPES = new Set([
  "Seq Scan",
  "Index Scan",
  "Index Only Scan",
  "Bitmap Heap Scan",
  "Tid Scan",
  "Tid Range Scan",
  "Subquery Scan",
  "Function Scan",
]);

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return Number(sorted[index].toFixed(2));
}

function createCapturingPool(connectionString, max = 8) {
  const pool = new Pool({
    connectionString,
    options: "-c jit=off",
    max,
    statement_timeout: 30_000,
    application_name: "wasalx-scale-probe",
  });
  let captureBucket = null;

  const recordQuery = (text, values) => {
    if (!captureBucket || typeof text !== "string" || IGNORED_SQL.test(text)) return;
    captureBucket.push({
      sql: text,
      values: Array.isArray(values) ? [...values] : [],
    });
  };

  const originalQuery = pool.query.bind(pool);
  pool.query = (...args) => {
    const first = args[0];
    if (typeof first === "string") recordQuery(first, args[1]);
    else if (first && typeof first === "object" && typeof first.text === "string") {
      recordQuery(first.text, first.values);
    }
    return originalQuery(...args);
  };

  const originalConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    const client = await originalConnect(...args);
    if (!client.__scaleWrapped) {
      const clientQuery = client.query.bind(client);
      client.query = (...queryArgs) => {
        const first = queryArgs[0];
        if (typeof first === "string") recordQuery(first, queryArgs[1]);
        else if (first && typeof first === "object" && typeof first.text === "string") {
          recordQuery(first.text, first.values);
        }
        return clientQuery(...queryArgs);
      };
      client.__scaleWrapped = true;
    }
    return client;
  };

  return {
    pool,
    async capture(fn) {
      const statements = [];
      const previous = captureBucket;
      captureBucket = statements;
      try {
        const result = await fn();
        return { result, statements };
      } finally {
        captureBucket = previous;
      }
    },
    close: () => pool.end(),
  };
}

function walkPlan(node, acc) {
  if (!node || typeof node !== "object") return;
  const nodeType = node["Node Type"] ?? "Unknown";
  const loops = node["Actual Loops"] ?? 1;
  const actualRows = (node["Actual Rows"] ?? 0) * loops;
  const removedFilter = (node["Rows Removed by Filter"] ?? 0) * loops;
  const removedRecheck = (node["Rows Removed by Index Recheck"] ?? 0) * loops;

  if (nodeType === "Seq Scan") {
    acc.seqScans.push({
      table: node["Relation Name"] ?? "unknown",
      actualRows,
      rowsRemoved: removedFilter,
    });
  } else if (
    nodeType === "Index Scan" ||
    nodeType === "Index Only Scan" ||
    nodeType === "Bitmap Index Scan"
  ) {
    acc.indexScans.push({
      nodeType,
      table: node["Relation Name"] ?? null,
      index: node["Index Name"] ?? null,
    });
  } else if (nodeType === "Function Scan") {
    acc.functionScans.push(node["Function Name"] ?? "unknown");
  }

  if (LEAF_SCAN_TYPES.has(nodeType)) {
    acc.rowsExamined += actualRows + removedFilter + removedRecheck;
  }

  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) walkPlan(child, acc);
  }
}

async function explainStatement(client, tenantId, statement) {
  await client.query("BEGIN");
  try {
    if (tenantId) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    const { rows } = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.sql}`,
      statement.values,
    );
    const root = rows[0]["QUERY PLAN"][0];
    const plan = root.Plan;
    const acc = {
      seqScans: [],
      indexScans: [],
      functionScans: [],
      rowsExamined: 0,
    };
    walkPlan(plan, acc);
    const sharedHit = plan["Shared Hit Blocks"] ?? 0;
    const sharedRead = plan["Shared Read Blocks"] ?? 0;
    const summaryParts = [
      ...acc.seqScans.map((scan) => `SeqScan(${scan.table})`),
      ...acc.indexScans.map((scan) => `${scan.nodeType.replaceAll(" ", "")}(${scan.index ?? scan.table})`),
      ...acc.functionScans.map((fn) => `FunctionScan(${fn})`),
    ];
    return {
      sharedBuffers: sharedHit + sharedRead,
      sharedHit,
      sharedRead,
      rowsExamined: acc.rowsExamined,
      executionTimeMs: root["Execution Time"] ?? 0,
      seqScans: acc.seqScans,
      indexScans: acc.indexScans,
      functionScans: acc.functionScans,
      planSummary: [...new Set(summaryParts)].slice(0, 6).join(", ") || plan["Node Type"],
    };
  } finally {
    await client.query("ROLLBACK");
  }
}

async function assertNoTenantRejected(client, statement) {
  await client.query("BEGIN");
  try {
    await assert.rejects(
      () => client.query(statement.sql, statement.values),
      (error) => error?.code === "42501",
      "Tenant-scoped query must fail with 42501 when app.tenant_id is unset",
    );
  } finally {
    await client.query("ROLLBACK");
  }
}

function tenantRequest(tenant, id = "scale-request") {
  return {
    id,
    principal: {
      tenantId: tenant.tenantId,
      userId: tenant.ownerUserId,
      role: "tenant_owner",
      subject: `scale-oidc-owner-${String(tenant.tenantNum).padStart(4, "0")}`,
    },
  };
}

function zammadRequest(tenant) {
  return {
    claims: {
      tenantId: tenant.tenantId,
      userId: "1",
      groupIds: ["2"],
      instanceId: tenant.zammadInstanceId,
      groupAdmin: true,
    },
  };
}

function assertIdsOwnedByTenant(rows, tenantNum, idField = "id", label = "rows") {
  assert.ok(rows.length > 0, `${label}: expected non-empty result`);
  const expectedTenantHex = `-${tenantNum.toString(16).padStart(4, "0")}-`;
  for (const row of rows) {
    const value = String(row[idField] ?? "");
    assert.ok(
      value.includes(expectedTenantHex),
      `${label}: row ${idField}=${value} does not belong to tenant #${tenantNum}`,
    );
  }
}

function assertAllTenantField(rows, tenantId, field = "tenantId", label = "rows") {
  assert.ok(rows.length > 0, `${label}: expected non-empty result`);
  for (const row of rows) {
    assert.equal(row[field], tenantId, `${label}: leaked row from another tenant`);
  }
}

/**
 * Data-driven registry of hot-path scale cases.
 *
 * Sibling workers can add a case by appending an entry with:
 * - `name`: unique identifier
 * - `area`: subsystem label (api-reads, outbound-claims, webhook-ingestion, group-sync, tenant-discovery)
 * - `tenantSize`: "large" | "small" | "global"
 * - `smallTenantCap`: optional `{ maxSharedBuffers, maxRowsExamined }` checked against the small tenant
 *   to prove small-tenant work does not scale with the large tenant's volume
 * - `noSeqScanTables`: table names that must never be sequentially scanned
 * - `maxSharedBuffers`: upper bound on shared buffers (hit + read) per execution
 * - `maxRowsExamined`: optional upper bound on leaf rows examined
 * - `mutates`: true when `invoke` mutates rows (measurement iterations run via EXPLAIN ROLLBACK)
 * - `verifyIsolation`: asserts returned rows belong exclusively to the requesting tenant
 * - `invoke(ctx, tenant)`: executes the real product function
 */
export const SCALE_CASES = [
  {
    name: "deliveries.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["delivery_outbox", "delivery_receipts", "case_correlations", "quarantine_records"],
    maxSharedBuffers: 1_500,
    maxRowsExamined: 1_500,
    smallTenantCap: { maxSharedBuffers: 1_000, maxRowsExamined: 1_000 },
    invoke: (ctx, tenant) => ctx.deliveries.list(tenantRequest(tenant), undefined, "50"),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "deliveries.list"),
  },
  {
    name: "deliveries.detail",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["delivery_outbox", "delivery_receipts", "delivery_attempts", "audit_events", "case_correlations"],
    maxSharedBuffers: 300,
    maxRowsExamined: 300,
    smallTenantCap: { maxSharedBuffers: 300, maxRowsExamined: 300 },
    invoke: (ctx, tenant) => ctx.deliveries.detail(tenantRequest(tenant), tenant.sampleDeliveryId),
    verifyIsolation: (row, tenant) => assert.equal(row.id, tenant.sampleDeliveryId),
  },
  {
    name: "audit.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["audit_events"],
    maxSharedBuffers: 1_200,
    maxRowsExamined: 1_200,
    smallTenantCap: { maxSharedBuffers: 800, maxRowsExamined: 800 },
    invoke: (ctx, tenant) => ctx.audit.list(tenantRequest(tenant)),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "audit.list"),
  },
  {
    name: "audit.list.byTargetId",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["audit_events"],
    maxSharedBuffers: 1_200,
    maxRowsExamined: 1_500,
    smallTenantCap: { maxSharedBuffers: 400, maxRowsExamined: 400 },
    invoke: (ctx, tenant) =>
      ctx.audit.list(tenantRequest(tenant), undefined, undefined, "include", tenant.sampleAuditTargetId),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "audit.list.byTargetId"),
  },
  {
    name: "audit.people",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["audit_events"],
    maxSharedBuffers: 300,
    maxRowsExamined: 300,
    smallTenantCap: { maxSharedBuffers: 200, maxRowsExamined: 200 },
    invoke: (ctx, tenant) => ctx.audit.people(tenantRequest(tenant)),
    verifyIsolation: (rows, tenant) => {
      assert.ok(rows.length >= 1, "audit.people should find at least one tenant user");
      assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "audit.people");
    },
  },
  {
    name: "cases.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["case_correlations", "whatsapp_groups", "group_bindings"],
    maxSharedBuffers: 1_500,
    maxRowsExamined: 1_500,
    smallTenantCap: { maxSharedBuffers: 500, maxRowsExamined: 500 },
    invoke: (ctx, tenant) => ctx.cases.list(tenantRequest(tenant), undefined, "50"),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "cases.list"),
  },
  {
    name: "cases.list.byTicketNumber",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["case_correlations"],
    maxSharedBuffers: 300,
    maxRowsExamined: 300,
    smallTenantCap: { maxSharedBuffers: 200, maxRowsExamined: 200 },
    invoke: (ctx, tenant) => ctx.cases.list(tenantRequest(tenant), undefined, "50", tenant.sampleTicketNumber),
    verifyIsolation: (rows, tenant) => {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].zammad_ticket_number, tenant.sampleTicketNumber);
      assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "cases.list.byTicketNumber");
    },
  },
  {
    name: "groups.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["whatsapp_groups", "group_bindings"],
    maxSharedBuffers: 1_500,
    maxRowsExamined: 2_000,
    smallTenantCap: { maxSharedBuffers: 500, maxRowsExamined: 500 },
    invoke: (ctx, tenant) => ctx.groups.list(tenantRequest(tenant), undefined, "50"),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "groups.list"),
  },
  {
    name: "reviews.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["quarantine_records", "delivery_outbox", "case_correlations"],
    maxSharedBuffers: 1_200,
    maxRowsExamined: 1_500,
    smallTenantCap: { maxSharedBuffers: 400, maxRowsExamined: 400 },
    invoke: (ctx, tenant) => ctx.quarantine.list(tenantRequest(tenant), undefined, undefined, "50"),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "reviews.list"),
  },
  {
    name: "reviews.summary",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["quarantine_records", "delivery_outbox"],
    maxSharedBuffers: 1_000,
    maxRowsExamined: 2_000,
    smallTenantCap: { maxSharedBuffers: 300, maxRowsExamined: 300 },
    invoke: (ctx, tenant) => ctx.quarantine.summary(tenantRequest(tenant)),
    verifyIsolation: (summary, tenant) => {
      assert.equal(summary.open, tenant.counts.quarantineOpen);
    },
  },
  {
    name: "notifications.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["notifications"],
    maxSharedBuffers: 1_500,
    maxRowsExamined: 3_000,
    smallTenantCap: { maxSharedBuffers: 300, maxRowsExamined: 300 },
    invoke: (ctx, tenant) => ctx.notifications.list(tenantRequest(tenant), { limit: "50" }),
    verifyIsolation: (page, tenant) => assertIdsOwnedByTenant(page.items, tenant.tenantNum, "id", "notifications.list"),
  },
  {
    name: "connections.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["connections", "event_inbox", "whatsapp_groups"],
    maxSharedBuffers: 600,
    maxRowsExamined: 1_000,
    smallTenantCap: { maxSharedBuffers: 300, maxRowsExamined: 300 },
    invoke: (ctx, tenant) => ctx.connections.list(tenantRequest(tenant), { limit: "50" }),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "connections.list"),
  },
  {
    name: "botConversations.list.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["bot_conversations", "bot_conversation_events", "bot_handoff_jobs", "bot_action_jobs"],
    maxSharedBuffers: 1_500,
    maxRowsExamined: 1_500,
    smallTenantCap: { maxSharedBuffers: 400, maxRowsExamined: 400 },
    invoke: (ctx, tenant) => ctx.botFlows.listConversations(tenantRequest(tenant).principal, { limit: "50" }),
    verifyIsolation: (page, tenant) =>
      assertIdsOwnedByTenant(page.items, tenant.tenantNum, "id", "botConversations.list"),
  },
  {
    name: "groupWorkspace.messages.firstPage",
    area: "api-reads",
    tenantSize: "large",
    noSeqScanTables: ["normalized_messages", "delivery_outbox"],
    maxSharedBuffers: 3_000,
    maxRowsExamined: 3_000,
    smallTenantCap: { maxSharedBuffers: 600, maxRowsExamined: 600 },
    invoke: (ctx, tenant) =>
      ctx.groupWorkspace.messages("Bearer scale", tenant.firstGroupId, undefined, "50", zammadRequest(tenant)),
    verifyIsolation: (rows, tenant) => assertIdsOwnedByTenant(rows, tenant.tenantNum, "id", "groupWorkspace.messages"),
  },
  {
    name: "inbound.claim.batch",
    area: "outbound-claims",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: ["event_inbox", "connections"],
    maxSharedBuffers: 600,
    maxRowsExamined: 600,
    smallTenantCap: { maxSharedBuffers: 400, maxRowsExamined: 400 },
    invoke: (ctx, tenant) =>
      ctx.inbound.claim(tenant.tenantId, scaleUuid(KIND.LEASE, tenant.tenantNum, 1), tenant.tenantNum === 2 ? 10 : 25),
    resetAfterCapture: async (ctx, tenant) => {
      await ctx.admin.query(
        `UPDATE event_inbox
            SET status = 'ACCEPTED', lease_id = NULL, lease_expires_at = NULL, attempts = 0
          WHERE tenant_id = $1 AND status = 'PROCESSING' AND lease_id = $2`,
        [tenant.tenantId, scaleUuid(KIND.LEASE, tenant.tenantNum, 1)],
      );
    },
    verifyIsolation: (rows, tenant) => assertAllTenantField(rows, tenant.tenantId, "tenantId", "inbound.claim"),
  },
  {
    name: "outbound.claimDeliveries.batch",
    area: "outbound-claims",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: ["delivery_outbox", "connections", "group_bindings", "whatsapp_groups"],
    maxSharedBuffers: 2_500,
    maxRowsExamined: 2_500,
    smallTenantCap: { maxSharedBuffers: 800, maxRowsExamined: 800 },
    invoke: (ctx, tenant) =>
      ctx.outbox.claimDeliveries(
        tenant.tenantId,
        scaleUuid(KIND.LEASE, tenant.tenantNum, 2),
        tenant.tenantNum === 2 ? 5 : 25,
      ),
    resetAfterCapture: async (ctx, tenant) => {
      const leaseId = scaleUuid(KIND.LEASE, tenant.tenantNum, 2);
      await ctx.admin.query(
        `DELETE FROM delivery_attempts
          WHERE tenant_id = $1 AND delivery_id IN (
            SELECT id FROM delivery_outbox WHERE tenant_id = $1 AND lease_id = $2
          )`,
        [tenant.tenantId, leaseId],
      );
      await ctx.admin.query(
        `UPDATE delivery_outbox
            SET state = 'QUEUED', lease_id = NULL, lease_expires_at = NULL, attempts = 0
          WHERE tenant_id = $1 AND lease_id = $2`,
        [tenant.tenantId, leaseId],
      );
    },
    verifyIsolation: (rows, tenant) => assertAllTenantField(rows, tenant.tenantId, "tenantId", "outbound.claimDeliveries"),
  },
  {
    name: "webhook.resolveWahaRoute",
    area: "webhook-ingestion",
    tenantSize: "global",
    noSeqScanTables: ["webhook_routes"],
    maxSharedBuffers: 100,
    maxRowsExamined: 100,
    invoke: (ctx, tenant) => ctx.database.resolveWahaWebhookRoute(tenant.wahaRouteTokenHash),
    verifyIsolation: (route, tenant) => {
      assert.ok(route, "WAHA webhook route should resolve");
      assert.equal(route.tenant_id, tenant.tenantId);
      assert.equal(route.connection_id, tenant.wahaConnectionId);
    },
  },
  {
    name: "webhook.resolveMetaRoute",
    area: "webhook-ingestion",
    tenantSize: "global",
    noSeqScanTables: ["webhook_routes"],
    maxSharedBuffers: 100,
    maxRowsExamined: 100,
    invoke: (ctx, tenant) => ctx.database.resolveMetaWebhookRoute(tenant.metaExternalKey),
    verifyIsolation: (route, tenant) => {
      assert.ok(route, "META webhook route should resolve");
      assert.equal(route.tenant_id, tenant.tenantId);
      assert.equal(route.connection_id, tenant.metaConnectionId);
    },
  },
  {
    name: "webhook.acceptWahaEvent",
    area: "webhook-ingestion",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: ["event_inbox", "connections", "webhook_routes", "provider_sessions"],
    maxSharedBuffers: 300,
    maxRowsExamined: 300,
    smallTenantCap: { maxSharedBuffers: 300, maxRowsExamined: 300 },
    invoke: (ctx, tenant, seq = 1) => {
      const payload = { scaleCase: true, tenant: tenant.tenantNum, seq };
      return ctx.database.acceptWebhookEvent(tenant.wahaRoute, {
        providerEventId: `scale-accept-${tenant.tenantNum}-${seq}`,
        eventType: "message",
        payload,
        payloadSha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        routeKey: tenant.wahaRouteTokenHash,
        providerSessionKey: tenant.wahaOpaqueSession,
        providerEngine: "GOWS",
      });
    },
    resetAfterCapture: async (ctx, tenant) => {
      await ctx.admin.query(
        `DELETE FROM event_inbox
          WHERE tenant_id = $1 AND connection_id = $2 AND provider_event_id LIKE 'scale-accept-%'`,
        [tenant.tenantId, tenant.wahaConnectionId],
      );
    },
    verifyIsolation: (outcome) => {
      assert.ok(outcome?.id, "acceptWebhookEvent must return event id");
    },
  },
  {
    name: "groupSync.synchronizeGroups",
    area: "group-sync",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: ["whatsapp_groups", "group_workspace_participants"],
    maxSharedBuffers: 2_000,
    maxRowsExamined: 3_000,
    smallTenantCap: { maxSharedBuffers: 500, maxRowsExamined: 500 },
    invoke: async (ctx, tenant) => {
      const job = {
        id: scaleUuid(KIND.SYNC_OP, tenant.tenantNum, 1),
        tenantId: tenant.tenantId,
        connectionId: tenant.wahaConnectionId,
        operationType: "SYNC_GROUPS",
        payload: {},
        attempts: 1,
        maxAttempts: 3,
        fencingToken: 1,
        provider: "WAHA",
        connectionState: "WORKING",
        connectionSecretReference: `secret://tenants/${tenant.tenantId}/connections/${tenant.wahaConnectionId}/waha`,
      };
      const groups = Array.from({ length: 10 }, (_, index) => {
        const groupSeq = index + 1;
        const extId = `120363${String(tenant.tenantNum).padStart(4, "0")}9${String(groupSeq).padStart(5, "0")}@g.us`;
        return {
          id: extId,
          name: `Synced Scale Group ${groupSeq}`,
          participants: groupSeq <= 2 ? 25 : 5,
          ...(groupSeq <= 2
            ? {
                participantRoster: Array.from({ length: 25 }, (_, pIdx) => {
                  const num = 200_000_000_000 + tenant.tenantNum * 1_000_000 + groupSeq * 1_000 + (pIdx + 1);
                  return {
                    id: `${num}@s.whatsapp.net`,
                    normalizedPhone: `+${num}`,
                    displayName: `WAHA Member ${pIdx + 1}`,
                  };
                }),
              }
            : {}),
        };
      });
      await ctx.database.withTenant(tenant.tenantId, (client) => synchronizeGroups(client, job, groups));
      return { synced: groups.length };
    },
    verifyIsolation: (result) => assert.equal(result.synced, 10),
  },
  {
    name: "tenantDiscovery.resolveOidcMemberships",
    area: "tenant-discovery",
    tenantSize: "global",
    noSeqScanTables: ["tenants", "users", "tenant_memberships"],
    maxSharedBuffers: 600,
    maxRowsExamined: 1_000,
    invoke: (ctx) => ctx.database.resolveOidcMemberships(ctx.dataset.multiTenantSubject, null, null, null, null),
    verifyIsolation: (rows, tenant, dataset) => {
      assert.ok(tenant.tenantId);
      assert.equal(rows.length, 101, "resolveOidcMemberships returns 101 rows for 120+ tenant member");
      assert.ok(rows.every((row) => row.user_id === dataset.multiTenantUserId));
    },
  },
  {
    name: "tenantDiscovery.durableSchedulerDueWork",
    area: "tenant-discovery",
    tenantSize: "global",
    noSeqScanTables: ["event_inbox", "delivery_outbox", "tenants"],
    maxSharedBuffers: 3_000,
    maxRowsExamined: 5_000,
    invoke: (ctx) => ctx.scheduler.dueWork(200),
    verifyIsolation: (work) => {
      assert.ok(Array.isArray(work) && work.length > 0, "durableSchedulerDueWork should find due tenant work");
    },
  },
];

async function evaluateCase(ctx, testCase, tenant, { probeOnly = false } = {}) {
  const effectiveTenantId = testCase.tenantSize === "global" ? null : tenant.tenantId;
  // Capture real SQL executed by the product function.
  const captured = await ctx.capturing.capture(() => testCase.invoke(ctx, tenant, 1));

  testCase.verifyIsolation(captured.result, tenant, ctx.dataset);
  assert.ok(captured.statements.length > 0, `${testCase.name}: expected at least one captured SQL statement`);

  if (testCase.resetAfterCapture) {
    await testCase.resetAfterCapture(ctx, tenant);
  }

  // Verify RLS fail-closed when app.tenant_id is unset for tenant-scoped queries.
  if (effectiveTenantId) {
    await assertNoTenantRejected(ctx.explainClient, captured.statements[0]);
  }

  // Run EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) on every captured statement.
  const plans = [];
  for (const statement of captured.statements) {
    const plan = await explainStatement(ctx.explainClient, effectiveTenantId, statement);
    plans.push(plan);
  }

  const totalSharedBuffers = plans.reduce((sum, plan) => sum + plan.sharedBuffers, 0);
  const totalRowsExamined = plans.reduce((sum, plan) => sum + plan.rowsExamined, 0);
  const allSeqScans = plans.flatMap((plan) => plan.seqScans);
  const planSummary = plans.map((plan) => plan.planSummary).join(" | ");

  // Measure p50 / p95 across iterations (informational only; never asserted as wall-clock pass/fail).
  const timingsMs = [];
  for (let iteration = 0; iteration < ctx.dataset.profile.measureIterations; iteration += 1) {
    if (testCase.mutates) {
      const started = performance.now();
      for (const statement of captured.statements) {
        await explainStatement(ctx.explainClient, effectiveTenantId, statement);
      }
      timingsMs.push(performance.now() - started);
    } else {
      const started = performance.now();
      await testCase.invoke(ctx, tenant, iteration + 2);
      timingsMs.push(performance.now() - started);
    }
  }

  const metrics = {
    case: testCase.name,
    area: testCase.area,
    tenantTier: tenant.tenantNum === 1 ? "large" : tenant.tenantNum === 2 ? "small" : "other",
    statements: captured.statements.length,
    sharedBuffers: totalSharedBuffers,
    rowsExamined: totalRowsExamined,
    seqScans: allSeqScans,
    planSummary,
    p50Ms: percentile(timingsMs, 0.5),
    p95Ms: percentile(timingsMs, 0.95),
  };

  if (!probeOnly) {
    const forbiddenSeqScans = allSeqScans.filter((scan) =>
      (testCase.noSeqScanTables ?? []).includes(scan.table),
    );
    assert.deepEqual(
      forbiddenSeqScans,
      [],
      `${testCase.name}: unexpected Seq Scan on guarded large table(s): ${JSON.stringify(forbiddenSeqScans)}`,
    );

    const bufferLimit =
      tenant.tenantNum === 2 && testCase.smallTenantCap
        ? testCase.smallTenantCap.maxSharedBuffers
        : testCase.maxSharedBuffers;
    if (bufferLimit !== undefined) {
      assert.ok(
        totalSharedBuffers <= bufferLimit,
        `${testCase.name} (${metrics.tenantTier}): shared buffers ${totalSharedBuffers} exceeded cap ${bufferLimit} (plan: ${planSummary})`,
      );
    }

    const rowLimit =
      tenant.tenantNum === 2 && testCase.smallTenantCap
        ? testCase.smallTenantCap.maxRowsExamined
        : testCase.maxRowsExamined;
    if (rowLimit !== undefined) {
      assert.ok(
        totalRowsExamined <= rowLimit,
        `${testCase.name} (${metrics.tenantTier}): rows examined ${totalRowsExamined} exceeded cap ${rowLimit} (plan: ${planSummary})`,
      );
    }
  }

  return metrics;
}

async function measureWebhookIngestionThroughput(ctx, dataset) {
  const count = dataset.profile.ingestionBatchSize;
  const tenant = dataset.large;
  const latencies = [];
  const startedAt = performance.now();
  const ids = [];

  for (let index = 0; index < count; index += 1) {
    const providerEventId = `scale-throughput-${dataset.profile.name}-${index + 1}`;
    const payload = { throughput: true, index: index + 1 };
    const eventStart = performance.now();
    const outcome = await ctx.database.acceptWebhookEvent(tenant.wahaRoute, {
      providerEventId,
      eventType: "message",
      payload,
      payloadSha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      routeKey: tenant.wahaRouteTokenHash,
      providerSessionKey: tenant.wahaOpaqueSession,
      providerEngine: "GOWS",
    });
    latencies.push(performance.now() - eventStart);
    assert.equal(outcome.duplicate, false, `throughput event ${index + 1} should not be duplicate`);
    ids.push(outcome.id);
  }

  const totalMs = Math.max(1, performance.now() - startedAt);
  const eventsPerSec = Number(((count / totalMs) * 1000).toFixed(1));

  // Verify isolation: all ingested events live exclusively under tenant.tenantId.
  const { rows } = await ctx.admin.query(
    `SELECT tenant_id, count(*)::int AS count FROM event_inbox WHERE id = ANY($1::uuid[]) GROUP BY tenant_id`,
    [ids],
  );
  assert.deepEqual(rows, [{ tenant_id: tenant.tenantId, count }]);

  return {
    events: count,
    durationMs: Math.round(totalMs),
    eventsPerSec,
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
  };
}

export async function verifyDatabaseScale({
  adminUrl,
  appUrl,
  profileName = process.env.WASALX_PG_SCALE_SIZE ?? "ci",
  probeOnly = process.env.WASALX_PG_SCALE_PROBE === "1",
}) {
  const scenarioStartedAt = performance.now();
  const profile = resolveScaleProfile(profileName);
  const admin = new Client({ connectionString: adminUrl, application_name: "wasalx-scale-admin" });
  const explainClient = new Client({
    connectionString: appUrl,
    options: "-c jit=off",
    application_name: "wasalx-scale-explain",
  });
  const capturing = createCapturingPool(appUrl, 8);
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousAllowlist = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  process.env.DATABASE_URL = appUrl;
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";

  await Promise.all([admin.connect(), explainClient.connect()]);

  let dataset;
  try {
    dataset = await seedScaleDataset(admin, profile);

    const database = Object.assign(Object.create(DatabaseService.prototype), {
      pool: capturing.pool,
    });
    const ctx = {
      admin,
      explainClient,
      capturing,
      dataset,
      database,
      deliveries: new DeliveriesController(database, {}, {}),
      audit: new AuditController(database),
      cases: new CasesController(database),
      groups: new GroupsController(database, {}, {}),
      quarantine: new QuarantineController(database, {}, {}),
      notifications: new NotificationsController(database),
      connections: new ConnectionsController(database, {}, {}, {}, {}, {}, {}),
      botFlows: new BotFlowsService(database, {}, {}),
      groupWorkspace: new ZammadGroupWorkspaceController(
        database,
        { verify: async (...args) => args[2].claims },
        {},
      ),
      outbox: new OutboxRepository(capturing.pool),
      inbound: new InboundRepository(capturing.pool),
      scheduler: new DurableSchedulerRepository(capturing.pool),
    };

    const results = [];
    for (const testCase of SCALE_CASES) {
      const targetTenant = testCase.tenantSize === "small" ? dataset.small : dataset.large;
      const primary = await evaluateCase(ctx, testCase, targetTenant, { probeOnly });
      results.push(primary);

      if (testCase.smallTenantCap && testCase.tenantSize === "large") {
        const small = await evaluateCase(ctx, testCase, dataset.small, { probeOnly });
        results.push(small);
        if (!probeOnly) {
          assert.ok(
            small.sharedBuffers <= Math.max(primary.sharedBuffers, testCase.smallTenantCap.maxSharedBuffers),
            `${testCase.name}: small tenant buffers (${small.sharedBuffers}) should remain bounded independent of large tenant`,
          );
        }
      }
    }

    const ingestion = await measureWebhookIngestionThroughput(ctx, dataset);
    const totalRunMs = Math.round(performance.now() - scenarioStartedAt);

    const report = {
      profile: profile.name,
      seedDurationMs: dataset.seedDurationMs,
      totalRunMs,
      databaseMb: Number((Number(dataset.rowCounts.database_bytes) / (1024 * 1024)).toFixed(1)),
      rowCounts: dataset.rowCounts,
      ingestion,
      cases: results,
    };

    console.log(JSON.stringify({ kind: "postgres-scale-report", ...report }));
    return {
      profile: profile.name,
      casesVerified: results.length,
      seedDurationMs: dataset.seedDurationMs,
      totalRunMs,
      ingestionEventsPerSec: ingestion.eventsPerSec,
    };
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousAllowlist === undefined) delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = previousAllowlist;
    if (dataset) {
      await cleanupScaleDataset(admin, dataset);
    }
    await Promise.allSettled([admin.end(), explainClient.end(), capturing.close()]);
  }
}

if (import.meta.main) {
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  const appUrl = process.env.DATABASE_APP_URL;
  if (!adminUrl || !appUrl) {
    throw new Error("DATABASE_ADMIN_URL and DATABASE_APP_URL are required");
  }
  await verifyDatabaseScale({ adminUrl, appUrl });
}
