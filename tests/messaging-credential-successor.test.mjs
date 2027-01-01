import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bindMessagingCredentialSuccessor as bind } from "../services/control-api/dist/messaging-credential-successor.js";
import {
  credentials,
  writeCredentialStage,
} from "../services/control-api/dist/messaging-credentials.js";

const scope = {
  tenantId: randomUUID(),
  actorId: randomUUID(),
  provider: "tiktok",
  connectionId: randomUUID(),
  revisionId: randomUUID(),
  registrationDigest: "a".repeat(64),
  version: 3,
};
const pair = {
  accessToken: "synthetic-access-token",
  refreshToken: "synthetic-refresh-token",
};
const principal = {
  tenantId: scope.tenantId,
  userId: scope.actorId,
  role: "tenant_owner",
};

test("reject mismatched principals, invalid scope and unsafe pairs before reserving or writing", async () => {
  const stage = bind({
    principal,
    db: { withTenant: assert.fail },
    writer: { storeMessagingCredential: assert.fail },
  });
  const refused = (error) =>
    [400, 409].includes(error.getStatus?.()) &&
    !JSON.stringify(error).includes("synthetic-");
  for (const change of [
    { tenantId: randomUUID() },
    { actorId: randomUUID() },
    { provider: "waha" },
    { connectionId: "invalid" },
    { version: 1 },
    { version: 3.5 },
    { revisionId: "invalid" },
    { registrationDigest: "invalid" },
  ])
    await assert.rejects(stage({ ...scope, ...change }, pair), refused);
  for (const invalid of [
    { ...pair, accessToken: pair.refreshToken },
    { ...pair, refreshToken: "short" },
    { ...pair, primary: randomUUID() },
    { ...pair, refreshToken: "secret://foreign/path" },
    {
      ...pair,
      get accessToken() {
        return assert.fail();
      },
    },
  ])
    await assert.rejects(stage(scope, invalid), refused);
});

test("never send a partial, duplicate or previously bound slot set to the sidecar", async () => {
  const old = [randomUUID(), randomUUID()];
  const values = credentials({
    primary: { accessToken: pair.accessToken },
    refresh: { value: pair.refreshToken },
  });
  const fresh = randomUUID();
  const writes = [];
  const deadline = "2027-01-01T05:59:00.000Z";
  const writeBefore = new Date(deadline);
  const writer = {
    async storeMessagingCredential(...args) {
      writes.push(args);
      writeBefore.setTime(0);
    },
  };
  const stage = (ids) => ({
    async query() {
      return {
        rowCount: 1,
        rows: [
          {
            tenant_id: scope.tenantId,
            connection_id: scope.connectionId,
            provider: scope.provider,
            fields: ["primary", "refresh"],
            credential_ids: ids,
            write_before: writeBefore,
          },
        ],
      };
    },
  });
  for (const ids of [
    [fresh],
    [fresh, fresh],
    [fresh, old[0]],
    [old[1], fresh],
    [fresh, "invalid"],
  ]) {
    await assert.rejects(
      writeCredentialStage(stage(ids), [], randomUUID(), values, writer, old),
      { status: 409 },
    );
  }
  assert.deepEqual(writes, []);
  // Both slots must use the same immutable deadline captured under lock.
  const ids = [fresh, randomUUID()];
  await writeCredentialStage(stage(ids), [], randomUUID(), values, writer, old);
  assert.deepEqual(
    writes.map(([, , writeBefore]) => writeBefore),
    [deadline, deadline],
  );
});
