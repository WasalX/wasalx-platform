import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createWebChatPublisher } from "../services/connector-worker/dist/services/connector-worker/src/web-chat-publisher.js";
import { scopedId } from "../services/connector-worker/dist/packages/connectors/src/web-chat/session.js";
import {
  createWebChatAdapter,
  MessagingAdapterRegistry,
  ProviderError,
} from "../services/connector-worker/dist/packages/connectors/src/index.js";

const scope = { tenantId: randomUUID(), connectionId: randomUUID() };
const binding = {
  ...scope,
  revisionId: randomUUID(),
  connectionVersion: "2",
  signal: new AbortController().signal,
};
const recipient = { type: "EXTERNAL_ID", value: "verified:" + "a".repeat(64) };
const id = randomUUID();
const job = { id, lease: randomUUID(), attempts: 1 };
const source = { sourceRecordId: randomUUID(), sourceId: "inbound-id" };
const message = {
  id,
  externalId: id,
  conversationId: scopedId(scope, "conversation", recipient.value),
  provider: "web-chat",
  direction: "OUTBOUND",
  type: "TEXT",
  text: "مرحبا & hello",
  sender: { type: "EXTERNAL_ID", value: scope.connectionId },
  recipients: [recipient],
  sentAt: "2026-01-01T00:00:00.000Z",
  threadExternalId: undefined,
  commentId: undefined,
  replyToExternalId: undefined,
};
const delivery = {
  body: "<b>مرحبا &amp; hello</b>",
  content_type: "text/html",
  locked: true,
};
const receipt = { external_message_id: scopedId(scope, "reply", id) };

function fixture({
  transaction = "T",
  route = [delivery],
  stored = [receipt],
  signal = binding.signal,
} = {}) {
  const calls = [];
  const client = {
    getTransactionStatus: () => transaction,
    async query(sql, values) {
      calls.push({ sql, values });
      if (calls.length === 1) return { rows: route };
      if (stored instanceof Error) throw stored;
      return { rows: stored };
    },
  };
  const publish = createWebChatPublisher(
    { ...binding, signal },
    { client, job, route: source },
  );
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(
    createWebChatAdapter({
      ...scope,
      configuration: {
        allowedOrigins: ["https://chat.example"],
        allowAnonymous: false,
      },
      publish,
    }),
  );
  return { publish, calls, adapter: registry.require("web-chat", "WEB_CHAT") };
}

test("the registry returns only the scoped provider identity read back from storage", async () => {
  const { calls, adapter } = fixture();
  const result = await adapter.sendCanonicalMessage(message);
  assert.notEqual(result.externalId, message.id);
  assert.deepEqual(result, {
    ...message,
    externalId: receipt.external_message_id,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].values, [
    scope.tenantId,
    id,
    scope.connectionId,
    job.lease,
    job.attempts,
    message.conversationId,
    null,
    JSON.stringify([
      scope.tenantId,
      scope.connectionId,
      message.conversationId,
    ]),
  ]);
  assert.deepEqual(calls[1].values, [
    scope.tenantId,
    id,
    JSON.stringify([message.sender]),
    recipient.value,
    binding.revisionId,
    binding.connectionVersion,
    result.externalId,
    JSON.stringify([recipient]),
    message.text,
    source.sourceId,
    source.sourceRecordId,
  ]);
  for (const { sql } of calls) {
    assert.ok(!sql.includes(recipient.value));
    assert.ok(!sql.includes(message.text));
  }
});

test("the publisher rejects substituted requests before writing", async () => {
  for (const patch of [
    { tenantId: randomUUID() },
    { connectionId: randomUUID() },
  ]) {
    const { publish, calls } = fixture();
    await assert.rejects(
      publish({ ...scope, ...patch }, message),
      /unavailable/,
    );
    assert.equal(calls.length, 0);
  }
  for (const patch of [
    { id: source.sourceRecordId, externalId: source.sourceRecordId },
    { externalId: "forged" },
    { replyToExternalId: "other" },
    { conversationId: "unknown" },
    { recipients: [] },
    { type: "MEDIA" },
    { direction: "INBOUND" },
    { sender: recipient },
  ]) {
    const { publish, calls } = fixture();
    await assert.rejects(
      publish(scope, { ...message, ...patch }),
      /unavailable/,
    );
    assert.equal(calls.length, 0);
  }
  for (const option of [
    { transaction: "I" },
    { signal: AbortSignal.abort() },
    { route: [] },
    { route: [delivery, delivery] },
    { route: [{ ...delivery, body: "other" }] },
  ]) {
    const { adapter, calls } = fixture(option);
    await assert.rejects(adapter.sendCanonicalMessage(message), /unavailable/);
    assert.ok(calls.length < 2);
  }
});

test("lock contention is retryable and empty, ambiguous or failed writes cannot acknowledge", async () => {
  const busy = fixture({ route: [{ ...delivery, locked: false }] });
  await assert.rejects(
    busy.adapter.sendCanonicalMessage(message),
    (error) =>
      error instanceof ProviderError && error.retryable && error.outcomeKnown,
  );
  assert.equal(busy.calls.length, 1);
  for (const stored of [
    [],
    [receipt, receipt],
    [{ external_message_id: randomUUID() }],
    new Error("rollback"),
  ]) {
    const { adapter, calls } = fixture({ stored });
    await assert.rejects(
      adapter.sendCanonicalMessage(message),
      /unavailable|rollback/,
    );
    assert.equal(calls.length, 2);
  }
});
