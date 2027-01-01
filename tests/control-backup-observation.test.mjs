import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const bootstrap = fileURLToPath(
  new URL(
    "../services/workspace-configurator/dist/bootstrap.js",
    import.meta.url,
  ),
);
const provider = new URL(
  "./fixtures/control-backup-store.mjs",
  import.meta.url,
);
const scenarios = [
  ["before", "STORAGE_VERSIONING_DISABLED"],
  ["after", "STORAGE_VERSIONING_DISABLED"],
  ["artifact", "STORAGE_READBACK_MISMATCH"],
  ["manifest", "STORAGE_READBACK_MISMATCH"],
  ["healthy", null],
];

for (const [scenario, failure] of scenarios) {
  test(`control-backup process reports verification outcome to Kubernetes (${scenario})`, async (t) => {
    const output = await mkdtemp(join(tmpdir(), "control-backup-"));
    t.after(() => rm(output, { recursive: true, force: true }));
    // A private PATH prevents accidental invocation of a real database tool.
    await writeFile(
      join(output, "pg_dump"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'pg_dump (PostgreSQL) 18.6'; exit 0; fi
for arg do
  case "$arg" in --file=*) printf 'synthetic archive' > "\${arg#--file=}"; exit $? ;; esac
done
exit 1
`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      ["--import", provider.href, bootstrap, "control-backup"],
      {
        encoding: "utf8",
        env: {
          PATH: output,
          NODE_ENV: "production",
          OTEL_SDK_DISABLED: "true",
          CONFIGURATOR_OUTPUT_DIRECTORY: output,
          DATABASE_URL:
            "postgresql://backup:synthetic@db.invalid/control?sslmode=require",
          DATABASE_NAME: "control",
          WORKSPACE_REGION: "test-1",
          OBJECT_STORAGE_PREFIX: "control-plane/",
          BACKUP_TEST_SCENARIO: scenario,
          BACKUP_S3_ENDPOINT: "https://storage.invalid",
          BACKUP_S3_REGION: "test-1",
          BACKUP_S3_BUCKET: "synthetic-backups",
          BACKUP_S3_ACCESS_KEY_ID: "synthetic-test-access",
          BACKUP_S3_SECRET_ACCESS_KEY: "synthetic-test-secret",
          BACKUP_S3_KMS_KEY_REFERENCE: "key:synthetic",
          BACKUP_S3_LIFECYCLE_RULE_ID: "control-retention",
          BACKUP_S3_PROVIDER: "aws-s3",
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    if (failure) {
      assert.deepEqual(JSON.parse(result.stderr.trim().split("\n").at(-1)), {
        status: "FAILED",
        code: failure,
      });
      assert.equal(result.stdout, "");
      assert.deepEqual(await readdir(output), ["pg_dump"]);
      return;
    }
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.action, "control-backup");
    assert.equal(receipt.status, "SUCCEEDED");
    assert.equal(receipt.readback_verified, true);
    assert.equal(receipt.artifact.object_version_id, "artifact-version");
    assert.equal(receipt.manifest.object_version_id, "manifest-version");
    const manifest = JSON.parse(
      await readFile(receipt.manifest.local_path, "utf8"),
    );
    assert.equal(manifest.storage.versioningState, "Enabled");
    assert.equal(
      manifest.storage.observationSource.requestId,
      "synthetic-request",
    );
  });
}
