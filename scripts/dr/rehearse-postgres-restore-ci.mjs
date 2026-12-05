import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROL_BACKUP_PREFIX, validateBackupManifest } from "./contracts.mjs";
import {
  POSTGRES_IMAGE,
  runPostgresRestore,
  waitForPostgres,
} from "./rehearse-postgres-restore.mjs";

const scratch = await mkdtemp(join(tmpdir(), "wasalx-ci-restore-"));
try {
  const state = join(scratch, "state");
  const cache = join(scratch, "cache");
  await Promise.all([mkdir(state), mkdir(cache)]);
  const artifact = join(scratch, "control-plane.dump");
  const manifest = join(scratch, "manifest.json");
  const output = join(scratch, "receipt.json");

  const password = randomUUID();
  const docker = (args, options = {}) =>
    execFileSync("docker", args, { timeout: 90_000, ...options });
  docker(["pull", POSTGRES_IMAGE], { stdio: "inherit" });
  const source = docker(
    [
      "run",
      "--detach",
      "--pull=never",
      "--publish",
      "127.0.0.1::5432",
      "--env",
      "POSTGRES_PASSWORD",
      POSTGRES_IMAGE,
    ],
    { encoding: "utf8", env: { ...process.env, POSTGRES_PASSWORD: password } },
  ).trim();
  assert.match(
    source,
    /^[a-f0-9]{64}$/u,
    "The rehearsal source must have a full container ID",
  );
  let dump;
  let migrationCount;
  let pgDumpMajor;
  try {
    await waitForPostgres(
      (args, options) =>
        spawnSync("docker", args, { ...options, stdio: "ignore" }),
      source,
      "postgres",
    );
    const address = docker(["port", source, "5432/tcp"], {
      encoding: "utf8",
    }).trim();
    assert.match(
      address,
      /^127\.0\.0\.1:\d+$/u,
      "The migration source must use a loopback port",
    );
    const port = address.slice(address.lastIndexOf(":") + 1);
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        'import { migrate } from "./services/control-api/src/migrate.ts"; await migrate("services/control-api/migrations");',
      ],
      {
        env: {
          ...process.env,
          DATABASE_ADMIN_URL: `postgresql://postgres@127.0.0.1:${port}/postgres`,
          PGPASSWORD: password,
        },
        stdio: "inherit",
        timeout: 90_000,
      },
    );
    const migrateLedger = docker(
      [
        "exec",
        source,
        "psql",
        "--no-psqlrc",
        "--tuples-only",
        "--no-align",
        "--set",
        "ON_ERROR_STOP=1",
        "--username",
        "postgres",
        "--dbname",
        "postgres",
        "--command",
        "SELECT count(*) FROM public.wasalx_schema_migrations",
      ],
      { encoding: "utf8" },
    ).trim();
    migrationCount = Number(migrateLedger);
    assert(
      Number.isSafeInteger(migrationCount) && migrationCount > 0,
      "The source must contain an applied migration ledger",
    );
    const dumpVersion = docker(["exec", source, "pg_dump", "--version"], {
      encoding: "utf8",
    });
    pgDumpMajor = Number(
      dumpVersion.match(/^pg_dump \(PostgreSQL\) (\d+)\./u)?.[1],
    );
    dump = docker(
      [
        "exec",
        source,
        "pg_dump",
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--username",
        "postgres",
        "--dbname",
        "postgres",
      ],
      { maxBuffer: 16 * 1_024 * 1_024 },
    );
    await writeFile(artifact, dump, { mode: 0o600 });
  } finally {
    docker(["rm", "--force", "--volumes", source]);
  }

  // Contract fixture only. This job has no object-store credentials or access.
  const backupId = randomUUID();
  const timestamp = new Date().toISOString();
  const metadata = validateBackupManifest({
    schemaVersion: 1,
    backupId,
    workload: {
      kind: "control-plane",
      tenantId: null,
      databaseName: "postgres",
      region: "test",
    },
    createdAt: timestamp,
    completedAt: timestamp,
    artifact: {
      format: "postgres-custom",
      sizeBytes: dump.length,
      pgDumpMajor,
      plaintextSha256: createHash("sha256").update(dump).digest("hex"),
    },
    storage: {
      bucket: "synthetic-ci",
      objectKey: `${CONTROL_BACKUP_PREFIX}${backupId}.dump`,
      objectVersionId: "synthetic-ci",
      versioningState: "Enabled",
      observedAt: timestamp,
      observationSource: {
        mode: "provider-api-live",
        provider: "synthetic-ci",
        requestId: backupId,
      },
      lifecycleRuleId: "synthetic-ci",
      encryption: {
        mode: "SSE_KMS",
        algorithm: "AES256",
        keyReference: "key:synthetic-ci",
      },
    },
  });
  await writeFile(manifest, JSON.stringify(metadata), { mode: 0o600 });
  await runPostgresRestore(
    [
      "--manifest",
      manifest,
      "--artifact",
      artifact,
      "--output",
      output,
      "--timeout-seconds",
      "60",
    ],
    { state, cache },
  );
  const receipt = JSON.parse(await readFile(output, "utf8"));
  assert.equal(receipt.backupId, backupId);
  assert.equal(receipt.artifact.manifestSha256, metadata.manifestSha256);
  assert.equal(receipt.validation.result, "PASSED");
  assert.equal(
    receipt.validation.migrationCount,
    migrationCount,
    "The complete migration ledger must survive restore",
  );
  assert.equal(receipt.target.destroyed, true);
  console.log(
    `Restored the synthetic control-plane archive with ${migrationCount} migrations and removed the isolated target`,
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
