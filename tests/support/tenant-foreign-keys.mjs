import assert from "node:assert/strict";

// A nullable global parent cannot use the ordinary (tenant_id, id) key.
// Identify both UUID-only relationships exactly and verify their guards.
export async function verifyTenantForeignKeys(admin) {
  const { rows } = await admin.query(`
    SELECT fk.conrelid::regclass::text AS source, fk.conname, fk.convalidated,
           pg_get_constraintdef(fk.oid) AS definition
      FROM pg_constraint fk
      JOIN pg_attribute src ON src.attrelid=fk.conrelid AND src.attname='tenant_id' AND NOT src.attisdropped
      JOIN pg_attribute dst ON dst.attrelid=fk.confrelid AND dst.attname='tenant_id' AND NOT dst.attisdropped
     WHERE fk.contype='f'
       AND fk.confkey[array_position(fk.conkey,src.attnum)] IS DISTINCT FROM dst.attnum
     ORDER BY source,fk.conname`);
  assert.deepEqual(
    rows,
    [
      {
        source: "platform_notice_acknowledgements",
        conname: "platform_notice_acknowledgements_notice_id_fkey",
        convalidated: true,
        definition:
          "FOREIGN KEY (notice_id) REFERENCES platform_notices(id) ON DELETE CASCADE",
      },
      {
        source: "policy_configuration_heads",
        conname: "policy_configuration_heads_version_id_fkey",
        convalidated: true,
        definition:
          "FOREIGN KEY (version_id) REFERENCES policy_configuration_versions(id)",
      },
    ],
    "All other tenant foreign keys must pair the source and target tenant columns",
  );

  const missing = await admin.query(`
    SELECT guard.name FROM (VALUES
      ('public.policy_configuration_heads', 'policy_configuration_head_version_tenant_guard',
       'app.enforce_policy_configuration_head_version_tenant()'),
      ('public.platform_notice_acknowledgements', 'platform_notice_acknowledgement_notice_tenant_guard',
       'app.enforce_platform_notice_acknowledgement_notice_tenant()'),
      ('public.platform_notices', 'platform_notice_tenant_update_guard',
       'app.enforce_platform_notice_tenant_update()')
    ) AS guard(relation,name,handler)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgrelid=guard.relation::regclass AND tgname=guard.name
         AND tgfoid=guard.handler::regprocedure AND NOT tgisinternal AND tgenabled IN ('O','A')
    )`);
  assert.deepEqual(
    missing.rows,
    [],
    "Mixed-scope foreign keys require active tenant guards",
  );
  assert.equal(
    (
      await admin.query(`SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='platform_notice_acknowledgements'
      AND policyname='platform_notice_ack_guard_visible'`)
    ).rowCount,
    0,
    "Notice guards must not add a role-targeted policy that breaks pg_restore",
  );
}
