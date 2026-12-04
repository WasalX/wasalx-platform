import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROL_BACKUP_PREFIX, validateBackupManifest } from "./contracts.mjs";
import { POSTGRES_IMAGE, runPostgresRestore } from "./rehearse-postgres-restore.mjs";

const scratch = await mkdtemp(join(tmpdir(), "wasalx-ci-restore-"));
try {
  const state = join(scratch, "state");
  const cache = join(scratch, "cache");
  await Promise.all([mkdir(state), mkdir(cache)]);
  const artifact = join(scratch, "control-plane.dump");
  const manifest = join(scratch, "manifest.json");
  const output = join(scratch, "receipt.json");

  const schema = await readFile("services/control-api/migrations/0001_control_plane.sql", "utf8");
  const setup = schema + `
    CREATE TABLE wasalx_schema_migrations (name text PRIMARY KEY);
    INSERT INTO wasalx_schema_migrations VALUES ('0001_control_plane.sql');
  `;
  execFileSync("docker", ["pull", POSTGRES_IMAGE], { stdio: "inherit", timeout: 90_000 });
  const dump = execFileSync("docker", [
    "run", "--rm", "--interactive", "--pull=never", "--network", "none",
    "--user", "postgres", "--entrypoint", "sh", POSTGRES_IMAGE, "-ceu", `
      export PGHOST=/tmp
      initdb -A trust -D /tmp/pgdata >&2
      pg_ctl -D /tmp/pgdata -o "-k /tmp -h ''" -w start >&2
      psql --no-psqlrc -q -v ON_ERROR_STOP=1 -d postgres >&2
      pg_dump --format=custom --dbname=postgres
    `,
  ], { input: setup, timeout: 90_000, stdio: ["pipe", "pipe", "inherit"] });
  await writeFile(artifact, dump, { mode: 0o600 });

  // Contract fixture only. This job has no object-store credentials or access.
  const backupId = randomUUID();
  const timestamp = new Date().toISOString();
  const metadata = validateBackupManifest({
    schemaVersion: 1,
    backupId,
    workload: { kind: "control-plane", tenantId: null, databaseName: "postgres", region: "test" },
    createdAt: timestamp,
    completedAt: timestamp,
    artifact: {
      format: "postgres-custom",
      sizeBytes: dump.length,
      pgDumpMajor: 18,
      plaintextSha256: createHash("sha256").update(dump).digest("hex"),
    },
    storage: {
      bucket: "synthetic-ci",
      objectKey: `${CONTROL_BACKUP_PREFIX}${backupId}.dump`,
      objectVersionId: "synthetic-ci",
      versioningState: "Enabled",
      observedAt: timestamp,
      observationSource: { mode: "provider-api-live", provider: "synthetic-ci", requestId: backupId },
      lifecycleRuleId: "synthetic-ci",
      encryption: { mode: "SSE_KMS", algorithm: "AES256", keyReference: "key:synthetic-ci" },
    },
  });
  await writeFile(manifest, JSON.stringify(metadata), { mode: 0o600 });
  await runPostgresRestore([
    "--manifest", manifest, "--artifact", artifact, "--output", output, "--timeout-seconds", "60",
  ], { state, cache });
  const receipt = JSON.parse(await readFile(output, "utf8"));
  assert.equal(receipt.backupId, backupId);
  assert.equal(receipt.artifact.manifestSha256, metadata.manifestSha256);
  assert.equal(receipt.validation.result, "PASSED");
  assert.equal(receipt.target.destroyed, true);
  console.log("Synthetic control-plane PostgreSQL archive restored and isolated target removed");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
