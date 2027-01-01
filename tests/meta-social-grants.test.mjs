import assert from "node:assert/strict";
import test from "node:test";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { createMetaSocialGrantLoader } from "../services/connector-worker/dist/services/connector-worker/src/meta-social-grants.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const connectionId = "20000000-0000-4000-8000-000000000002";
const key = {
  tenantId,
  connectionId,
  revisionId: "30000000-0000-4000-8000-000000000003",
  connectionVersion: "3",
};
const configuration = {
  tenantId,
  connectionId,
  accountId: "11000000001",
  authMode: "INSTAGRAM_LOGIN",
  graphVersion: "v24.0",
  secretRef: `secret://${tenantId}/connections/${connectionId}/meta/rotations/${"a".repeat(64)}`,
};
const proof = {
  provider: "instagram",
  appId: "12000000001",
  accountId: configuration.accountId,
  authMode: configuration.authMode,
  graphVersion: configuration.graphVersion,
  secretReference: configuration.secretRef,
  expiresAt: 4070908800,
};
const row = {
  ...proof,
  configuration,
  pageId: null,
  channel: "INSTAGRAM",
  capabilities: providerCapabilities.instagram,
};
const signal = new AbortController().signal;

test("the worker returns just the verified binding and checks the complete revision", async () => {
  let rows = [row];
  const load = createMetaSocialGrantLoader({
    getTransactionStatus: () => "T",
    query: async () => ({ rows }),
  });
  assert.deepEqual(await load(key, signal), {
    ...key,
    ...proof,
    state: "ACTIVE",
  });
  for (const change of [
    { appId: "bad" },
    { expiresAt: null },
    { expiresAt: 4070908800000 },
    { pageId: proof.accountId },
    { provider: "messenger" },
    { channel: "MESSENGER" },
    { capabilities: {} },
    { configuration: { ...configuration, accountId: "13000000001" } },
    { configuration: { ...configuration, extra: true } },
    {
      secretReference: configuration.secretRef.replace(tenantId, connectionId),
    },
    { accessToken: "synthetic" },
  ]) {
    rows = [{ ...row, ...change }];
    assert.equal(await load(key, signal), null);
  }
  rows = [row, row];
  assert.equal(await load(key, signal), null);
});

test("stale clients and cancellation cannot return a grant", async () => {
  const controller = new AbortController();
  let calls = 0;
  let status = "I";
  const load = createMetaSocialGrantLoader({
    getTransactionStatus: () => status,
    async query() {
      calls++;
      controller.abort();
      return { rows: [row] };
    },
  });
  assert.equal(await load(key, signal), null);
  status = "T";
  assert.equal(await load({ ...key, connectionVersion: "03" }, signal), null);
  assert.equal(await load(key, AbortSignal.abort()), null);
  assert.equal(calls, 0);
  assert.equal(await load(key, controller.signal), null);
  assert.equal(calls, 1);
});
