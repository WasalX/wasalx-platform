import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { CasesController } from "../services/control-api/dist/cases.controller.js";
import { ConnectionsController } from "../services/control-api/dist/connections.controller.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { DeliveriesController } from "../services/control-api/dist/deliveries.controller.js";
import { ZammadGroupWorkspaceController } from "../services/control-api/dist/group-workspace.controller.js";
import { migrate } from "../services/control-api/dist/migrate.js";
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
  return Number(
    sorted[
      Math.min(
        sorted.length - 1,
        Math.max(0, Math.ceil(sorted.length * ratio) - 1),
      )
    ].toFixed(2),
  );
}

function createCapturingPool(poolConfig, max = 8) {
  const base =
    typeof poolConfig === "string"
      ? { connectionString: poolConfig }
      : { ...poolConfig };
  const options = [base.options, "-c jit=off"].filter(Boolean).join(" ");
  const pool = new Pool({
    ...base,
    options,
    max,
    statement_timeout: 30_000,
    application_name: "wasalx-scale-probe",
  });
  let bucket = null;

  const record = (first, second) => {
    const text = typeof first === "string" ? first : first?.text;
    const values = typeof first === "string" ? second : first?.values;
    if (bucket && typeof text === "string" && !IGNORED_SQL.test(text)) {
      bucket.push({
        sql: text,
        values: Array.isArray(values) ? [...values] : [],
      });
    }
  };

  const wrapClient = (client) => {
    if (client && !client.__scaleWrapped) {
      const clientQuery = client.query.bind(client);
      client.query = (...qArgs) => {
        record(qArgs[0], qArgs[1]);
        return clientQuery(...qArgs);
      };
      client.__scaleWrapped = true;
    }
    return client;
  };

  const originalConnect = pool.connect.bind(pool);
  pool.connect = (...args) => {
    if (typeof args[0] === "function") {
      const callback = args[0];
      return originalConnect((err, client, release) =>
        callback(err, wrapClient(client), release),
      );
    }
    return originalConnect(...args).then(wrapClient);
  };

  return {
    pool,
    async capture(fn) {
      const statements = [];
      const prev = bucket;
      bucket = statements;
      try {
        return { result: await fn(), statements };
      } finally {
        bucket = prev;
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
  const removed =
    ((node["Rows Removed by Filter"] ?? 0) +
      (node["Rows Removed by Index Recheck"] ?? 0)) *
    loops;

  if (nodeType === "Seq Scan") {
    acc.seqScans.push({
      table: node["Relation Name"] ?? "unknown",
      actualRows,
      rowsRemoved: removed,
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
  if (LEAF_SCAN_TYPES.has(nodeType)) acc.rowsExamined += actualRows + removed;
  if (Array.isArray(node.Plans))
    for (const child of node.Plans) walkPlan(child, acc);
}

async function explainStatements(client, tenantId, statements) {
  await client.query("BEGIN");
  try {
    if (tenantId)
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenantId,
      ]);
    const plans = [];
    for (const statement of statements) {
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
      const summaryParts = [
        ...acc.seqScans.map((s) => `SeqScan(${s.table})`),
        ...acc.indexScans.map(
          (s) => `${s.nodeType.replaceAll(" ", "")}(${s.index ?? s.table})`,
        ),
        ...acc.functionScans.map((fn) => `FunctionScan(${fn})`),
      ];
      plans.push({
        sharedBuffers:
          (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0),
        rowsExamined: acc.rowsExamined,
        seqScans: acc.seqScans,
        planSummary:
          [...new Set(summaryParts)].slice(0, 6).join(", ") ||
          plan["Node Type"],
      });
    }
    return plans;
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

async function assertRlsActiveRole(client, label) {
  const {
    rows: [role],
  } = await client.query(
    `SELECT current_user AS role_name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
  );
  assert.equal(
    role?.rolsuper,
    false,
    `${label} (${role?.role_name}) must not be superuser`,
  );
  assert.equal(
    role?.rolbypassrls,
    false,
    `${label} (${role?.role_name}) must have NOBYPASSRLS`,
  );
}

const tenantRequest = (tenant, id = "scale-request") => ({
  id,
  principal: {
    tenantId: tenant.tenantId,
    userId: tenant.ownerUserId,
    role: "tenant_owner",
    subject: `scale-oidc-owner-${String(tenant.tenantNum).padStart(4, "0")}`,
  },
});

const zammadRequest = (tenant) => ({
  claims: {
    tenantId: tenant.tenantId,
    userId: "1",
    groupIds: ["2"],
    instanceId: tenant.zammadInstanceId,
    groupAdmin: true,
  },
});

function assertIdsOwnedByTenant(
  rows,
  tenantNum,
  idField = "id",
  label = "rows",
) {
  assert.ok(rows.length > 0, `${label}: expected non-empty result`);
  const token = `-${tenantNum.toString(16).padStart(4, "0")}-`;
  for (const row of rows) {
    assert.ok(
      String(row[idField] ?? "").includes(token),
      `${label}: row ${idField}=${row[idField]} leaked from another tenant`,
    );
  }
}

function assertAllTenantField(
  rows,
  tenantId,
  field = "tenantId",
  label = "rows",
) {
  assert.ok(rows.length > 0, `${label}: expected non-empty result`);
  for (const row of rows)
    assert.equal(
      row[field],
      tenantId,
      `${label}: leaked row from another tenant`,
    );
}

function defaultWorkerConfig(appUrl) {
  if (process.env.DATABASE_WORKER_URL) {
    return {
      connectionString: process.env.DATABASE_WORKER_URL,
      options: "-c role=wasalx_connector_worker",
    };
  }
  const url = new URL(appUrl);
  url.username = "wasalx_connector_worker_runtime";
  url.password = "wasalx-test-connector-worker";
  return {
    connectionString: url.toString(),
    options: "-c role=wasalx_connector_worker",
  };
}

/**
 * Data-driven registry of hot-path scale cases.
 * Append an entry with `name`, `area`, `role` ("app" | "worker"), `tenantSize` ("large" | "small" | "global"),
 * `noSeqScanTables`, `maxSharedBuffers`, `maxRowsExamined`, optional `smallTenantCap` / `largeProfileCap`,
 * `invoke`, and `verifyIsolation`.
 * Caps are set from the highest of three CI runs on main plus ~30% (rounded up).
 * `groups.list.firstPage` is omitted while tracked in #1790 (rule_stats materialization in ACTIVATION_READINESS_SQL).
 */
export const SCALE_CASES = [
  {
    name: "deliveries.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: [
      "delivery_outbox",
      "delivery_receipts",
      "case_correlations",
      "quarantine_records",
    ],
    maxSharedBuffers: 1_961,
    maxRowsExamined: 523,
    smallTenantCap: { maxSharedBuffers: 1_360, maxRowsExamined: 461 },
    invoke: (ctx, t) => ctx.deliveries.list(tenantRequest(t), undefined, "50"),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "deliveries.list"),
  },
  {
    name: "deliveries.detail",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: [
      "delivery_outbox",
      "delivery_receipts",
      "audit_events",
      "case_correlations",
    ],
    maxSharedBuffers: 68,
    maxRowsExamined: 19,
    smallTenantCap: { maxSharedBuffers: 68, maxRowsExamined: 23 },
    invoke: (ctx, t) =>
      ctx.deliveries.detail(tenantRequest(t), t.sampleDeliveryId),
    verifyIsolation: (row, t) => assert.equal(row.id, t.sampleDeliveryId),
  },
  {
    name: "audit.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["audit_events"],
    maxSharedBuffers: 25,
    maxRowsExamined: 133,
    smallTenantCap: { maxSharedBuffers: 26, maxRowsExamined: 133 },
    invoke: (ctx, t) => ctx.audit.list(tenantRequest(t)),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "audit.list"),
  },
  {
    name: "audit.list.byTargetId",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["audit_events", "audit_target_events"],
    maxSharedBuffers: 78,
    maxRowsExamined: 132,
    smallTenantCap: { maxSharedBuffers: 19, maxRowsExamined: 10 },
    invoke: (ctx, t) =>
      ctx.audit.list(
        tenantRequest(t),
        undefined,
        undefined,
        "include",
        t.sampleAuditTargetId,
      ),
    verifyIsolation: (rows, t) => {
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "audit.list.byTargetId");
      assert.equal(
        rows.length,
        Math.min(100, Math.ceil(t.counts.auditEvents / 20)),
      );
      assert.ok(
        rows.every((event) => event.target_id === t.sampleAuditTargetId),
      );
    },
  },
  {
    name: "audit.people",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["audit_events"],
    maxSharedBuffers: 38,
    maxRowsExamined: 10,
    smallTenantCap: { maxSharedBuffers: 38, maxRowsExamined: 10 },
    invoke: (ctx, t) => ctx.audit.people(tenantRequest(t)),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "audit.people"),
  },
  {
    name: "cases.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["case_correlations", "whatsapp_groups", "group_bindings"],
    maxSharedBuffers: 402,
    maxRowsExamined: 198,
    smallTenantCap: { maxSharedBuffers: 65, maxRowsExamined: 110 },
    invoke: (ctx, t) => ctx.cases.list(tenantRequest(t), undefined, "50"),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "cases.list"),
  },
  {
    name: "cases.list.byTicketNumber",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["case_correlations"],
    maxSharedBuffers: 17,
    maxRowsExamined: 10,
    smallTenantCap: { maxSharedBuffers: 17, maxRowsExamined: 10 },
    invoke: (ctx, t) =>
      ctx.cases.list(tenantRequest(t), undefined, "50", t.sampleTicketNumber),
    verifyIsolation: (rows, t) => {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].zammad_ticket_number, t.sampleTicketNumber);
      assertIdsOwnedByTenant(
        rows,
        t.tenantNum,
        "id",
        "cases.list.byTicketNumber",
      );
    },
  },
  {
    name: "reviews.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: [
      "quarantine_records",
      "delivery_outbox",
      "case_correlations",
    ],
    maxSharedBuffers: 536,
    maxRowsExamined: 266,
    smallTenantCap: { maxSharedBuffers: 19, maxRowsExamined: 56 },
    invoke: (ctx, t) =>
      ctx.quarantine.list(tenantRequest(t), undefined, undefined, "50"),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "reviews.list"),
  },
  {
    name: "reviews.summary",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["quarantine_records", "delivery_outbox"],
    maxSharedBuffers: 6,
    maxRowsExamined: 130,
    smallTenantCap: { maxSharedBuffers: 4, maxRowsExamined: 10 },
    invoke: (ctx, t) => ctx.quarantine.summary(tenantRequest(t)),
    verifyIsolation: (summary, t) =>
      assert.equal(summary.open, t.counts.quarantineOpen),
  },
  {
    name: "notifications.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["notifications"],
    maxSharedBuffers: 75,
    maxRowsExamined: 587,
    largeProfileCap: { maxSharedBuffers: 180, maxRowsExamined: 1_367 },
    smallTenantCap: { maxSharedBuffers: 11, maxRowsExamined: 78 },
    invoke: (ctx, t) =>
      ctx.notifications.list(tenantRequest(t), { limit: "50" }),
    verifyIsolation: (page, t) =>
      assertIdsOwnedByTenant(
        page.items,
        t.tenantNum,
        "id",
        "notifications.list",
      ),
  },
  {
    name: "connections.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["connections", "event_inbox", "whatsapp_groups"],
    maxSharedBuffers: 54,
    maxRowsExamined: 276,
    smallTenantCap: { maxSharedBuffers: 52, maxRowsExamined: 29 },
    invoke: (ctx, t) => ctx.connections.list(tenantRequest(t), { limit: "50" }),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(rows, t.tenantNum, "id", "connections.list"),
  },
  {
    name: "botConversations.list.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["bot_conversations"],
    maxSharedBuffers: 280,
    maxRowsExamined: 71,
    smallTenantCap: { maxSharedBuffers: 283, maxRowsExamined: 73 },
    invoke: (ctx, t) =>
      ctx.botFlows.listConversations(tenantRequest(t).principal, {
        limit: "50",
      }),
    verifyIsolation: (page, t) =>
      assertIdsOwnedByTenant(
        page.items,
        t.tenantNum,
        "id",
        "botConversations.list",
      ),
  },
  {
    name: "groupWorkspace.messages.firstPage",
    area: "api-reads",
    role: "app",
    tenantSize: "large",
    noSeqScanTables: ["normalized_messages", "delivery_outbox"],
    maxSharedBuffers: 1_792,
    maxRowsExamined: 695,
    smallTenantCap: { maxSharedBuffers: 420, maxRowsExamined: 353 },
    invoke: (ctx, t) =>
      ctx.groupWorkspace.messages(
        "Bearer scale",
        t.firstGroupId,
        undefined,
        "50",
        zammadRequest(t),
      ),
    verifyIsolation: (rows, t) =>
      assertIdsOwnedByTenant(
        rows,
        t.tenantNum,
        "id",
        "groupWorkspace.messages",
      ),
  },
  {
    name: "inbound.claim.batch",
    area: "outbound-claims",
    role: "worker",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: ["event_inbox", "connections"],
    maxSharedBuffers: 1_349,
    maxRowsExamined: 34,
    smallTenantCap: { maxSharedBuffers: 501, maxRowsExamined: 15 },
    invoke: (ctx, t) =>
      ctx.inbound.claim(
        t.tenantId,
        scaleUuid(KIND.LEASE, t.tenantNum, 1),
        t.tenantNum === 2 ? 10 : 25,
      ),
    resetAfterCapture: (ctx, t) =>
      ctx.admin.query(
        `UPDATE event_inbox SET status = 'ACCEPTED', lease_id = NULL, lease_expires_at = NULL, attempts = 0
        WHERE tenant_id = $1 AND status = 'PROCESSING' AND lease_id = $2`,
        [t.tenantId, scaleUuid(KIND.LEASE, t.tenantNum, 1)],
      ),
    verifyIsolation: (rows, t) =>
      assertAllTenantField(rows, t.tenantId, "tenantId", "inbound.claim"),
  },
  {
    name: "outbound.claimDeliveries.batch",
    area: "outbound-claims",
    role: "worker",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: [
      "delivery_outbox",
      "connections",
      "group_bindings",
      "whatsapp_groups",
    ],
    maxSharedBuffers: 3_370,
    maxRowsExamined: 1_134,
    smallTenantCap: { maxSharedBuffers: 727, maxRowsExamined: 244 },
    invoke: (ctx, t) =>
      ctx.outbox.claimDeliveries(
        t.tenantId,
        scaleUuid(KIND.LEASE, t.tenantNum, 2),
        t.tenantNum === 2 ? 5 : 25,
      ),
    resetAfterCapture: async (ctx, t) => {
      const leaseId = scaleUuid(KIND.LEASE, t.tenantNum, 2);
      await ctx.admin.query(
        `DELETE FROM delivery_attempts WHERE tenant_id = $1 AND delivery_id IN (
           SELECT id FROM delivery_outbox WHERE tenant_id = $1 AND lease_id = $2)`,
        [t.tenantId, leaseId],
      );
      await ctx.admin.query(
        `UPDATE delivery_outbox SET state = 'QUEUED', lease_id = NULL, lease_expires_at = NULL, attempts = 0
          WHERE tenant_id = $1 AND lease_id = $2`,
        [t.tenantId, leaseId],
      );
    },
    verifyIsolation: (rows, t) =>
      assertAllTenantField(
        rows,
        t.tenantId,
        "tenantId",
        "outbound.claimDeliveries",
      ),
  },
  {
    name: "webhook.resolveWahaRoute",
    area: "webhook-ingestion",
    role: "app",
    tenantSize: "global",
    noSeqScanTables: ["webhook_routes"],
    maxSharedBuffers: 5,
    maxRowsExamined: 5,
    invoke: (ctx, t) =>
      ctx.database.resolveWahaWebhookRoute(t.wahaRouteTokenHash),
    verifyIsolation: (route, t) => {
      assert.equal(route?.tenant_id, t.tenantId);
      assert.equal(route?.connection_id, t.wahaConnectionId);
    },
  },
  {
    name: "webhook.resolveMetaRoute",
    area: "webhook-ingestion",
    role: "app",
    tenantSize: "global",
    noSeqScanTables: ["webhook_routes"],
    maxSharedBuffers: 4,
    maxRowsExamined: 5,
    invoke: (ctx, t) => ctx.database.resolveMetaWebhookRoute(t.metaExternalKey),
    verifyIsolation: (route, t) => {
      assert.equal(route?.tenant_id, t.tenantId);
      assert.equal(route?.connection_id, t.metaConnectionId);
    },
  },
  {
    name: "webhook.acceptWahaEvent",
    area: "webhook-ingestion",
    role: "app",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: [
      "event_inbox",
      "connections",
      "webhook_routes",
      "provider_sessions",
    ],
    maxSharedBuffers: 97,
    maxRowsExamined: 5,
    smallTenantCap: { maxSharedBuffers: 86, maxRowsExamined: 5 },
    invoke: (ctx, t, seq = 1) => {
      const payload = { scaleCase: true, tenant: t.tenantNum, seq };
      return ctx.database.acceptWebhookEvent(t.wahaRoute, {
        providerEventId: `scale-accept-${t.tenantNum}-${seq}`,
        eventType: "message",
        payload,
        payloadSha256: createHash("sha256")
          .update(JSON.stringify(payload))
          .digest("hex"),
        routeKey: t.wahaRouteTokenHash,
        providerSessionKey: t.wahaOpaqueSession,
        providerEngine: "GOWS",
      });
    },
    resetAfterCapture: (ctx, t) =>
      ctx.admin.query(
        `DELETE FROM event_inbox WHERE tenant_id = $1 AND connection_id = $2 AND provider_event_id LIKE 'scale-accept-%'`,
        [t.tenantId, t.wahaConnectionId],
      ),
    verifyIsolation: (outcome) =>
      assert.ok(outcome?.id, "acceptWebhookEvent must return event id"),
  },
  {
    name: "groupSync.synchronizeGroups",
    area: "group-sync",
    role: "worker",
    tenantSize: "large",
    mutates: true,
    noSeqScanTables: ["whatsapp_groups", "group_workspace_participants"],
    maxSharedBuffers: 983,
    maxRowsExamined: 344,
    smallTenantCap: { maxSharedBuffers: 613, maxRowsExamined: 338 },
    invoke: async (ctx, t) => {
      const job = {
        id: scaleUuid(KIND.SYNC_OP, t.tenantNum, 1),
        tenantId: t.tenantId,
        connectionId: t.wahaConnectionId,
        operationType: "SYNC_GROUPS",
        payload: {},
        attempts: 1,
        maxAttempts: 3,
        fencingToken: 1,
        provider: "WAHA",
        connectionState: "WORKING",
        connectionSecretReference: `secret://${t.tenantId}/connections/${t.wahaConnectionId}/waha`,
      };
      const groups = Array.from({ length: 10 }, (_, idx) => {
        const g = idx + 1;
        return {
          id: `120363${String(t.tenantNum).padStart(4, "0")}9${String(g).padStart(5, "0")}@g.us`,
          name: `Synced Scale Group ${g}`,
          participants: g <= 2 ? 25 : 5,
          ...(g <= 2
            ? {
                participantRoster: Array.from({ length: 25 }, (_, p) => {
                  const num =
                    200_000_000_000 +
                    t.tenantNum * 1_000_000 +
                    g * 1_000 +
                    (p + 1);
                  return {
                    id: `${num}@s.whatsapp.net`,
                    normalizedPhone: `+${num}`,
                    displayName: `WAHA Member ${p + 1}`,
                  };
                }),
              }
            : {}),
        };
      });
      await ctx.workerDatabase.withTenant(t.tenantId, (client) =>
        synchronizeGroups(client, job, groups),
      );
      return { synced: groups.length };
    },
    resetAfterCapture: (ctx, t) =>
      ctx.admin.query(
        `DELETE FROM whatsapp_groups WHERE tenant_id = $1 AND connection_id = $2
         AND id NOT IN ($3::uuid, $4::uuid)`,
        [
          t.tenantId,
          t.wahaConnectionId,
          scaleUuid(KIND.GROUP, t.tenantNum, 10001),
          scaleUuid(KIND.GROUP, t.tenantNum, 10002),
        ],
      ),
    verifyIsolation: (result) => assert.equal(result.synced, 10),
  },
  {
    name: "tenantDiscovery.resolveOidcMemberships",
    area: "tenant-discovery",
    role: "app",
    tenantSize: "global",
    noSeqScanTables: ["tenants", "users", "tenant_memberships"],
    maxSharedBuffers: 385,
    maxRowsExamined: 132,
    invoke: (ctx) =>
      ctx.database.resolveOidcMemberships(
        ctx.dataset.multiTenantSubject,
        null,
        null,
        null,
        null,
      ),
    verifyIsolation: (rows, _t, dataset) => {
      assert.equal(
        rows.length,
        101,
        "resolveOidcMemberships returns 101 rows for 120+ tenant member",
      );
      assert.ok(rows.every((row) => row.user_id === dataset.multiTenantUserId));
    },
  },
  {
    name: "tenantDiscovery.durableSchedulerDueWork",
    area: "tenant-discovery",
    role: "worker",
    tenantSize: "global",
    mutates: true,
    noSeqScanTables: ["event_inbox", "delivery_outbox", "tenants"],
    maxSharedBuffers: 4_704,
    maxRowsExamined: 175,
    largeProfileCap: { maxSharedBuffers: 7_993, maxRowsExamined: 260 },
    invoke: (ctx) => ctx.scheduler.dueWork(200),
    resetAfterCapture: (ctx) =>
      ctx.admin.query(
        "DELETE FROM connection_operations WHERE tenant_id = ANY($1::uuid[])",
        [ctx.dataset.tenantIds],
      ),
    verifyIsolation: (work) =>
      assert.ok(
        Array.isArray(work) && work.length > 0,
        "dueWork should find due tenant work",
      ),
  },
];

async function evaluateCase(ctx, testCase, tenant, { probeOnly = false } = {}) {
  const effectiveTenantId =
    testCase.tenantSize === "global" ? null : tenant.tenantId;
  const capturing =
    testCase.role === "worker" ? ctx.workerCapturing : ctx.appCapturing;
  const explainClient =
    testCase.role === "worker" ? ctx.workerExplain : ctx.appExplain;

  const captured = await capturing.capture(() =>
    testCase.invoke(ctx, tenant, 1),
  );
  testCase.verifyIsolation(captured.result, tenant, ctx.dataset);
  assert.ok(
    captured.statements.length > 0,
    `${testCase.name}: expected at least one captured SQL statement`,
  );
  if (testCase.resetAfterCapture) await testCase.resetAfterCapture(ctx, tenant);

  if (effectiveTenantId)
    await assertNoTenantRejected(explainClient, captured.statements[0]);

  // Warm up session relcache/PLpgSQL plans in a rolled-back transaction before measuring buffers.
  await explainStatements(
    explainClient,
    effectiveTenantId,
    captured.statements,
  );

  const plans = await explainStatements(
    explainClient,
    effectiveTenantId,
    captured.statements,
  );
  const totalSharedBuffers = plans.reduce((sum, p) => sum + p.sharedBuffers, 0);
  const totalRowsExamined = plans.reduce((sum, p) => sum + p.rowsExamined, 0);
  const allSeqScans = plans.flatMap((p) => p.seqScans);
  const planSummary = plans.map((p) => p.planSummary).join(" | ");

  const timingsMs = [];
  for (let i = 0; i < ctx.dataset.profile.measureIterations; i += 1) {
    const started = performance.now();
    if (testCase.mutates)
      await explainStatements(
        explainClient,
        effectiveTenantId,
        captured.statements,
      );
    else await testCase.invoke(ctx, tenant, i + 2);
    timingsMs.push(performance.now() - started);
  }

  const tenantTier =
    tenant.tenantNum === 1
      ? "large"
      : tenant.tenantNum === 2
        ? "small"
        : "other";
  const metrics = {
    case: testCase.name,
    area: testCase.area,
    role: testCase.role,
    tenantTier,
    statements: captured.statements.length,
    sharedBuffers: totalSharedBuffers,
    rowsExamined: totalRowsExamined,
    seqScans: allSeqScans,
    planSummary,
    p50Ms: percentile(timingsMs, 0.5),
    p95Ms: percentile(timingsMs, 0.95),
  };

  const caseFailures = [];
  if (!probeOnly) {
    const forbidden = allSeqScans.filter((s) =>
      (testCase.noSeqScanTables ?? []).includes(s.table),
    );
    if (forbidden.length > 0) {
      caseFailures.push(
        new assert.AssertionError({
          message: `${testCase.name} (${tenantTier}): unexpected Seq Scan on guarded table(s): ${JSON.stringify(forbidden)}`,
        }),
      );
    }

    const activeCap =
      tenant.tenantNum === 2 && testCase.smallTenantCap
        ? testCase.smallTenantCap
        : ctx.dataset.profile.name === "large" && testCase.largeProfileCap
          ? testCase.largeProfileCap
          : testCase;
    const bufferLimit = activeCap.maxSharedBuffers;
    if (bufferLimit !== undefined && totalSharedBuffers > bufferLimit) {
      caseFailures.push(
        new assert.AssertionError({
          message: `${testCase.name} (${tenantTier}): shared buffers ${totalSharedBuffers} > cap ${bufferLimit} (${planSummary})`,
        }),
      );
    }
    const rowLimit = activeCap.maxRowsExamined;
    if (rowLimit !== undefined && totalRowsExamined > rowLimit) {
      caseFailures.push(
        new assert.AssertionError({
          message: `${testCase.name} (${tenantTier}): rows examined ${totalRowsExamined} > cap ${rowLimit} (${planSummary})`,
        }),
      );
    }
  }
  if (caseFailures.length > 0) {
    metrics.failures = caseFailures.map((error) => error.message);
  }
  return { metrics, failures: caseFailures };
}

async function measureWebhookIngestionThroughput(ctx, dataset) {
  const count = dataset.profile.ingestionBatchSize;
  const tenant = dataset.large;
  const latencies = [];
  const ids = [];
  const startedAt = performance.now();

  for (let i = 0; i < count; i += 1) {
    const payload = { throughput: true, index: i + 1 };
    const t0 = performance.now();
    const outcome = await ctx.database.acceptWebhookEvent(tenant.wahaRoute, {
      providerEventId: `scale-throughput-${dataset.profile.name}-${i + 1}`,
      eventType: "message",
      payload,
      payloadSha256: createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex"),
      routeKey: tenant.wahaRouteTokenHash,
      providerSessionKey: tenant.wahaOpaqueSession,
      providerEngine: "GOWS",
    });
    latencies.push(performance.now() - t0);
    assert.equal(
      outcome.duplicate,
      false,
      `throughput event ${i + 1} should not be duplicate`,
    );
    ids.push(outcome.id);
  }

  const totalMs = Math.max(1, performance.now() - startedAt);
  const { rows } = await ctx.admin.query(
    `SELECT tenant_id, count(*)::int AS count FROM event_inbox WHERE id = ANY($1::uuid[]) GROUP BY tenant_id`,
    [ids],
  );
  assert.deepEqual(rows, [{ tenant_id: tenant.tenantId, count }]);
  return {
    events: count,
    durationMs: Math.round(totalMs),
    eventsPerSec: Number(((count / totalMs) * 1000).toFixed(1)),
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
  };
}

const CONTROL_MIGRATIONS_DIR = fileURLToPath(
  new URL("../services/control-api/migrations", import.meta.url),
);

function withDatabaseName(connectionString, databaseName) {
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function withIsolatedScaleDatabase(
  { adminUrl, appUrl, workerConfig },
  fn,
) {
  const databaseName = `wasalx_scale_${process.pid}_${Date.now()}`;
  const maintenance = new Client({
    connectionString: withDatabaseName(adminUrl, "postgres"),
    application_name: "wasalx-scale-maintenance",
  });
  const scaleAdminUrl = withDatabaseName(adminUrl, databaseName);
  const scaleAppUrl = withDatabaseName(appUrl, databaseName);
  const scaleWorkerConfig = workerConfig.connectionString
    ? {
        ...workerConfig,
        connectionString: withDatabaseName(
          workerConfig.connectionString,
          databaseName,
        ),
      }
    : { ...workerConfig, database: databaseName };
  let created = false;
  await maintenance.connect();
  try {
    await maintenance.query("CHECKPOINT").catch(() => undefined);
    await maintenance.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const prevAdminUrl = process.env.DATABASE_ADMIN_URL;
    process.env.DATABASE_ADMIN_URL = scaleAdminUrl;
    try {
      await migrate(CONTROL_MIGRATIONS_DIR);
    } finally {
      if (prevAdminUrl === undefined) delete process.env.DATABASE_ADMIN_URL;
      else process.env.DATABASE_ADMIN_URL = prevAdminUrl;
    }
    return await fn({
      adminUrl: scaleAdminUrl,
      appUrl: scaleAppUrl,
      workerConfig: scaleWorkerConfig,
    });
  } finally {
    if (created) {
      await maintenance
        .query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
          [databaseName],
        )
        .catch(() => undefined);
      await maintenance
        .query(`DROP DATABASE IF EXISTS "${databaseName}"`)
        .catch(() => undefined);
      await maintenance.query("CHECKPOINT").catch(() => undefined);
    }
    await maintenance.end().catch(() => undefined);
  }
}

export async function verifyDatabaseScale({
  adminUrl,
  appUrl,
  workerConfig = defaultWorkerConfig(appUrl),
  profileName = process.env.WASALX_PG_SCALE_SIZE ?? "ci",
  probeOnly = process.env.WASALX_PG_SCALE_PROBE === "1",
  isolatedDatabase = process.env.WASALX_PG_SCALE_ISOLATE_DB !== "0",
}) {
  if (isolatedDatabase) {
    return withIsolatedScaleDatabase(
      { adminUrl, appUrl, workerConfig },
      (isolated) =>
        runDatabaseScale({
          ...isolated,
          profileName,
          probeOnly,
          cleanupOnExit: false,
        }),
    );
  }
  return runDatabaseScale({
    adminUrl,
    appUrl,
    workerConfig,
    profileName,
    probeOnly,
    cleanupOnExit: true,
  });
}

async function runDatabaseScale({
  adminUrl,
  appUrl,
  workerConfig,
  profileName,
  probeOnly,
  cleanupOnExit,
}) {
  const scenarioStartedAt = performance.now();
  const profile = resolveScaleProfile(profileName);
  const admin = new Client({
    connectionString: adminUrl,
    application_name: "wasalx-scale-admin",
  });
  const appExplain = new Client({
    connectionString: appUrl,
    options: "-c jit=off",
    application_name: "wasalx-scale-app-explain",
  });
  const workerExplainOpts = [workerConfig.options, "-c jit=off"]
    .filter(Boolean)
    .join(" ");
  const workerExplain = new Client({
    ...workerConfig,
    options: workerExplainOpts,
    application_name: "wasalx-scale-worker-explain",
  });
  const appCapturing = createCapturingPool(appUrl, 8);
  const workerCapturing = createCapturingPool(workerConfig, 8);
  const prevDbUrl = process.env.DATABASE_URL;
  const prevAllowlist = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  process.env.DATABASE_URL = appUrl;
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";

  await Promise.all([
    admin.connect(),
    appExplain.connect(),
    workerExplain.connect(),
  ]);
  await Promise.all([
    assertRlsActiveRole(appExplain, "app role"),
    assertRlsActiveRole(workerExplain, "worker role"),
  ]);

  let dataset;
  try {
    dataset = await seedScaleDataset(admin, profile);
    const database = Object.assign(Object.create(DatabaseService.prototype), {
      pool: appCapturing.pool,
    });
    const workerDatabase = Object.assign(
      Object.create(DatabaseService.prototype),
      { pool: workerCapturing.pool },
    );
    const ctx = {
      admin,
      appExplain,
      workerExplain,
      appCapturing,
      workerCapturing,
      dataset,
      database,
      workerDatabase,
      deliveries: new DeliveriesController(database, {}, {}),
      audit: new AuditController(database),
      cases: new CasesController(database),
      quarantine: new QuarantineController(database, {}, {}),
      notifications: new NotificationsController(database),
      connections: new ConnectionsController(database, {}, {}, {}, {}, {}, {}),
      botFlows: new BotFlowsService(database, {}, {}),
      groupWorkspace: new ZammadGroupWorkspaceController(
        database,
        { verify: async (...args) => args[2].claims },
        {},
      ),
      outbox: new OutboxRepository(workerCapturing.pool),
      inbound: new InboundRepository(workerCapturing.pool),
      scheduler: new DurableSchedulerRepository(workerCapturing.pool),
    };

    const results = [];
    const failures = [];
    const runOne = async (testCase, targetTenant) => {
      try {
        const outcome = await evaluateCase(ctx, testCase, targetTenant, {
          probeOnly,
        });
        results.push(outcome.metrics);
        failures.push(...outcome.failures);
      } catch (error) {
        const message = error?.message ?? String(error);
        results.push({
          case: testCase.name,
          area: testCase.area,
          role: testCase.role,
          tenantTier: targetTenant.tenantNum === 1 ? "large" : "small",
          error: message,
        });
        if (!probeOnly) {
          failures.push(
            new Error(`${testCase.name}: ${message}`, { cause: error }),
          );
        }
      }
    };
    for (const testCase of SCALE_CASES) {
      const targetTenant =
        testCase.tenantSize === "small" ? dataset.small : dataset.large;
      await runOne(testCase, targetTenant);
      if (testCase.smallTenantCap && testCase.tenantSize === "large") {
        await runOne(testCase, dataset.small);
      }
    }

    const ingestion = await measureWebhookIngestionThroughput(ctx, dataset);
    const totalRunMs = Math.round(performance.now() - scenarioStartedAt);
    console.log(
      JSON.stringify({
        kind: "postgres-scale-report",
        profile: profile.name,
        seedDurationMs: dataset.seedDurationMs,
        totalRunMs,
        databaseMb: Number(
          (Number(dataset.rowCounts.database_bytes) / (1024 * 1024)).toFixed(1),
        ),
        rowCounts: dataset.rowCounts,
        ingestion,
        failureCount: failures.length,
        cases: results,
      }),
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `PostgreSQL scale scenario failed (${failures.length} failure(s)):\n${failures.map((error) => `  - ${error.message}`).join("\n")}`,
      );
    }
    return {
      profile: profile.name,
      casesVerified: results.length,
      seedDurationMs: dataset.seedDurationMs,
      totalRunMs,
      ingestionEventsPerSec: ingestion.eventsPerSec,
    };
  } finally {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevAllowlist === undefined)
      delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = prevAllowlist;
    if (cleanupOnExit && dataset) await cleanupScaleDataset(admin, dataset);
    await Promise.allSettled([
      admin.end(),
      appExplain.end(),
      workerExplain.end(),
      appCapturing.close(),
      workerCapturing.close(),
    ]);
  }
}

if (import.meta.main) {
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  const appUrl = process.env.DATABASE_APP_URL;
  if (!adminUrl || !appUrl)
    throw new Error("DATABASE_ADMIN_URL and DATABASE_APP_URL are required");
  await verifyDatabaseScale({ adminUrl, appUrl });
}
