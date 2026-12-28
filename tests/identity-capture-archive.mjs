import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { promisify } from "node:util";
import { identityCapturePaths } from "./e2e/identity-captures.mjs";

const execute = promisify(execFile);
const evidenceScript = fileURLToPath(
  new URL("../scripts/ci-browser-evidence.py", import.meta.url),
);

export async function verifyIdentityCaptures(
  scratch,
  { workspace = process.cwd(), setEvidenceCheck = () => {} } = {},
) {
  setEvidenceCheck("identity capture path count");
  const paths = ["en", "ar"].flatMap(identityCapturePaths);
  assert.equal(paths.length, 32);
  setEvidenceCheck("identity capture path uniqueness");
  assert.equal(new Set(paths).size, paths.length);
  for (const path of paths) {
    setEvidenceCheck("identity capture file " + path);
    const capture = await stat(join(workspace, path)).catch(() => null);
    assert(
      capture?.isFile() && capture.size > 0,
      `Missing identity capture: ${path}`,
    );
  }
  const manifest = join(scratch, "identity-captures.txt");
  const output = join(scratch, "identity-captures-output");
  setEvidenceCheck("identity capture manifest");
  await writeFile(manifest, paths.join("\n") + "\n", { flag: "wx" });
  setEvidenceCheck("identity capture archive staging");
  const staged = await execute(
    "python3",
    ["-I", "-B", evidenceScript, "stage", manifest, "--require"],
    {
      cwd: workspace,
      env: {
        ...process.env,
        CAPTURE_NAME: "keycloak-identity-captures",
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: scratch,
      },
    },
  );
  setEvidenceCheck("identity capture archive count");
  assert.match(staged.stdout, /Verified and staged 32 browser captures\./u);
  const archiveEntries = (await readFile(output, "utf8"))
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("archive="))
    .map((line) => line.slice("archive=".length))
    .filter(Boolean);
  assert.equal(archiveEntries.length, 1, "Expected one capture archive output");
  const [archive] = archiveEntries;
  setEvidenceCheck("identity capture archive output");
  assert.match(archive, /keycloak-identity-captures\.zip$/u);
  const archiveStat = await stat(archive);
  assert(
    archiveStat.isFile() && archiveStat.size > 0,
    "Capture archive was not created",
  );
  return { archive, captures: paths.length };
}
