import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

async function verifyWorkspaceVersions(admin, one) {
  const list = (cursor, limit = 1) =>
    one("app.operator_list_workspace_versions($1,$2)", [cursor, limit]);
  for (const limit of [null, 0, 101])
    await assert.rejects(list(null, limit), { code: "22023" });

  // Reserve the last two UUIDs so earlier fixtures cannot split these pages.
  const start =
    (await admin.query("SELECT id FROM tenants ORDER BY id DESC LIMIT 1"))
      .rows[0]?.id ?? null;
  const installed = {
    tenantId: "ffffffff-ffff-ffff-ffff-fffffffffffe",
    name: "Release workspace",
    helpDesk: "7.0.1",
    addOn: null,
  };
  const pending = {
    tenantId: "ffffffff-ffff-ffff-ffff-ffffffffffff",
    name: "Pending workspace",
    helpDesk: null,
    addOn: null,
  };
  // Tenant creation writes append-only audit events. The scenario database owns cleanup.
  for (const { tenantId, name, helpDesk } of [pending, installed]) {
    await withFixtureTenant(admin, tenantId, async () => {
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES($1::uuid,$2,'release-'||$1::uuid::text,'ACTIVE')",
        [tenantId, name],
      );
      if (helpDesk)
        await admin.query(
          `INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,
               search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
             VALUES($1::uuid,'https://release.example.invalid',$2,'WORKING','release','release','release/',
               'secret://tenants/'||$1::uuid::text||'/zammad/service',
               'secret://tenants/'||$1::uuid::text||'/zammad/privacy')`,
          [tenantId, helpDesk],
        );
    });
  }
  const first = await list(start);
  assert.deepEqual(first, {
    items: [installed],
    nextCursor: installed.tenantId,
  });
  assert.deepEqual(await list(first.nextCursor), {
    items: [pending],
    nextCursor: null,
  });
  assert.deepEqual(await list(pending.tenantId), {
    items: [],
    nextCursor: null,
  });
}

/** Release notes: written by operators only, read by every workspace once published. */
export async function verifyProductReleases(
  adminUrl,
  appUrl,
  platformOperationsUrl,
) {
  const admin = new pg.Client({ connectionString: adminUrl });
  const app = new pg.Client({ connectionString: appUrl });
  const operator = new pg.Client({ connectionString: platformOperationsUrl });
  await Promise.all([admin.connect(), app.connect(), operator.connect()]);
  const rls = await admin.query(
    `SELECT relrowsecurity,relforcerowsecurity FROM pg_class
      WHERE oid='public.platform_releases'::regclass`,
  );
  assert.deepEqual(rls.rows[0], {
    relrowsecurity: true,
    relforcerowsecurity: true,
  });
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const notes = [{ kind: "NEW", en: "Synthetic note", ar: "ملاحظة تجريبية" }];
  const one = async (sql, values) =>
    (await operator.query(`SELECT ${sql} AS result`, values)).rows[0].result;
  const save = (
    id,
    version,
    number,
    title = "Synthetic release",
    content = notes,
  ) =>
    one("app.operator_save_release($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [
      id,
      version,
      ...number,
      "2026-12-01",
      title,
      "إصدار تجريبي",
      JSON.stringify(content),
      "synthetic-operator",
      "releases-proof",
    ]);
  const setState = (id, version, state) =>
    one("app.operator_set_release_state($1,$2,$3,$4,$5)", [
      id,
      version,
      state,
      "synthetic-operator",
      "releases-proof",
    ]);
  const remove = (id, version) =>
    one("app.operator_delete_release($1,$2,$3,$4)", [
      id,
      version,
      "synthetic-operator",
      "releases-proof",
    ]);
  const visible = async () =>
    (
      await app.query(
        "SELECT id FROM platform_releases WHERE id=ANY($1::uuid[]) ORDER BY major DESC,minor DESC,patch DESC",
        [ids],
      )
    ).rows.map(({ id }) => id);
  try {
    const created = await save(ids[0], null, [9001, 2, 0]);
    assert.deepEqual(
      [
        created.number,
        created.releasedOn,
        created.state,
        created.version,
        created.notes,
      ],
      ["9001.2.0", "2026-12-01", "DRAFT", 1, notes],
    );
    assert.deepEqual(
      await save(ids[0], null, [9001, 2, 0]),
      created,
      "A repeated create returns the same release",
    );
    await assert.rejects(save(ids[1], null, [9001, 2, 0]), { code: "23505" });
    await assert.rejects(save(ids[0], 7, [9001, 2, 0], "Late"), {
      code: "40001",
    });
    await save(ids[1], null, [9001, 10, 0]);
    await save(ids[2], null, [9001, 3, 0], "Empty", []);
    assert.deepEqual(await visible(), [], "Drafts stay with the operators");
    await assert.rejects(setState(ids[2], 1, "PUBLISHED"), { code: "22023" });

    assert.equal((await setState(ids[0], 1, "PUBLISHED")).version, 2);
    assert.equal(
      (await setState(ids[0], 1, "PUBLISHED")).version,
      2,
      "A repeated publish changes nothing",
    );
    await setState(ids[1], 1, "PUBLISHED");
    assert.deepEqual(await visible(), [ids[1], ids[0]], "10 comes after 2");
    await assert.rejects(
      remove(ids[0], 2),
      (error) => ["40001", "55000"].includes(error.code),
      "A published release cannot be deleted",
    );

    const first = await one("app.operator_list_releases($1,$2)", [null, 1]);
    assert.deepEqual([first.items[0].id, first.nextCursor], [ids[1], ids[1]]);
    const second = await one("app.operator_list_releases($1,$2)", [
      first.nextCursor,
      1,
    ]);
    assert.equal(second.items[0].id, ids[2]);

    await setState(ids[1], 2, "DRAFT");
    assert.deepEqual(
      await visible(),
      [ids[0]],
      "A withdrawn release leaves every workspace",
    );
    await remove(ids[1], 3);

    for (const sql of [
      "INSERT INTO platform_releases(id,major,minor,patch,released_on,title_en,title_ar,notes) VALUES(gen_random_uuid(),1,1,1,now(),'x','x','[]')",
      "UPDATE platform_releases SET title_en='x'",
      "DELETE FROM platform_releases",
      "SELECT app.operator_list_releases(NULL,1)",
      "SELECT app.operator_list_workspace_versions(NULL,1)",
    ])
      await assert.rejects(app.query(sql), { code: "42501" }, sql);
    for (const sql of [
      "SELECT id FROM platform_releases",
      "SELECT id FROM tenants",
      "SELECT version FROM zammad_instances",
    ])
      await assert.rejects(operator.query(sql), { code: "42501" }, sql);

    await verifyWorkspaceVersions(admin, one);

    const audit = (
      await admin.query(
        "SELECT action,safe_metadata FROM platform_operations_audit_events WHERE target_type='release' AND target_id=$1 ORDER BY created_at,action",
        [ids[1]],
      )
    ).rows;
    assert.deepEqual(audit.map(({ action }) => action).sort(), [
      "release.created",
      "release.deleted",
      "release.published",
      "release.unpublished",
    ]);
    assert.ok(
      !JSON.stringify(audit).includes("Synthetic"),
      "The audit log holds no note text",
    );
    return { releases: true };
  } finally {
    await admin.query(
      "DELETE FROM platform_releases WHERE id=ANY($1::uuid[])",
      [ids],
    );
    await Promise.all([admin.end(), app.end(), operator.end()]);
  }
}
