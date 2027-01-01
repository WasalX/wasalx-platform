import assert from "node:assert/strict";
import { auditIdentity, settingsAudit } from "./support/tenant-audit.mjs";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import {
  fixtureSql,
  parseSeedArgs,
  readinessSql,
  threads,
} from "../scripts/dev-install/seed-qualification-fixtures.mjs";

const qualification = "00000000-0000-4000-8000-000000000001";
const isolation = "00000000-0000-4000-8000-000000000011";
const owner = "00000000-0000-4000-8000-000000000002";
const instance = "00000000-0000-4000-8000-000000000003";
const groupId = "23";
const receipt = {
  groupId,
  tickets: [
    {
      reference: "1317000001",
      id: "41",
      number: "1041",
      articleIds: ["101", "102"],
    },
    { reference: "1317000002", id: "42", number: "1042", articleIds: ["103"] },
  ],
};

async function scoped(client, tenantId, run) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    const result = await run();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function readAdmission(admin) {
  const results = await admin.query(readinessSql);
  return results.at(-2).rows[0]?.jsonb_build_object;
}

export async function verifyQualificationFixtures(adminUrl, appUrl) {
  assert.throws(() => parseSeedArgs(["compose", groupId]), /--synthetic-dev/u);
  assert.throws(
    () => parseSeedArgs(["--synthetic-dev", "../compose", groupId]),
    /Usage/u,
  );
  assert.throws(
    () => fixtureSql({}, groupId, { groupId, tickets: [] }),
    /receipt is invalid/u,
  );
  const source = await readFile(
    new URL(
      "../scripts/dev-install/seed-qualification-tickets.rb",
      import.meta.url,
    ),
    "utf8",
  );
  assert.deepEqual(source.match(/[a-z-]+@[a-z.]+/gu), [
    "qualification-inbox@example.test",
  ]);
  assert.doesNotMatch(source, /https?:\/\//u);
  assert(threads.some((thread) => /\p{Script=Arabic}/u.test(thread.question)));
  assert(threads.some((thread) => /^[a-z ]+[?0-9 ]+$/iu.test(thread.question)));

  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  await admin.connect();
  try {
    await app.connect();
    await admin.query(
      "INSERT INTO users (id, oidc_subject, email, display_name) VALUES ($1::uuid, $1::uuid::text, 'owner@example.test', 'Synthetic Owner')",
      [owner],
    );
    await scoped(admin, qualification, async () => {
      await admin.query(
        "INSERT INTO tenants (id, name, slug, state) VALUES ($1, 'Synthetic Qualification', 'qualification-workspace', 'ACTIVE')",
        [qualification],
      );
      await admin.query(
        "INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_owner')",
        [qualification, owner],
      );
      await admin.query(
        `INSERT INTO zammad_instances (id, tenant_id, base_url, agent_base_url, version,
           state, database_reference, search_namespace, storage_prefix, service_secret_reference, privacy_secret_reference)
         VALUES ($2::uuid, $1::uuid, 'https://zammad.example.invalid', 'https://agent.example.invalid',
           'fixture', 'PROVISIONING', 'db://fixture', 'fixture', 'fixture/',
           'secret://tenants/'||$1::uuid::text||'/zammad/service',
           'secret://tenants/'||$1::uuid::text||'/zammad/privacy')`,
        [qualification, instance],
      );
    });
    await scoped(admin, isolation, async () => {
      await admin.query(
        "INSERT INTO tenants (id, name, slug, state) VALUES ($1, 'Synthetic Isolation', 'isolation-workspace', 'ACTIVE')",
        [isolation],
      );
    });
    const held = await readAdmission(admin);
    assert.equal(held.activated, false);
    await assert.rejects(
      admin.query(fixtureSql(held, groupId, receipt)),
      /Qualification tenant or verified operator changed/u,
    );
    await admin.query("ROLLBACK");

    await scoped(admin, qualification, async () => {
      await admin.query(
        "UPDATE zammad_instances SET state = 'WORKING', last_healthy_at = '2026-01-01T00:00:00Z' WHERE tenant_id = $1",
        [qualification],
      );
      await admin.query("SELECT app.enable_native_membership_sync($1)", [
        owner,
      ]);
      await admin.query(
        `UPDATE native_membership_projections SET zammad_instance_id = $2, native_user_id = '17',
           applied_revision = revision, sync_state = 'READY' WHERE tenant_id = $1`,
        [qualification, instance],
      );
    });
    const admission = await readAdmission(admin);
    assert.deepEqual(admission, {
      instanceId: instance,
      activated: true,
      nativeOwnerId: "17",
      ownerRevision: 1,
    });

    const tables = [
      "connections",
      "provider_sessions",
      "webhook_routes",
      "whatsapp_groups",
      "group_bindings",
      "group_binding_versions",
      "rule_families",
      "rule_sets",
      "trigger_rules",
      "case_correlations",
      "delivery_outbox",
      "audit_events",
    ];
    const read = async (client) => {
      const data = {};
      for (const table of tables) {
        data[table] = (
          await client.query(
            `SELECT * FROM ${table} ORDER BY ${table === "audit_events" ? "chain_seq" : "id"}`,
          )
        ).rows;
      }
      return data;
    };
    const empty = Object.fromEntries(tables.map((table) => [table, []]));
    const visible = (tenantId) => scoped(app, tenantId, () => read(app));
    const isolated = await visible(isolation);
    assert.deepEqual(isolated.audit_events.map(auditIdentity), [
      settingsAudit(isolation),
    ]);
    assert.deepEqual(isolated, {
      ...empty,
      audit_events: isolated.audit_events,
    });
    const setup = await visible(qualification);
    // Creating tenant settings and enabling native membership sync each save a policy version.
    assert.deepEqual(setup.audit_events.map(auditIdentity), [
      settingsAudit(qualification),
      settingsAudit(qualification),
    ]);
    assert.deepEqual(setup, { ...empty, audit_events: setup.audit_events });

    const sql = fixtureSql(admission, groupId, receipt);
    await admin.query(sql);
    const first = await visible(qualification);
    assert.deepEqual(
      Object.values(first).map((rows) => rows.length),
      [1, 0, 0, 2, 2, 2, 1, 1, 1, 2, 3, 3],
    );
    assert.deepEqual(first.audit_events.map(auditIdentity), [
      ...setup.audit_events.map(auditIdentity),
      {
        tenant_id: qualification,
        actor_type: "SYSTEM",
        actor_id: "qualification-fixture",
        action: "qualification.fixtures_seeded",
        target_type: "tenant",
        target_id: qualification,
        request_id: "synthetic-dev-qualification-v1",
        outcome: "SUCCESS",
      },
    ]);
    assert.match(first.connections[0].phone_e164, /^\+120255501\d\d$/u);
    assert.equal(first.connections[0].state, "REVOKED");
    assert(
      first.whatsapp_groups.every(
        (row) => row.last_synced_at && row.sync_state === "ACTIVE",
      ),
    );
    assert(
      first.group_bindings.every(
        (row) => row.zammad_group_id === groupId && row.state === "ACTIVE",
      ),
    );
    assert.deepEqual(
      first.delivery_outbox.map((row) => [
        row.zammad_ticket_id,
        row.zammad_article_id,
        row.state,
      ]),
      [
        ["41", "101", "DELIVERED"],
        ["41", "102", "SENT"],
        ["42", "103", "FAILED_TERMINAL"],
      ],
    );
    assert(
      first.delivery_outbox.every((row) => row.manual_retry_allowed === false),
    );
    await admin.query(sql);
    assert.deepEqual(
      await visible(qualification),
      first,
      "Rerun changed fixture rows",
    );
    assert.deepEqual(
      await visible(isolation),
      isolated,
      "Fixture rows leaked through RLS",
    );
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM connections WHERE tenant_id = $1",
          [isolation],
        )
      ).rows[0].count,
      0,
      "The isolation tenant gained connection rows",
    );
    return {
      groups: 2,
      deliveries: 3,
      nativeTicketsLinked: 2,
      idempotent: true,
      isolation: true,
    };
  } finally {
    await app.end();
    await admin.end();
  }
}
