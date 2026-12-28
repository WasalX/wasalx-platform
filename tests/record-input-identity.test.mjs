import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repository = fileURLToPath(new URL("../", import.meta.url));
const helper = join(repository, "scripts/release/image-manifest.sh");
const invocation = [
  'source "$1"',
  'record_input_identity "$2" "$3" "$4" "$5" "$6"',
].join("; ");

function baseEnvironment() {
  return {
    ...process.env,
    GITHUB_WORKFLOW_SHA: "a".repeat(40),
    GITHUB_SHA: "b".repeat(40),
    GITHUB_REF: "refs/heads/main",
    GITHUB_JOB: "record-input-identity-test",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_STEP_SUMMARY: "",
  };
}

function runIdentity(environment, manifest = "", receipt = "") {
  return spawnSync(
    "bash",
    [
      "-c",
      invocation,
      "record-input-identity-test",
      helper,
      "unit-test",
      "artifact-id",
      manifest,
      receipt,
      "unit-step",
    ],
    { cwd: repository, env: environment, encoding: "utf8" },
  );
}

function assertFailure(environment, manifest = "", receipt = "") {
  const result = runIdentity(environment, manifest, receipt);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
}

test("record_input_identity fails closed and records exact file digests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wasalx-input-identity-"));
  const manifest = join(directory, "manifest.json");
  const receipt = join(directory, "receipt.json");
  const manifestContent = '{"manifest":true}\n';
  const receiptContent = '{"receipt":true}\n';
  await writeFile(manifest, manifestContent);
  await writeFile(receipt, receiptContent);

  try {
    const environment = baseEnvironment();
    environment.INPUT_IDENTITY_SUBJECT_SHA = "c".repeat(40);
    const result = runIdentity(environment, manifest, receipt);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const identity = JSON.parse(result.stdout);
    assert.equal(identity.subjectSha, "c".repeat(40));
    assert.equal(
      identity.manifestSha256,
      createHash("sha256").update(manifestContent).digest("hex"),
    );
    assert.equal(
      identity.receiptSha256,
      createHash("sha256").update(receiptContent).digest("hex"),
    );

    for (const attempt of [undefined, "", "0", "-1", "1.5"]) {
      const invalidAttempt = baseEnvironment();
      if (attempt === undefined) delete invalidAttempt.GITHUB_RUN_ATTEMPT;
      else invalidAttempt.GITHUB_RUN_ATTEMPT = attempt;
      assertFailure(invalidAttempt, manifest, receipt);
    }

    const missingRef = baseEnvironment();
    missingRef.GITHUB_REF = "";
    assertFailure(missingRef, manifest, receipt);

    const missingManifest = baseEnvironment();
    assertFailure(
      missingManifest,
      join(directory, "missing-manifest.json"),
      receipt,
    );

    const missingReceipt = baseEnvironment();
    assertFailure(
      missingReceipt,
      manifest,
      join(directory, "missing-receipt.json"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
