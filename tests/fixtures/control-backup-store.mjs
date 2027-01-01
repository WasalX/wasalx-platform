// Loaded only in the synthetic control-backup process. Exercise the real S3
// client and verification code with an in-memory provider and no network.
import assert from "node:assert/strict";

const objects = new Map();
const verified = [];
const scenario = process.env.BACKUP_TEST_SCENARIO;
let checks = 0;

globalThis.fetch = async (url, request) => {
  const { hostname, pathname, searchParams } = new URL(url);
  assert.equal(hostname, "storage.invalid");
  const headers = { "x-amz-request-id": "synthetic-request" };
  if (searchParams.has("versioning")) {
    checks++;
    assert.equal(verified.length, checks - 1);
    const suspended = scenario === (checks === 1 ? "before" : "after");
    return new Response(
      `<Status>${suspended ? "Suspended" : "Enabled"}</Status>`,
      { headers },
    );
  }
  if (searchParams.has("encryption"))
    return new Response(
      "<SSEAlgorithm>aws:kms</SSEAlgorithm><KMSMasterKeyID>key:synthetic</KMSMasterKeyID>",
      { headers },
    );
  if (searchParams.has("lifecycle"))
    return new Response("<ID>control-retention</ID>", { headers });

  const manifest = pathname.endsWith(".manifest.json");
  headers["x-amz-version-id"] = manifest
    ? "manifest-version"
    : "artifact-version";
  if (request.method === "PUT") {
    assert.equal(checks, manifest ? 2 : 1);
    objects.set(pathname, await new Response(request.body).arrayBuffer());
    return new Response(null, { headers });
  }
  assert.equal(searchParams.get("versionId"), headers["x-amz-version-id"]);
  assert.ok(objects.has(pathname));
  verified.push(pathname);
  const corrupt = scenario === (manifest ? "manifest" : "artifact");
  return new Response(corrupt ? "corrupt" : objects.get(pathname), { headers });
};

process.on("exit", (code) => {
  if (code === 0) {
    assert.equal(checks, 2);
    assert.deepEqual(verified, [...objects.keys()]);
    assert.equal(verified.length, 2);
  }
});
