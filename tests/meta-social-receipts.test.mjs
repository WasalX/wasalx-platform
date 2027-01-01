import { deepEqual, equal, notEqual, rejects } from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { reconcileMetaSocialReceipts as reconcile } from "../services/connector-worker/dist/services/connector-worker/src/meta-social-receipts.js";
import { signedReceipts, when, peer } from "./meta-social-receipt-fixture.mjs";

const route = {
  tenantId: randomUUID(),
  connectionId: randomUUID(),
  revisionId: randomUUID(),
  routeId: randomUUID(),
  connectionVersion: "2",
  routeVersion: "1",
  provider: "messenger",
  channelType: "MESSENGER",
  accountId: "123",
};
const ig = { ...route, provider: "instagram", channelType: "INSTAGRAM" };
const read = { read: { mid: "m.1" } };
const delivery = { delivery: { mids: ["m.1", "m.2"], watermark: when / 1000 } };
const denied = /Meta receipt scope unavailable/u;

test("signed Meta receipts keep the peer scope and only send provider IDs and bounded facts to reconciliation", async () => {
  const events = await signedReceipts(route, [delivery, read]);
  const [first, , mark, last] = events;
  const [other] = await signedReceipts(route, [
    { ...read, sender: { id: "789" } },
  ]);
  equal(first.receipt.externalMessageId, last.receipt.externalMessageId);
  notEqual(other.receipt.messageId, last.receipt.messageId);
  equal(mark.metadata.watermark, when);
  const calls = [];
  const client = {
    getTransactionStatus: () => "T",
    async query(_sql, values) {
      calls.push(values);
      return {
        rows: [{ admitted: true, channel_type_id: "channel" }],
        rowCount: 2,
      };
    },
  };
  deepEqual(await reconcile(client, route, events), { inserted: 2 });
  equal(calls.length, 4);
  const shared = {
    peer: createHash("sha256").update(peer).digest("hex"),
    at: new Date(when).toISOString(),
  };
  deepEqual(JSON.parse(calls.at(-1)[0]), [
    { ...shared, id: "m.1", status: "DELIVERED" },
    { ...shared, id: "m.2", status: "DELIVERED" },
    { ...shared, id: null, status: "DELIVERED" },
    { ...shared, id: "m.1", status: "READ" },
  ]);
  const receipts = await signedReceipts(ig, [read]);
  await reconcile(client, ig, receipts);
  equal(JSON.parse(calls.at(-1)[0])[0].id, "m.1");
});

test("invalid signatures and ambiguous or malformed receipt rows fail at normalization", async () => {
  await rejects(signedReceipts(route, [read], "different"), {
    code: "META_SIGNATURE",
  });
  for (const row of [
    { ...read, ...delivery },
    { ...read, message: { mid: "other" } },
    { ...read, recipient: { id: "999" } },
    { read: { watermark: when + 1 } },
    { read: { watermark: 42 } },
    { ...read, timestamp: 12000000000 },
    { read: {} },
  ])
    await rejects(signedReceipts(route, [row]), { code: "META_PAYLOAD" });
  await rejects(signedReceipts(ig, [delivery]), { code: "META_PAYLOAD" });
});

test("mixed scope or mutated receipt batches fail before any SQL", async () => {
  const [event, mark] = await signedReceipts(route, [
    read,
    { read: { watermark: when } },
  ]);
  const client = { getTransactionStatus: () => "T" };
  const change = (patch) => ({
    ...event,
    receipt: { ...event.receipt, ...patch },
  });
  const alter = (patch) => ({
    ...mark,
    metadata: { ...mark.metadata, ...patch },
  });
  for (const bad of [
    change({ externalMessageId: "other" }),
    change({ messageId: "legacy" }),
    change({ status: "SENT" }),
    change({ status: "DELIVERED" }),
    change({ receivedAt: new Date(when + 1).toISOString() }),
    change({ provider: "instagram" }),
    change({ errorCode: "bad" }),
    alter({ peerId: "789" }),
    alter({ accountId: "789" }),
    alter({ provider: "instagram" }),
    alter({ status: "FAILED" }),
    alter({ watermark: when - 1 }),
    alter({ payload: "unexpected" }),
    { ...mark, eventType: "MESSAGE_DELETED" },
  ])
    await rejects(reconcile(client, route, [event, bad]), denied);
  for (const fields of [
    { connectionId: randomUUID() },
    { tenantId: randomUUID() },
    { channelType: "INSTAGRAM" },
    { accountId: "789" },
    { routeVersion: "0" },
    { revisionId: undefined },
  ]) {
    for (const item of [event, mark])
      await rejects(reconcile(client, { ...route, ...fields }, [item]), denied);
  }
  await rejects(
    reconcile({ getTransactionStatus: () => "I" }, route, [event]),
    denied,
  );
});
