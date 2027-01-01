import assert from "node:assert/strict";
import test from "node:test";
import { messagingProviderDescriptor } from "../packages/core/dist/messaging-providers.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { createUnifonicSmsAdapter } from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic-adapter.js";
import {
  unifonicProvider as provider,
  unifonicWebhookHeader,
} from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic.js";

const scope = { tenantId: "tenant-a", connectionId: "connection-a" };
const account = { ...scope, accountId: "account-a" };
const prefix = `secret://${scope.tenantId}/connections/${scope.connectionId}/unifonic/`;
const config = {
  ...account,
  sender: "+12025550101",
  senderId: "Example-AD",
  appSidRef: prefix + "app",
  webhookSecretRef: prefix + "dlr",
};
const recipient = "+12025550123";
const externalMessageId = "9223372036854775807";
const timestamp = "2026-01-25T09:00:00.000Z";
const outbound = {
  id: "outbox-1",
  provider,
  direction: "OUTBOUND",
  conversationId: "thread-1",
  externalId: "pending",
  sender: { type: "PHONE", value: config.sender },
  recipients: [{ type: "PHONE", value: "+1 (202) 555-0123" }],
  type: "TEXT",
  text: "م".repeat(670),
  sentAt: timestamp,
};
const accepted = {
  state: "SENT",
  status: 200,
  attempts: 1,
  body: JSON.stringify({
    success: true,
    errorCode: "ER-00",
    data: {
      MessageID: externalMessageId,
      Status: "Sent",
      Recipient: recipient.slice(1),
      SenderID: config.senderId,
    },
  }),
};
const webhookSecret = "synthetic-header-for-tests";
const headers = new Headers({ [unifonicWebhookHeader]: webhookSecret });
const report = {
  accountId: account.accountId,
  productName: "sms",
  eventName: "dlr",
  timeStamp: timestamp,
  body: {
    destinationAddress: recipient.slice(1),
    messageId: externalMessageId,
    finalStatus: "DELIVRD",
    correlationId: "untrusted",
    freeText: "sensitive",
  },
};
const raw = JSON.stringify(report);
const lookup = { ...account, provider, externalMessageId, recipient };
const stored = { ...lookup, messageId: outbound.id, status: "SENT" };
const invalid = { code: "UNIFONIC_INVALID_DLR", retryable: false };
const storage = { code: "SMS_STORAGE_UNAVAILABLE", retryable: true };

function adapter(deps = {}, binding = config) {
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(
    createUnifonicSmsAdapter(binding, {
      now: () => new Date(timestamp),
      resolveWebhookSecret: async (input) => ({ ...input, webhookSecret }),
      authorizeSend: async () => false,
      send: assert.fail,
      persistWebhook: assert.fail,
      ...deps,
    }),
  );
  return registry.require(provider, "SMS");
}

test("registration confines credential references to one account connection", () => {
  const registered = adapter();
  const { capabilities } = registered;
  assert.deepEqual(
    registered.capabilities,
    messagingProviderDescriptor({ provider: registered.provider }).capabilities,
  );
  assert.equal(capabilities.text, true);
  assert.equal(capabilities.deliveryReceipts, true);
  assert.equal(capabilities.readReceipts, false);
  assert.equal(capabilities.groups, false);
  assert.equal(capabilities.media, false);
  for (const change of [
    { tenantId: "other" },
    { connectionId: "other" },
    { sender: "local" },
    { senderId: "" },
    { accountId: "../" },
    { appSidRef: "plain" },
    { webhookSecretRef: config.appSidRef },
    { webhookSecretRef: prefix + "../other" },
    { appSidRef: prefix + "nested/key" },
    { webhookSecret },
  ])
    assert.throws(() => adapter({}, { ...config, ...change }), TypeError);
  for (const method of [
    "now",
    "resolveWebhookSecret",
    "persistWebhook",
    "send",
    "authorizeSend",
  ])
    assert.throws(() => adapter({ [method]: undefined }), TypeError);
});

test("authorize the exact form recipient on every attempt and send ten Arabic segments once", async () => {
  let allowed = true;
  const calls = [];
  const a = adapter({
    async authorizeSend(input) {
      calls.push(input);
      return allowed;
    },
    async send(input) {
      calls.push("send");
      assert.equal(input.tenantId, scope.tenantId);
      assert.equal(input.connectionId, scope.connectionId);
      assert.equal(input.accountId, account.accountId);
      assert.match(input.idempotencyKey, /^[a-f0-9]{64}$/u);
      assert.equal(input.retries, 0);
      assert.equal(input.appSidRef, config.appSidRef);
      assert.equal(input.webhookSecretRef, undefined);
      const form = new URLSearchParams(input.encodeBody("synthetic-sid"));
      assert.equal(form.get("Body"), outbound.text);
      assert.equal(form.get("SenderID"), config.senderId);
      assert.equal(form.get("Recipient"), recipient.slice(1));
      return accepted;
    },
  });
  assert.deepEqual(await a.sendCanonicalMessage(outbound), {
    ...outbound,
    externalId: externalMessageId,
  });
  allowed = false;
  await assert.rejects(a.sendCanonicalMessage(outbound), {
    code: "SMS_SEND_BLOCKED",
  });
  assert.deepEqual(calls, [
    { ...scope, recipient },
    "send",
    { ...scope, recipient },
  ]);
});

test("invalid routes and over-limit texts fail before authorization, unavailable suppression fails closed", async () => {
  let attempts = 0;
  const a = adapter({
    async authorizeSend() {
      attempts++;
      throw new Error("sensitive");
    },
  });
  for (const change of [
    { provider: "other" },
    { direction: "INBOUND" },
    { sender: { type: "PHONE", value: recipient } },
    { recipients: [...outbound.recipients, ...outbound.recipients] },
    { type: "MEDIA" },
    { replyToExternalId: "other" },
    { metadata: { smsOptOut: true } },
  ])
    await assert.rejects(a.sendCanonicalMessage({ ...outbound, ...change }), {
      code: "SMS_INVALID_MESSAGE",
    });
  await assert.rejects(
    a.sendCanonicalMessage({ ...outbound, text: outbound.text + "م" }),
    { code: "UNIFONIC_INVALID_REQUEST" },
  );
  assert.equal(attempts, 0);
  await assert.rejects(a.sendCanonicalMessage(outbound), {
    code: "SMS_AUTHORIZATION_UNAVAILABLE",
    message: "SMS authorization unavailable",
  });
  assert.equal(attempts, 1);
});

test("uncertain writes never request retries and keep a stable outbox key across attempts", async () => {
  const keys = [];
  const outcomes = [
    () => {
      throw new Error("sensitive");
    },
    () => ({ ...accepted, state: "OUTCOME_UNKNOWN" }),
    () => ({ ...accepted, attempts: 2 }),
    () => ({ ...accepted, body: "not json" }),
    () => ({ ...accepted, status: 503 }),
    () => ({
      ...accepted,
      body: JSON.stringify({ success: false, errorCode: "ER-04" }),
    }),
  ];
  const a = adapter({
    authorizeSend: async () => true,
    async send(input) {
      keys.push(input.idempotencyKey);
      return outcomes[keys.length - 1]();
    },
  });
  for (let index = 0; index < outcomes.length - 1; index++)
    await assert.rejects(a.sendCanonicalMessage(outbound), {
      code: "OUTCOME_UNKNOWN",
      retryable: false,
      outcomeKnown: false,
    });
  assert.equal(new Set(keys).size, 1);
  await assert.rejects(
    a.sendCanonicalMessage({ ...outbound, id: "outbox-2" }),
    {
      code: "UNIFONIC_REJECTED",
      retryable: false,
      outcomeKnown: true,
    },
  );
  assert.notEqual(keys.at(-1), keys[0]);
  assert.equal(keys.length, outcomes.length);
});

test("both entry points require authenticated, fresh raw DLRs, never inbound texts", async () => {
  let writes = 0;
  const a = adapter({
    async persistWebhook() {
      writes++;
      return false;
    },
  });
  for (const [body, supplied] of [
    [raw, new Headers()],
    [raw, new Headers({ [unifonicWebhookHeader]: "other" })],
    [report, headers],
    [raw.replace('"dlr"', '"mo"'), headers],
    [
      JSON.stringify({
        id: externalMessageId,
        sender: recipient,
        body: "STOP",
      }),
      headers,
    ],
    [raw.replace(account.accountId, "other"), headers],
    [raw.replace("09:00", "08:00"), headers],
  ]) {
    assert.equal(await a.verifyWebhook(body, supplied), false);
    await assert.rejects(a.normalizeWebhookEvents(body, supplied), invalid);
  }
  for (const field of [...Object.keys(account), "webhookSecretRef"]) {
    const other = adapter({
      resolveWebhookSecret: async (input) => ({
        ...input,
        webhookSecret,
        [field]: "other",
      }),
    });
    assert.equal(await other.verifyWebhook(raw, headers), false);
    await assert.rejects(other.normalizeWebhookEvents(raw, headers), invalid);
  }
  const unavailable = adapter({
    async resolveWebhookSecret() {
      throw new Error(webhookSecret);
    },
  });
  await assert.rejects(unavailable.verifyWebhook(raw, headers), {
    code: "SMS_KEY_UNAVAILABLE",
    message: "SMS webhook key unavailable",
  });
  assert.equal(writes, 0);
});

test("only a locked matching persisted delivery can supply the canonical message ID", async () => {
  for (const change of [
    ...Object.keys(lookup).map((field) => ({ [field]: "other" })),
    { messageId: "" },
    { messageId: " padded " },
    { status: "UNKNOWN" },
  ]) {
    const a = adapter({
      async persistWebhook(_, normalize) {
        normalize({ ...stored, ...change });
        return true;
      },
    });
    await assert.rejects(a.normalizeWebhookEvents(raw, headers), invalid);
  }
  for (const persistWebhook of [
    async () => true,
    async (_, normalize) => normalize(undefined),
    async (_, normalize) => {
      normalize(stored);
      throw new Error(webhookSecret);
    },
  ])
    await assert.rejects(
      adapter({ persistWebhook }).normalizeWebhookEvents(raw, headers),
      storage,
    );
});

test("read-only verification, rollback before send commit, atomic replay and terminal transition guards", async () => {
  let delivery;
  const claimed = new Set();
  const committed = [];
  const a = adapter({
    async persistWebhook({ dedupeKey, ...input }, normalize) {
      assert.deepEqual(input, lookup);
      assert.match(dedupeKey, /^[a-f0-9]{64}$/u);
      if (claimed.has(dedupeKey)) return false;
      const events = normalize(delivery);
      if (events.length) delivery.status = events[0].receipt.status;
      committed.push(...events);
      claimed.add(dedupeKey);
      return true;
    },
  });
  assert.equal(await a.verifyWebhook(raw, headers), true);
  assert.equal(claimed.size, 0);
  await assert.rejects(a.normalizeWebhookEvents(raw, headers), storage);
  assert.equal(claimed.size, 0);
  delivery = { ...stored };
  const results = await Promise.all([
    a.normalizeWebhookEvents(raw, headers),
    a.normalizeWebhookEvents(raw.replace("09:00:00", "09:00:01"), headers),
  ]);
  assert.deepEqual(results, [
    [
      {
        type: "RECEIPT",
        receipt: {
          messageId: outbound.id,
          provider,
          externalMessageId,
          status: "DELIVERED",
          receivedAt: timestamp,
        },
      },
    ],
    [],
  ]);
  assert.equal(claimed.size, 1);
  const failed = raw.replace("DELIVRD", "EXPIRED");
  assert.deepEqual(await a.normalizeWebhookEvents(failed, headers), []);
  assert.equal(claimed.size, 2);
  assert.deepEqual(committed, results[0]);
  assert.equal(delivery.status, "DELIVERED");
});

test("an authenticated carrier failure is terminal even if a later callback claims delivery", async () => {
  let status = "SENT";
  const a = adapter({
    async persistWebhook(_, normalize) {
      const events = normalize({ ...stored, status });
      if (events.length) status = events[0].receipt.status;
      return true;
    },
  });
  const failed = await a.normalizeWebhookEvents(
    raw.replace("DELIVRD", "UNDELIV"),
    headers,
  );
  assert.deepEqual(failed, [
    {
      type: "RECEIPT",
      receipt: {
        messageId: outbound.id,
        provider,
        externalMessageId,
        status: "FAILED",
        receivedAt: timestamp,
      },
    },
  ]);
  assert.deepEqual(await a.normalizeWebhookEvents(raw, headers), []);
  assert.equal(status, "FAILED");
});
