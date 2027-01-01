import assert from "node:assert/strict";
import test from "node:test";
import {
  recordSmsOptOut,
  smsSendingAllowed,
} from "../services/connector-worker/dist/services/connector-worker/src/sms-suppression.js";

const tenant = "00000000-0000-4000-8000-000000000001";
const phone = "+12025550124";

test("SMS dispatch requires one explicit permission in a live transaction", async () => {
  for (const rows of [
    [],
    [{}],
    [{ allowed: null }],
    [{ allowed: false }],
    [{ allowed: "true" }],
    [{ allowed: true }, { allowed: true }],
    [{ allowed: true }],
  ]) {
    const client = {
      getTransactionStatus: () => "T",
      query: async (_sql, values) => {
        assert.deepEqual(values, [tenant, phone]);
        return { rows };
      },
    };
    assert.equal(
      await smsSendingAllowed(client, tenant, phone),
      rows.length === 1 && rows[0].allowed === true,
    );
  }
  for (const status of ["I", "E", null]) {
    const client = { getTransactionStatus: () => status };
    assert.equal(await smsSendingAllowed(client, tenant, phone), false);
    await assert.rejects(recordSmsOptOut(client, {}), /Invalid SMS opt-out/u);
  }
});

test("SMS suppression storage failures abort both dispatch and inbound acknowledgement", async () => {
  const failure = new Error("Database unavailable");
  const client = {
    getTransactionStatus: () => "T",
    query: async () => {
      throw failure;
    },
  };
  await assert.rejects(smsSendingAllowed(client, tenant, phone), failure);
  await assert.rejects(
    recordSmsOptOut(client, {
      tenantId: tenant,
      connectionId: "00000000-0000-4000-8000-000000000002",
      recipient: phone,
      verifiedOptOut: true,
      observedAt: new Date("2026-02-01T12:00:00Z"),
      requestId: "00000000-0000-4000-8000-000000000003",
    }),
    failure,
  );
});
