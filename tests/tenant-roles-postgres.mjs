import assert from "node:assert/strict";
import { tenantRoles } from "../packages/core/dist/tenant-permissions.js";

/** The permission file owns the role list; every database check on roles must accept exactly that list. */
export async function verifyTenantRoleConstraints(admin) {
  const { rows } = await admin.query(`
    SELECT conrelid::regclass::text AS table_name, conname AS name, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
     WHERE contype='c' AND pg_get_constraintdef(oid) LIKE '%''tenant_admin''%'
     ORDER BY 1,2`);
  const checked = rows.map(({ table_name }) => table_name);
  for (const table of [
    "tenant_invitations",
    "tenant_memberships",
    "tenant_settings",
  ]) {
    assert(checked.includes(table), `${table} must check its role names`);
  }
  for (const { table_name, name, definition } of rows) {
    const roles = [...definition.matchAll(/'([a-z_]+)'::text/gu)].map(
      (match) => match[1],
    );
    assert.deepEqual(
      roles.toSorted(),
      tenantRoles.toSorted(),
      `${table_name}.${name} differs from the shared role list`,
    );
  }
}
