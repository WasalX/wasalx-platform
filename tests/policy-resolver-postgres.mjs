import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

async function expectFailure(client, operation, code) {
  await client.query("SAVEPOINT policy_expected_failure");
  try {
    await assert.rejects(operation(), (error) => error.code === code);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT policy_expected_failure");
    await client.query("RELEASE SAVEPOINT policy_expected_failure");
  }
}

async function withTenant(client, tenantId, work) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function verifyPolicyResolver(adminUrl, appUrl, platformUrl) {
  const admin = new Client({
    connectionString: adminUrl,
    statement_timeout: 15000,
  });
  const app = new Client({
    connectionString: appUrl,
    statement_timeout: 15000,
  });
  const platform = new Client({
    connectionString: platformUrl,
    statement_timeout: 15000,
  });
  await admin.connect();
  await app.connect();
  await platform.connect();
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const planId = randomUUID();
  const teamId = randomUUID();
  const mailboxId = randomUUID();
  const userId = randomUUID();
  const policyKey = `fixture.policy.${tenantId.replaceAll("-", "")}`;
  try {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Policy resolver fixture',$2,'ACTIVE')",
      [tenantId, `policy-${tenantId}`],
    );
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Other policy fixture',$2,'ACTIVE')",
      [otherTenantId, `policy-other-${otherTenantId}`],
    );
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Policy fixture user')",
      [userId, `policy-${userId}`, `${userId}@example.invalid`],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner')",
      [tenantId, userId],
    );
    const write = (scope, id, owner, value, expected = 0) =>
      app.query(
        "SELECT * FROM app.save_policy_configuration($1,$2,$3,$4,$5::jsonb,$6,$7,$8)",
        [
          policyKey,
          scope,
          id,
          owner,
          JSON.stringify(value),
          expected,
          "fixture-user",
          randomUUID(),
        ],
      );
    await admin.query(
      "INSERT INTO policy_definitions(policy_key,value_schema,default_value) VALUES($1,$2::jsonb,$3::jsonb)",
      [
        policyKey,
        JSON.stringify({
          type: "object",
          additionalProperties: false,
          properties: {
            nested: { type: "object" },
            enabled: { type: "boolean" },
            source: { type: "string" },
          },
        }),
        JSON.stringify({
          nested: { from: "default", shared: "default" },
          enabled: false,
        }),
      ],
    );
    const platformWrite = (scope, id, value, expected = 0) =>
      platform.query(
        "SELECT * FROM app.save_policy_configuration($1,$2,$3,NULL,$4::jsonb,$5,$6,$7)",
        [
          policyKey,
          scope,
          id,
          JSON.stringify(value),
          expected,
          "platform-fixture",
          randomUUID(),
        ],
      );
    assert.equal(
      (
        await platformWrite("SYSTEM", null, {
          nested: { shared: "system", system: true },
        })
      ).rows[0].version,
      "1",
      "platform scope may write SYSTEM policy",
    );
    assert.equal(
      (await platformWrite("PLAN", planId, { nested: { plan: true } })).rows[0]
        .version,
      "1",
      "platform scope may write PLAN policy",
    );
    assert.equal(
      (
        await platformWrite(
          "SYSTEM",
          null,
          {
            nested: { shared: "system-v2", system: true },
          },
          1,
        )
      ).rows[0].version,
      "2",
      "platform scope may append a SYSTEM policy version",
    );
    assert.equal(
      (await platformWrite("PLAN", planId, { nested: { plan: "v2" } }, 1))
        .rows[0].version,
      "2",
      "platform scope may append a PLAN policy version",
    );
    const writer = await app.query(
      `SELECT rolcanlogin,rolbypassrls,pg_has_role(current_user,oid,'MEMBER') AS member
         FROM pg_roles WHERE rolname='wasalx_policy_writer'`,
    );
    assert.deepEqual(writer.rows, [
      { rolcanlogin: false, rolbypassrls: false, member: false },
    ]);
    const assertDirectAccess = async (expected) => {
      for (const table of [
        "policy_configuration_heads",
        "policy_configuration_versions",
      ]) {
        const { rows } = await app.query(
          `SELECT tenant_id,scope_type,scope_id,version FROM ${table}
             WHERE policy_key=$1 ORDER BY scope_type,version`,
          [policyKey],
        );
        assert.deepEqual(
          rows,
          expected,
          `${table} exposes only the current tenant's policy rows`,
        );
      }
    };
    await assertDirectAccess([]);
    await withTenant(app, tenantId, async () => {
      await expectFailure(
        app,
        () => write("SYSTEM", null, null, { nested: { blocked: true } }),
        "42501",
      );
      await expectFailure(
        app,
        () => write("PLAN", planId, null, { nested: { blocked: true } }),
        "42501",
      );
      assert.equal(
        (
          await write("TENANT", tenantId, tenantId, {
            nested: { tenant: true },
            enabled: true,
          })
        ).rows[0].version,
        "1",
      );
      assert.equal(
        (await write("TEAM", teamId, tenantId, { nested: { team: true } }))
          .rows[0].version,
        "1",
      );
      assert.equal(
        (
          await write("MAILBOX", mailboxId, tenantId, {
            nested: { mailbox: true },
          })
        ).rows[0].version,
        "1",
      );
      assert.equal(
        (
          await write("USER", userId, tenantId, {
            nested: { user: true },
            source: "user",
          })
        ).rows[0].version,
        "1",
      );
      const resolved = (
        await app.query(
          "SELECT * FROM app.resolve_policy_configuration($1,$2,$3,$4,$5,$6)",
          [policyKey, planId, tenantId, teamId, mailboxId, userId],
        )
      ).rows[0];
      assert.deepEqual(resolved.value, {
        nested: {
          from: "default",
          shared: "system-v2",
          system: true,
          plan: "v2",
          tenant: true,
          team: true,
          mailbox: true,
          user: true,
        },
        enabled: true,
        source: "user",
      });
      assert.equal(resolved.source_scope_type, "USER");
      assert.equal(Number(resolved.version), 1);
      await expectFailure(
        app,
        () => write("USER", userId, tenantId, { source: "stale" }, 0),
        "40001",
      );
      await expectFailure(
        app,
        () => write("USER", userId, tenantId, { enabled: "yes" }, 1),
        "22023",
      );
      await expectFailure(
        app,
        () =>
          app.query(
            "UPDATE policy_configuration_versions SET value='{}'::jsonb WHERE policy_key=$1",
            [policyKey],
          ),
        "42501",
      );
      await assertDirectAccess([
        {
          tenant_id: tenantId,
          scope_type: "MAILBOX",
          scope_id: mailboxId,
          version: "1",
        },
        {
          tenant_id: tenantId,
          scope_type: "TEAM",
          scope_id: teamId,
          version: "1",
        },
        {
          tenant_id: tenantId,
          scope_type: "TENANT",
          scope_id: tenantId,
          version: "1",
        },
        {
          tenant_id: tenantId,
          scope_type: "USER",
          scope_id: userId,
          version: "1",
        },
      ]);
    });
    const tenantVersion = (
      await admin.query(
        "SELECT id FROM policy_configuration_versions WHERE policy_key=$1 AND tenant_id=$2 AND scope_type='TENANT'",
        [policyKey, tenantId],
      )
    ).rows[0];
    const globalVersions = (
      await admin.query(
        `SELECT scope_type,id FROM policy_configuration_versions
          WHERE policy_key=$1 AND scope_type IN ('SYSTEM','PLAN') AND version=2
          ORDER BY scope_type`,
        [policyKey],
      )
    ).rows;
    assert.deepEqual(
      globalVersions.map((row) => row.scope_type),
      ["PLAN", "SYSTEM"],
    );
    const systemVersion = globalVersions.find(
      (row) => row.scope_type === "SYSTEM",
    ).id;
    const planVersion = globalVersions.find(
      (row) => row.scope_type === "PLAN",
    ).id;
    await assert.rejects(
      () =>
        admin.query(
          `INSERT INTO policy_configuration_heads
             (policy_key,scope_type,scope_id,tenant_id,version,version_id)
           VALUES ($1,'TENANT',$2,$2,1,$3)`,
          [policyKey, otherTenantId, tenantVersion.id],
        ),
      (error) => error.code === "23514",
      "policy heads cannot point at another tenant's version",
    );
    await assert.rejects(
      () =>
        admin.query(
          `UPDATE policy_configuration_heads SET version_id=$1
             WHERE policy_key=$2 AND scope_type='TENANT' AND scope_id=$3`,
          [systemVersion, policyKey, tenantId],
        ),
      (error) => error.code === "23514",
      "policy heads cannot be updated to another tenant's version",
    );
    assert.equal(
      (
        await admin.query(
          `UPDATE policy_configuration_heads SET version_id=$1,version=2
             WHERE policy_key=$2 AND scope_type='SYSTEM'`,
          [systemVersion, policyKey],
        )
      ).rowCount,
      1,
      "SYSTEM heads accept a matching global version on direct UPDATE",
    );
    assert.equal(
      (
        await admin.query(
          `UPDATE policy_configuration_heads SET version_id=$1,version=2
             WHERE policy_key=$2 AND scope_type='PLAN' AND scope_id=$3`,
          [planVersion, policyKey, planId],
        )
      ).rowCount,
      1,
      "PLAN heads accept a matching global version on direct UPDATE",
    );
    await withTenant(app, otherTenantId, async () => {
      await assertDirectAccess([]);
      const hidden = await app.query(
        "SELECT count(*)::int AS count FROM policy_configuration_versions WHERE tenant_id=$1",
        [tenantId],
      );
      assert.equal(
        hidden.rows[0].count,
        0,
        "cross-tenant policy rows are hidden by RLS",
      );
      await expectFailure(
        app,
        () =>
          app.query(
            "SELECT * FROM app.resolve_policy_configuration($1,NULL,$2,NULL,NULL,NULL)",
            [policyKey, tenantId],
          ),
        "42501",
      );
      await expectFailure(
        app,
        () => write("TENANT", tenantId, tenantId, { source: "cross-tenant" }),
        "42501",
      );
      await expectFailure(
        app,
        () =>
          app.query(
            "DELETE FROM policy_configuration_versions WHERE tenant_id=$1",
            [tenantId],
          ),
        "42501",
      );
    });
    const retained = await admin.query(
      "SELECT count(*)::int AS count FROM policy_configuration_versions WHERE tenant_id=$1",
      [tenantId],
    );
    assert.equal(
      retained.rows[0].count,
      5,
      "cross-tenant delete did not remove policy rows",
    );
    await withTenant(app, tenantId, async () => {
      await expectFailure(
        app,
        () =>
          app.query(
            "DELETE FROM policy_configuration_versions WHERE tenant_id=$1",
            [tenantId],
          ),
        "42501",
      );
    });
    const compatibility = (
      await withTenant(app, tenantId, () =>
        app.query(
          "SELECT value FROM app.resolve_policy_configuration('workspace.settings',NULL,$1,NULL,NULL,NULL)",
          [tenantId],
        ),
      )
    ).rows[0].value;
    assert.equal(compatibility.accent_color, "#5B5BD6");
    await admin.query(
      "UPDATE tenant_settings SET accent_color='#123456',updated_at=now() WHERE tenant_id=$1",
      [tenantId],
    );
    const synced = (
      await withTenant(app, tenantId, () =>
        app.query(
          "SELECT value FROM app.resolve_policy_configuration('workspace.settings',NULL,$1,NULL,NULL,NULL)",
          [tenantId],
        ),
      )
    ).rows[0].value;
    assert.equal(
      synced.accent_color,
      "#123456",
      "legacy tenant settings remain a compatibility source",
    );
    return { tenantId, policyKey };
  } finally {
    await app.end();
    await platform.end();
    // Audit rows are append-only and intentionally retain this synthetic tenant in the isolated test database.
    await admin.end();
  }
}
