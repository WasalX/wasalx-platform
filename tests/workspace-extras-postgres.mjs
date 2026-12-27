import assert from "node:assert/strict";

// Existing isolated PostgreSQL gate owns the connection; leave no fixture changes.
export async function verifyWorkspaceExtras(
  client,
  { tenantId, foreignTenantId },
) {
  await client.query("BEGIN");
  try {
    const tenant = (id) =>
      client.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
    const pending = async () =>
      (
        await client.query(
          "SELECT app.pending_help_desk_time_zone_tenants() AS id",
        )
      ).rows.map((row) => row.id);
    const refused = async (sql, values, code) => {
      await client.query("SAVEPOINT refused");
      await assert.rejects(client.query(sql, values), { code });
      await client.query("ROLLBACK TO SAVEPOINT refused");
    };
    await tenant(tenantId);
    await client.query("UPDATE tenants SET state='ACTIVE' WHERE id=$1", [
      tenantId,
    ]);
    await client.query(
      "UPDATE zammad_instances SET state='WORKING' WHERE tenant_id=$1",
      [tenantId],
    );
    const instance = (
      await client.query("SELECT id FROM zammad_instances WHERE tenant_id=$1", [
        tenantId,
      ])
    ).rows[0];
    assert.ok(instance, "the fixture workspace has a help desk");
    await client.query(
      "UPDATE tenant_settings SET time_zone=NULL WHERE tenant_id=$1",
      [tenantId],
    );

    await client.query("SET LOCAL ROLE wasalx_app");
    assert.equal(
      (await pending()).includes(tenantId),
      false,
      "no chosen time zone leaves the help desk alone",
    );
    await client.query("RESET ROLE");
    await client.query(
      "UPDATE tenant_settings SET time_zone='Europe/Paris' WHERE tenant_id=$1",
      [tenantId],
    );
    await client.query("SET LOCAL ROLE wasalx_app");
    assert.equal(
      (await pending()).includes(tenantId),
      true,
      "a help desk that was never told is due",
    );
    await client.query(
      "INSERT INTO help_desk_time_zones(tenant_id,zammad_instance_id,time_zone) VALUES ($1,$2,'Europe/Paris')",
      [tenantId, instance.id],
    );
    assert.equal((await pending()).includes(tenantId), false);
    await client.query(
      "UPDATE help_desk_time_zones SET time_zone='UTC',next_attempt_at=now()+interval '1 minute'",
    );
    assert.equal(
      (await pending()).includes(tenantId),
      false,
      "a failed attempt waits",
    );
    await client.query("UPDATE help_desk_time_zones SET next_attempt_at=now()");
    assert.equal((await pending()).includes(tenantId), true);

    const save =
      "INSERT INTO workspace_logos(tenant_id,image,sha256) VALUES ($1,$2,$3)";
    const sha256 = "a".repeat(64);
    await client.query(save, [tenantId, Buffer.from("logo"), sha256]);
    await refused(
      save,
      [foreignTenantId, Buffer.from("logo"), sha256],
      "42501",
    );
    await refused(
      "UPDATE workspace_logos SET image=$1",
      [Buffer.alloc(200_001)],
      "23514",
    );
    await tenant(foreignTenantId);
    for (const table of ["workspace_logos", "help_desk_time_zones"])
      assert.equal(
        (
          await client.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [
            tenantId,
          ])
        ).rowCount,
        0,
        table,
      );
    assert.equal(
      (await client.query("DELETE FROM workspace_logos")).rowCount,
      0,
    );
  } finally {
    await client.query("ROLLBACK");
  }
}
