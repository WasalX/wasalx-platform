import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { loadMigrationDatabaseUrl } from "./config.js";
import { isMigrationFilename } from "@wasalx/core/migration-format";

export async function migrateWorkspaceProvider(client: Client, directory: string) {
  const migrations = (await readdir(directory)).filter(isMigrationFilename).sort();
  if (migrations.length === 0) throw new Error("Workspace provider migrations are missing");
  await client.query("SELECT pg_advisory_lock(hashtext('wasalx-workspace-provider-migrations'))");
  try {
    // Legacy migrations were transactional but had no ledger. Re-running 0002
    // rejects existing removals, and 0005 adds columns unconditionally.
    const { rows: [legacy] } = await client.query(`
      SELECT CASE
        WHEN to_regclass('workspace_provider.workspace_provider_rollback_claim_idx') IS NOT NULL THEN '0005'
        WHEN EXISTS (SELECT FROM pg_constraint
          WHERE conrelid=to_regclass('workspace_provider.operations') AND conname='operations_action_check'
            AND pg_get_constraintdef(oid) LIKE '%remove_secrets%') THEN '0004'
        ELSE '' END AS through`);
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS workspace_provider;
      CREATE TABLE IF NOT EXISTS workspace_provider.schema_migrations (
        name text PRIMARY KEY, checksum_sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      );
      REVOKE ALL ON workspace_provider.schema_migrations FROM PUBLIC, wasalx_workspace_provider_runtime`);
    const applied = await client.query("SELECT name,checksum_sha256 FROM workspace_provider.schema_migrations");
    const checksums = new Map(applied.rows.map(row => [row.name, row.checksum_sha256]));
    for (const migration of migrations) {
      const sql = await readFile(join(directory, migration), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (checksums.has(migration)) {
        if (checksums.get(migration) !== checksum) throw new Error(`Applied migration ${migration} has been modified`);
        continue;
      }
      await client.query("BEGIN");
      try {
        if (migration.slice(0, 4) > legacy.through) await client.query(sql);
        await client.query("INSERT INTO workspace_provider.schema_migrations(name,checksum_sha256) VALUES ($1,$2)", [migration, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('wasalx-workspace-provider-migrations'))");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = new Client({ connectionString: loadMigrationDatabaseUrl(), application_name: "wasalx-workspace-provider-migration", statement_timeout: 60_000 });
  await client.connect();
  try {
    await migrateWorkspaceProvider(client, join(dirname(fileURLToPath(import.meta.url)), "../migrations"));
  } finally { await client.end(); }
}
