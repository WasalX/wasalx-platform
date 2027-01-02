import { verifyMessagingProviderIdentity } from "./messaging-provider-identity-postgres.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { verifyCanonicalAutomation } from "./canonical-automation-postgres.mjs";
import { verifySmsDelivery } from "./sms-delivery-postgres.mjs";
import { verifySmsSuppression } from "./sms-suppression-postgres.mjs";
import { verifyCanonicalHandoff } from "./canonical-zammad-handoff-postgres.mjs";
import { verifyTikTokReply } from "./tiktok-reply-postgres.mjs";
import {
  seedIsolationMessages,
  verifyMetaSocialReceipts,
} from "./meta-social-receipts-postgres.mjs";
import { verifyMetaRuntime } from "./meta-social-runtime-postgres.mjs";
import { verifyMetaSocialPolicy } from "./meta-social-policy-postgres.mjs";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { verifyCanonicalDiscovery } from "./canonical-delivery-discovery-postgres.mjs";

// Operator replay ledgers: tenant_id is a target there, and only platform roles may read them.
const operatorLedgers = [
  "billing_operator_requests",
  "platform_metering_operator_requests",
  "platform_support_operator_requests",
  "provisioning_operator_requests",
];

/** Seed foreign messages explicitly, including when this scenario runs alone. */
export async function verifyTenantIsolation({
  adminUrl,
  appUrl,
  workerConfig,
}) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const worker = new Client(workerConfig);
  await Promise.all([admin.connect(), app.connect(), worker.connect()]);
  const asTenant = async (client, tenantId, run) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenantId,
      ]);
      return await run();
    } finally {
      await client.query("ROLLBACK");
    }
  };
  try {
    const tables = (
      await admin.query(`SELECT c.relname AS name,
        (c.relrowsecurity AND c.relforcerowsecurity) AS forced,
        ARRAY(SELECT pg_get_expr(p.polqual,p.polrelid) FROM pg_policy p WHERE p.polrelid=c.oid) AS using_rules,
        ARRAY(SELECT pg_get_expr(p.polwithcheck,p.polrelid) FROM pg_policy p
          WHERE p.polrelid=c.oid AND p.polwithcheck IS NOT NULL) AS check_rules,
        has_table_privilege('wasalx_app',c.oid,'SELECT') AS app_reads,
        has_table_privilege('wasalx_connector_worker',c.oid,'SELECT') AS worker_reads
      FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped
      WHERE c.relkind IN ('r','p') AND c.relnamespace='public'::regnamespace ORDER BY c.relname`)
    ).rows;
    const rule = "(tenant_id = app.current_tenant_id())";
    const policyWriterRule =
      "(((tenant_id IS NULL) AND (CURRENT_USER = 'wasalx_policy_writer'::name)) OR (tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid))";
    const policyTables = new Set([
      "policy_configuration_heads",
      "policy_configuration_versions",
    ]);
    for (const table of tables) {
      if (operatorLedgers.includes(table.name)) {
        assert.equal(
          table.app_reads || table.worker_reads,
          false,
          `${table.name} must stay closed to tenant services`,
        );
        continue;
      }
      assert.equal(
        table.forced,
        true,
        `${table.name} must force row-level security`,
      );
      const expectedRule = policyTables.has(table.name)
        ? policyWriterRule
        : rule;
      assert.deepEqual(
        table.using_rules,
        [expectedRule],
        `${table.name} must be limited to the current workspace`,
      );
      assert.ok(
        table.check_rules.every((check) => check === expectedRule),
        `${table.name} must limit writes to the current workspace`,
      );
    }

    const sharedId = randomUUID();
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Shared person')",
      [sharedId, `shared-${sharedId}`, `shared-${sharedId}@example.test`],
    );
    const first = await seedWorkspace(admin, "first", sharedId);
    await seedIsolationMessages(admin, first.tenantId);
    const second = await seedWorkspace(admin, "second", sharedId);
    let populated = 0;
    for (const [client, readable] of [
      [app, "app_reads"],
      [worker, "worker_reads"],
    ]) {
      await asTenant(client, second.tenantId, async () => {
        for (const table of tables.filter((candidate) => candidate[readable])) {
          const seen = await client.query(
            `SELECT 1 FROM public.${table.name} WHERE tenant_id IS DISTINCT FROM $1 LIMIT 1`,
            [second.tenantId],
          );
          assert.equal(
            seen.rowCount,
            0,
            `${table.name} exposed another workspace's rows`,
          );
        }
      });
    }
    for (const table of tables) {
      const foreign = await admin.query(
        `SELECT 1 FROM public.${table.name} WHERE tenant_id=$1 LIMIT 1`,
        [first.tenantId],
      );
      populated += foreign.rowCount;
    }
    assert.ok(
      populated > 10,
      "The sweep needs other workspaces' rows to be meaningful",
    );

    await asTenant(app, second.tenantId, async () => {
      assert.deepEqual((await app.query("SELECT id FROM tenants")).rows, [
        { id: second.tenantId },
      ]);
      const people = (await app.query("SELECT id FROM users")).rows
        .map(({ id }) => id)
        .sort();
      assert.deepEqual(people, [second.memberId, sharedId].sort());
    });
    await asTenant(app, first.tenantId, async () => {
      const lookup = await app.query(
        "SELECT id FROM users WHERE id=$1 OR lower(email)=$2",
        [second.memberId, second.memberEmail],
      );
      assert.equal(
        lookup.rowCount,
        0,
        "Another workspace's person must not be found by ID or email",
      );
      const name = await app.query(
        "SELECT app.audit_actor_display_name($1) AS name",
        [second.removedId],
      );
      assert.equal(
        name.rows[0].name,
        null,
        "Audit names resolve only from this workspace's history",
      );
    });
    for (const table of ["users", "tenants"]) {
      await assert.rejects(
        () => app.query(`SELECT id FROM ${table}`),
        (error) => error.code === "42501",
      );
    }

    await verifyCanonicalDiscovery(admin, first.tenantId, second.tenantId);

    const audit = new AuditController({
      rows: (tenantId, sql, values) =>
        asTenant(
          app,
          tenantId,
          async () => (await app.query(sql, values)).rows,
        ),
    });
    const rows = await audit.list({ principal: { tenantId: second.tenantId } });
    assert.deepEqual(
      rows.map((row) => [row.actor_id, row.actor_display_name]).sort(),
      [
        [second.removedId, "Removed second"],
        ["connector-worker", null],
        ["SYSTEM", null],
      ].sort(),
      "Audit history keeps the name of a removed person and tolerates service actors",
    );

    // Someone in two workspaces still finds both when signing in, before a workspace is chosen.
    const memberships = await app.query(
      "SELECT tenant_id FROM app.resolve_oidc_memberships($1,NULL,NULL,NULL,NULL)",
      [`shared-${sharedId}`],
    );
    assert.deepEqual(
      memberships.rows.map((row) => row.tenant_id).sort(),
      [first.tenantId, second.tenantId].sort(),
    );
    await verifyCanonicalHandoff(admin, worker, workerConfig, second.tenantId);
    await verifyMessagingProviderIdentity(admin, app, appUrl, first, second);
    await verifyMetaSocialReceipts(admin, first.tenantId, second.tenantId);
    // The first workspace exercises tenant-wide deletion. Keep in-flight sends separate.
    await verifyMetaRuntime(admin, worker, workerConfig, second, first);
    await verifySmsDelivery(admin, workerConfig, second.tenantId);
    await verifySmsSuppression({
      admin,
      app,
      worker,
      workerConfig,
      tenantId: first.tenantId,
      otherTenantId: second.tenantId,
    });
    await verifyCanonicalAutomation({
      admin,
      worker,
      workerConfig,
      otherTenantId: second.tenantId,
    });
    await verifyTikTokReply(admin, workerConfig, second.tenantId);
    await verifyMetaSocialPolicy(admin, workerConfig, second.tenantId);
    return { tables: tables.length, populated };
  } finally {
    await Promise.all([admin.end(), app.end(), worker.end()]);
  }
}

async function seedWorkspace(admin, label, sharedId) {
  const [tenantId, memberId, removedId] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const memberEmail = `member-${memberId}@example.test`;
  await admin.query("BEGIN");
  await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1,$2,$3,'ACTIVE')",
    [tenantId, `Isolation ${label}`, `isolation-${tenantId}`],
  );
  await admin.query(
    `INSERT INTO users(id,oidc_subject,email,display_name)
     VALUES($1::uuid,$1::text,$2,$3),($4::uuid,$4::text,$5,$6)`,
    [
      memberId,
      memberEmail,
      `Member ${label}`,
      removedId,
      `removed-${removedId}@example.test`,
      `Removed ${label}`,
    ],
  );
  await admin.query(
    `INSERT INTO tenant_memberships(tenant_id,user_id,role)
     VALUES($1,$2,'tenant_owner'),($1,$3,'agent'),($1,$4,'agent')`,
    [tenantId, memberId, removedId, sharedId],
  );
  await admin.query(
    `INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
     VALUES($1::uuid,'USER',$2,'isolation.checked','tenant',$1::text,'isolation-user'),
       ($1::uuid,'SYSTEM','connector-worker','isolation.checked','tenant',$1::text,'isolation-system')`,
    [tenantId, removedId],
  );
  await admin.query(
    "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
    [tenantId, removedId],
  );
  await admin.query("COMMIT");
  return { tenantId, memberId, removedId, memberEmail };
}
