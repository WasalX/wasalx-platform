import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { messagingProviderDescriptor } from "../packages/core/dist/messaging-providers.js";
import { createVonageSmsAdapter } from "../services/connector-worker/dist/packages/connectors/src/sms/vonage-adapter.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  createVonageWebhookDecoder,
  decodeVonageSubmission,
  encodeVonageSms,
  normalizeVonageReceipt,
  vonageProvider,
} from "../services/connector-worker/dist/packages/connectors/src/sms/vonage.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
import { CanonicalReceiptSchema } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";

const customer = "+12025550123";
const sender = "+12025550124";
const apiSecret = "secret://fixture/sms";
const binding = {
  from: sender,
  apiKey: "abcd1234",
  signatureSecret: "synthetic-signing-key",
  signedWebhooks: "HMAC_SHA256",
  webhookPath: "/fixture/vonage",
};
const decode = createVonageWebhookDecoder(binding);
const headers = new Headers({
  "content-type": "application/json; charset=UTF-8",
});
const now = Date.UTC(2026, 0, 1);
const common = {
  "api-key": binding.apiKey,
  msisdn: customer.slice(1),
  to: sender.slice(1),
  timestamp: String(now / 1000),
  nonce: "fixture-1",
  "message-timestamp": "2026-01-01 00:00:00",
};
const inbound = {
  ...common,
  messageId: "MO-123",
  type: "unicode",
  text: 'Hi: "A&B=C" مرحبا',
  keyword: "HI",
};
const dlr = {
  ...common,
  messageId: "part-1",
  "err-code": "0",
  status: "delivered",
};

function signed(fields) {
  const input = Object.keys(fields)
    .sort()
    .map(
      (key) =>
        "&" + key + "=" + fields[key].replaceAll("&", "_").replaceAll("=", "_"),
    )
    .join("");
  const sig = createHmac("sha256", binding.signatureSecret)
    .update(input)
    .digest("hex");
  return { ...fields, sig };
}
function envelope(fields) {
  return {
    method: "POST",
    requestTarget: binding.webhookPath,
    rawBody: JSON.stringify(fields),
  };
}
function receive(fields) {
  return decode(envelope(signed(fields)), headers, now);
}

test("Vonage requests one Basic-auth form with unchanged text and no credential values", () => {
  const text = "تجربة & + = ".repeat(20);
  assert.equal(vonageProvider, customHttpPresets.vonageSms.identity.id);
  assert.deepEqual(
    encodeVonageSms(sender, "+1 (202) 555-0123", text, apiSecret),
    {
      preset: "vonageSms",
      url: "https://rest.nexmo.com/sms/json",
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      retries: 0,
      auth: {
        scheme: "BASIC",
        username: customHttpPresets.vonageSms.auth.key,
        password: apiSecret,
      },
      fields: {
        from: "12025550124",
        to: "12025550123",
        type: "unicode",
        text,
        "status-report-req": "true",
      },
    },
  );
  assert.equal(
    encodeVonageSms(sender, customer, "^€[]".repeat(100), apiSecret).fields
      .type,
    "text",
  );
  assert.equal(
    encodeVonageSms(sender, customer, "a".repeat(3200), apiSecret).fields.text
      .length,
    3200,
  );
});

test("encoding fails closed on unbound addresses, invalid text or raw credentials", () => {
  for (const args of [
    ["local", customer, "ok", apiSecret],
    [sender, "+123456", "ok", apiSecret],
    [sender, customer.slice(1), "ok", apiSecret],
    [sender, customer, "  ", apiSecret],
    [sender, customer, "a".repeat(3201), apiSecret],
    [sender, customer, "\ud800", apiSecret],
    [sender, customer, "ok", "synthetic-literal"],
    [sender, customer, "ok", customHttpPresets.vonageSms.auth.key],
  ])
    assert.throws(() => encodeVonageSms(...args), {
      code: "SMS_INVALID_MESSAGE",
      retryable: false,
    });
});

test("signed POST JSON preserves original Arabic and punctuation, timestamps and durable replay inputs", () => {
  // Fixed independent vector over '&api-key=...&text=Hi: "A_B_C" مرحبا&...'.
  const payload = envelope({
    ...inbound,
    sig: "9b8e58a17241aba2cd75e33c7cb255a9b491133475a307ad5e52aabfaae019dd",
  });
  const result = decode(
    { ...payload, rawBody: Buffer.from(payload.rawBody) },
    headers,
    now,
  );
  assert.deepEqual(result, {
    type: "MESSAGE",
    nonce: common.nonce,
    replayUntilMs: now + 300000,
    timestamp: "2026-01-01T00:00:00.000Z",
    externalId: inbound.messageId,
    from: customer,
    to: sender,
    text: inbound.text,
    optOut: "OTHER",
  });
  assert.deepEqual(decode(payload, headers, now), result);
  for (const text of [" إِلْغَاء الاشتراك ", " stop "])
    assert.equal(receive({ ...inbound, text }).optOut, "OPT_OUT");
  const custom = createVonageWebhookDecoder({
    ...binding,
    additionalOptOutKeywords: ["Pause"],
  });
  assert.equal(
    custom(
      envelope(signed({ ...inbound, type: "text", text: "PAUSE" })),
      headers,
      now,
    ).optOut,
    "OPT_OUT",
  );
});

test("unsigned, incorrectly scoped, ambiguous, unsupported or stale SMS are refused", () => {
  for (const overrides of [
    { signedWebhooks: undefined },
    { signedWebhooks: "MD5" },
    { signatureSecret: " " },
    { apiKey: "" },
    { from: "invalid" },
    { webhookPath: "/foo?x=1" },
  ])
    assert.throws(
      () => createVonageWebhookDecoder({ ...binding, ...overrides }),
      /Invalid Vonage SMS binding/u,
    );

  const message = signed(inbound);
  const valid = envelope(message);
  for (const payload of [
    envelope(inbound),
    envelope({ ...message, text: "STOP" }),
    envelope({ ...message, sig: "00" }),
    envelope({ ...message, sig: "0".repeat(64) }),
    { ...valid, method: "GET" },
    { ...valid, requestTarget: valid.requestTarget + "?to=other" },
    { ...valid, rawBody: '{"te\\u0078t":"first",' + valid.rawBody.slice(1) },
    { ...valid, rawBody: " ".repeat(262145) + valid.rawBody },
    { ...valid, rawBody: Buffer.from([0xff]) },
    { ...valid, rawBody: message },
  ])
    assert.equal(decode(payload, headers, now), undefined);

  for (const overrides of [
    { "api-key": "abcd4321" },
    { to: customer.slice(1) },
    { msisdn: "00123" },
    { messageId: "" },
    { nonce: "" },
    { timestamp: String(now) },
    { timestamp: "NaN" },
    { type: "binary" },
    { text: "" },
    { concat: "true", "concat-part": "1" },
    { status: "delivered" },
    { "err-code": "0" },
    { data: "unexpected" },
  ])
    assert.equal(receive({ ...inbound, ...overrides }), undefined);
  for (const instant of [NaN, now + 300001, now - 300001])
    assert.equal(decode(valid, headers, instant), undefined);
  assert.equal(decode(valid, new Headers(), now), undefined);
  assert.equal(
    decode(
      valid,
      new Headers({
        ...Object.fromEntries(headers),
        "content-encoding": "gzip",
      }),
      now,
    ),
    undefined,
  );
  const wrongKey = createVonageWebhookDecoder({
    ...binding,
    signatureSecret: "other-fixture",
  });
  assert.equal(wrongKey(valid, headers, now), undefined);
});

const accepted = (id) => ({
  "message-id": id,
  to: customer.slice(1),
  status: "0",
});
const failure = { status: "9", "error-text": "sensitive provider echo" };
function result(...messages) {
  return {
    attempts: 1,
    state: "SENT",
    status: 200,
    body: { "message-count": String(messages.length), messages },
  };
}
const first = accepted("part-1");
const second = accepted("part-2");
const submission = decodeVonageSubmission(customer, result(first, second));

test("a successful HTTP response may queue, partially accept, or reject the SMS", () => {
  assert.deepEqual(submission, {
    recipient: customer,
    outcome: "ACCEPTED",
    partIds: ["part-1", "part-2"],
    errorCodes: [],
    retryable: false,
  });
  assert.deepEqual(decodeVonageSubmission(customer, result(failure, second)), {
    recipient: customer,
    outcome: "PARTIAL",
    partIds: ["part-2"],
    errorCodes: ["9"],
    retryable: false,
  });
  assert.deepEqual(decodeVonageSubmission(customer, result(failure)), {
    recipient: customer,
    outcome: "REJECTED",
    partIds: [],
    errorCodes: ["9"],
    retryable: false,
  });
});

test("ambiguous submissions retain provable IDs and never invite another send", () => {
  for (const response of [
    result(first, first),
    result(first, { ...second, to: sender.slice(1) }),
    result(first, { status: "0" }),
    result(first, { ...second, status: 0 }),
    result(first, { ...second, status: "4" }),
    { ...result(first), status: 502 },
    { ...result(first), attempts: 2 },
    { ...result(first), state: "OUTCOME_UNKNOWN" },
    { ...result(first), body: { messages: [first] } },
    result({ ...first, "error-text": "conflicting outcome" }),
    { ...result(first), body: { "message-count": "2", messages: [first] } },
  ]) {
    const decoded = decodeVonageSubmission(customer, response);
    assert.equal(decoded.outcome, "UNKNOWN");
    assert.equal(decoded.retryable, false);
    assert.deepEqual(decoded.partIds, ["part-1"]);
  }
  for (const body of [undefined, {}, "untrusted", result().body])
    assert.equal(
      decodeVonageSubmission(customer, { ...result(), body }).outcome,
      "UNKNOWN",
    );
});

const stored = {
  messageId: "internal-1",
  sender,
  submission,
  deliveredPartIds: [],
  failed: false,
};
test("a single signed part, duplicates and nonterminal callbacks cannot mark a multipart SMS delivered", () => {
  const part = receive(dlr);
  assert.equal(part.type, "PART_RECEIPT");
  assert.equal(normalizeVonageReceipt(part, stored), undefined);
  for (const status of ["accepted", "buffered", "unknown"])
    assert.equal(
      normalizeVonageReceipt(receive({ ...dlr, status }), stored),
      undefined,
    );
  for (const overrides of [
    { sender: "+12025550129", deliveredPartIds: ["part-2"] },
    { deliveredPartIds: ["part-1"] },
    { deliveredPartIds: ["part-2"], failed: true },
    { submission: decodeVonageSubmission(customer, result(first, failure)) },
    { submission: decodeVonageSubmission(customer, result(first, first)) },
  ])
    assert.equal(
      normalizeVonageReceipt(part, { ...stored, ...overrides }),
      undefined,
    );
  const final = normalizeVonageReceipt(part, {
    ...stored,
    deliveredPartIds: ["part-2"],
  });
  assert.deepEqual(CanonicalReceiptSchema.parse(final), {
    messageId: stored.messageId,
    externalMessageId: "part-1",
    provider: vonageProvider,
    status: "DELIVERED",
    receivedAt: "2026-01-01T00:00:00.000Z",
  });
});

test("failure on any part is terminal and receipts bind the provisioned address, account, customer and ID", () => {
  for (const status of ["expired", "failed", "rejected"]) {
    const event = receive({
      ...dlr,
      messageId: "part-2",
      status,
      "err-code": "4",
    });
    assert.deepEqual(normalizeVonageReceipt(event, stored), {
      messageId: stored.messageId,
      externalMessageId: "part-1",
      provider: vonageProvider,
      status: "FAILED",
      errorCode: "4",
      receivedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(
      normalizeVonageReceipt(event, {
        ...stored,
        deliveredPartIds: submission.partIds,
      }),
      undefined,
    );
  }
  for (const overrides of [
    { msisdn: "12025550129" },
    { messageId: "part-other" },
  ])
    assert.equal(
      normalizeVonageReceipt(
        receive({ ...dlr, status: "failed", ...overrides }),
        stored,
      ),
      undefined,
    );
  for (const overrides of [
    { "api-key": "abcd4321" },
    { to: customer.slice(1) },
    { text: "STOP" },
    { "err-code": "2" },
    { status: "read" },
    { status: "DELIVERED" },
  ])
    assert.equal(receive({ ...dlr, ...overrides }), undefined);
});

const scope = { tenantId: "tenant-a", connectionId: "sms-a" };
function config({ tenantId, connectionId }) {
  const prefix = `secret://${tenantId}/connections/${connectionId}/vonage/`;
  return {
    tenantId,
    connectionId,
    sender,
    signedWebhooks: binding.signedWebhooks,
    webhookPath: binding.webhookPath,
    apiKeyRef: prefix + "key",
    apiSecretRef: prefix + "password",
    signatureSecretRef: prefix + "signature",
  };
}
const outbound = {
  id: stored.messageId,
  conversationId: "conversation",
  provider: vonageProvider,
  direction: "OUTBOUND",
  externalId: "pending",
  sender: { type: "PHONE", value: sender },
  recipients: [{ type: "PHONE", value: customer }],
  sentAt: new Date(now).toISOString(),
  type: "TEXT",
  text: "مرحبا ".repeat(20),
};
const resolve = async (input) => ({
  ...input,
  apiKey: binding.apiKey,
  signatureSecret: binding.signatureSecret,
});
function adapter(deps = {}, options = {}) {
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(
    createVonageSmsAdapter(
      { ...config(scope), ...options },
      {
        now: () => new Date(now),
        resolveSigningKey: resolve,
        authorizeSend: async () => false,
        send: assert.fail,
        persistWebhook: assert.fail,
        recordSubmission: assert.fail,
        ...deps,
      },
    ),
  );
  return registry.require(vonageProvider, "SMS");
}
const webhook = (fields) => [envelope(signed(fields)), headers];

test("registry binds Vonage signing and Basic credentials to one connection", async () => {
  const a = adapter();
  assert.deepEqual(
    a.capabilities,
    messagingProviderDescriptor({ provider: a.provider }).capabilities,
  );
  assert.equal(a.capabilities.text, true);
  assert.equal(a.capabilities.deliveryReceipts, true);
  assert.equal(a.capabilities.media, false);
  for (const change of [
    { sender: "local" },
    { tenantId: "other" },
    { connectionId: "other" },
    { apiSecretRef: apiSecret },
    { signatureSecretRef: config(scope).apiKeyRef },
    { apiKeyRef: config(scope).apiKeyRef + "/../other" },
    { apiSecretRef: "raw" },
    { signatureSecret: "raw" },
    { signedWebhooks: "MD5" },
    { additionalOptOutKeywords: [" "] },
  ])
    assert.throws(() => adapter({}, change), TypeError);
  for (const method of [
    "persistWebhook",
    "resolveSigningKey",
    "recordSubmission",
    "authorizeSend",
    "send",
    "now",
  ])
    assert.throws(() => adapter({ [method]: undefined }), TypeError);

  const valid = webhook(inbound);
  const invalid = { code: "VONAGE_INVALID_WEBHOOK" };
  for (const change of [
    { tenantId: "other" },
    { connectionId: "other" },
    { sender: customer },
    { signatureSecretRef: apiSecret },
    { apiKeyRef: apiSecret },
    { apiKey: "abcd9999" },
    { signatureSecret: "other" },
  ]) {
    const other = adapter({
      resolveSigningKey: async (input) => ({
        ...(await resolve(input)),
        ...change,
      }),
    });
    assert.equal(await other.verifyWebhook(...valid), false);
    await assert.rejects(other.normalizeWebhookEvents(...valid), invalid);
  }
  for (const change of [
    { to: customer.slice(1) },
    { "api-key": "abcd9999" },
    { timestamp: String(now / 1000 - 301) },
  ]) {
    const args = webhook({ ...inbound, ...change });
    assert.equal(await a.verifyWebhook(...args), false);
    await assert.rejects(a.normalizeWebhookEvents(...args), invalid);
  }
  const unavailable = adapter({
    resolveSigningKey: async () => {
      throw new Error(binding.signatureSecret);
    },
  });
  await assert.rejects(unavailable.verifyWebhook(...valid), {
    code: "SMS_KEY_UNAVAILABLE",
    message: "SMS signing key unavailable",
  });
});

test("probes are read-only and atomic STOP storage rolls back for retry, deduping by tenant and connection", async () => {
  const committed = new Map();
  let rollback = true;
  const persistWebhook = async (
    { tenantId, connectionId, event },
    normalize,
  ) => {
    const key = [tenantId, connectionId, event.nonce].join("/");
    if (committed.has(key)) return false;
    const events = normalize();
    if (rollback) throw new Error(binding.signatureSecret);
    committed.set(key, { events, until: event.replayUntilMs });
    return true;
  };
  const a = adapter({ persistWebhook });
  const text = " إِلْغَاء الاشتراك ";
  const args = webhook({ ...inbound, text });
  assert.equal(await a.verifyWebhook(...args), true);
  assert.equal(await a.verifyWebhook(...args), true);
  assert.equal(committed.size, 0);
  await assert.rejects(a.normalizeWebhookEvents(...args), {
    code: "SMS_STORAGE_UNAVAILABLE",
    retryable: true,
    message: "SMS webhook storage unavailable",
  });
  rollback = false;
  const expected = [
    {
      type: "MESSAGE",
      message: {
        id: inbound.messageId,
        externalId: inbound.messageId,
        conversationId: customer,
        provider: vonageProvider,
        direction: "INBOUND",
        type: "TEXT",
        text,
        sender: { type: "PHONE", value: customer },
        recipients: [{ type: "PHONE", value: sender }],
        sentAt: outbound.sentAt,
        metadata: { smsOptOut: true, smsProviderHandled: false },
      },
    },
  ];
  const receiveOnce = () => a.normalizeWebhookEvents(...args);
  assert.deepEqual(await Promise.all([receiveOnce(), receiveOnce()]), [
    expected,
    [],
  ]);
  assert.deepEqual(committed.get("tenant-a/sms-a/fixture-1"), {
    events: expected,
    until: now + 300000,
  });
  for (const change of [{ tenantId: "tenant-b" }, { connectionId: "sms-b" }]) {
    const other = adapter({ persistWebhook }, config({ ...scope, ...change }));
    assert.deepEqual(await other.normalizeWebhookEvents(...args), expected);
  }
  assert.equal(committed.size, 3);
});

test("shared guard rejects invalid SMS before suppression and rechecks on every attempt", async () => {
  const calls = [];
  let allowed = true;
  const a = adapter({
    authorizeSend: async (input) => {
      calls.push(input);
      return allowed;
    },
    send: async (input) => {
      calls.push(input);
      return result(first, second);
    },
    recordSubmission: async (input) => {
      calls.push(input);
    },
  });
  for (const change of [
    { sender: outbound.recipients[0] },
    { direction: "INBOUND" },
    { recipients: [...outbound.recipients, outbound.sender] },
    { recipients: [{ type: "PHONE", value: "local" }] },
    { provider: "other" },
    { metadata: { smsOptOut: true } },
    { metadata: { smsProviderHandled: true } },
    { text: "x".repeat(3201) },
  ])
    await assert.rejects(a.sendCanonicalMessage({ ...outbound, ...change }), {
      code: "SMS_INVALID_MESSAGE",
    });
  assert.deepEqual(calls, []);
  assert.deepEqual(await a.sendCanonicalMessage(outbound), {
    ...outbound,
    externalId: "part-1",
  });
  for (allowed of [false, "true", undefined])
    await assert.rejects(a.sendCanonicalMessage(outbound), {
      code: "SMS_SEND_BLOCKED",
    });
  const gate = { ...scope, recipient: customer };
  const { idempotencyKey } = calls[1];
  assert.match(idempotencyKey, /^[a-f0-9]{64}$/u);
  const { apiKeyRef, apiSecretRef } = config(scope);
  assert.deepEqual(calls[1].auth, {
    scheme: "BASIC",
    username: apiKeyRef,
    password: apiSecretRef,
  });
  assert.equal(calls[1].retries, 0);
  assert.deepEqual(calls, [
    gate,
    {
      ...scope,
      idempotencyKey,
      ...encodeVonageSms(
        sender,
        customer,
        outbound.text,
        apiSecretRef,
        apiKeyRef,
      ),
    },
    { ...scope, messageId: outbound.id, sender, submission },
    gate,
    gate,
    gate,
  ]);
  const unavailable = adapter({
    authorizeSend: async () => {
      throw new Error(binding.signatureSecret);
    },
  });
  await assert.rejects(unavailable.sendCanonicalMessage(outbound), {
    code: "SMS_AUTHORIZATION_UNAVAILABLE",
    retryable: false,
  });
});

test("uncertain or partial sends retain every provable ID for reconciliation and never retry", async () => {
  for (const [response, outcome, ids] of [
    [result(failure), "REJECTED", []],
    [result(first, failure, second), "PARTIAL", submission.partIds],
    [{ ...result(first, second), attempts: 2 }, "UNKNOWN", submission.partIds],
    [
      { ...result(first, second), state: "OUTCOME_UNKNOWN" },
      "UNKNOWN",
      submission.partIds,
    ],
    [
      { ...result(first, second), status: undefined },
      "UNKNOWN",
      submission.partIds,
    ],
    [result(first, { ...second, to: sender.slice(1) }), "UNKNOWN", ["part-1"]],
    [null, "UNKNOWN", []],
  ]) {
    let attempts = 0;
    const writes = [];
    const a = adapter({
      authorizeSend: async () => true,
      send: async () => {
        attempts++;
        if (!response) throw new Error(binding.signatureSecret);
        return response;
      },
      recordSubmission: async (input) => {
        writes.push(input);
      },
    });
    const rejected = outcome === "REJECTED";
    await assert.rejects(a.sendCanonicalMessage(outbound), {
      code: rejected ? "VONAGE_REJECTED" : "OUTCOME_UNKNOWN",
      message: rejected
        ? "Vonage rejected SMS"
        : "SMS delivery outcome unknown",
      outcomeKnown: rejected,
      retryable: false,
    });
    assert.equal(attempts, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].submission.outcome, outcome);
    assert.deepEqual(writes[0].submission.partIds, ids);
    assert.equal(JSON.stringify(writes).includes(failure["error-text"]), false);
  }
  const lost = adapter({
    authorizeSend: async () => true,
    send: async () => result(first),
    recordSubmission: async () => {
      throw new Error(binding.signatureSecret);
    },
  });
  await assert.rejects(lost.sendCanonicalMessage(outbound), {
    code: "OUTCOME_UNKNOWN",
    outcomeKnown: false,
    retryable: false,
  });
});

test("locked receipt transitions bind scope, sender, recipient and part before aggregating out of order", async () => {
  let delivery;
  const seen = new Set();
  const a = adapter({
    persistWebhook: async ({ event }, normalize) => {
      if (seen.has(event.nonce)) return false;
      const events = normalize(delivery);
      if (event.status === "delivered")
        delivery.deliveredPartIds = [
          ...delivery.deliveredPartIds,
          event.externalId,
        ];
      if (events[0]?.receipt.status === "FAILED") delivery.failed = true;
      seen.add(event.nonce);
      return true;
    },
  });
  const receipt = (nonce, change = {}) =>
    a.normalizeWebhookEvents(...webhook({ ...dlr, nonce, ...change }));
  const invalid = { code: "VONAGE_INVALID_WEBHOOK" };
  await assert.rejects(receipt("a"), {
    code: "SMS_STORAGE_UNAVAILABLE",
    retryable: true,
  });
  for (const change of [
    { submission: { ...submission, partIds: ["part-1", "part-1"] } },
    { deliveredPartIds: ["other"] },
    { tenantId: "unbound" },
    { connectionId: "unbound" },
    { sender: customer },
    { messageId: " " },
  ]) {
    delivery = { ...scope, ...stored, ...change };
    await assert.rejects(receipt("a"), invalid);
  }
  delivery = { ...scope, ...stored };
  for (const change of [{ msisdn: sender.slice(1) }, { messageId: "unknown" }])
    await assert.rejects(receipt("a", change), invalid);
  assert.equal(seen.size, 0);
  const part2 = { messageId: "part-2" };
  assert.deepEqual(await receipt("a", part2), []);
  assert.deepEqual(await receipt("a", part2), []);
  assert.deepEqual(await receipt("b", part2), []);
  assert.deepEqual(await receipt("c", { status: "buffered" }), []);
  const terminal = {
    messageId: outbound.id,
    provider: vonageProvider,
    externalMessageId: "part-1",
    receivedAt: outbound.sentAt,
  };
  assert.deepEqual(await receipt("d"), [
    { type: "RECEIPT", receipt: { ...terminal, status: "DELIVERED" } },
  ]);
  assert.deepEqual(await receipt("e", { status: "failed" }), []);
  delivery = { ...scope, ...stored };
  assert.deepEqual(
    await receipt("f", { ...part2, status: "failed", "err-code": "4" }),
    [
      {
        type: "RECEIPT",
        receipt: { ...terminal, status: "FAILED", errorCode: "4" },
      },
    ],
  );
  assert.deepEqual(await receipt("g"), []);
  assert.deepEqual(await receipt("h", part2), []);
  delivery = {
    ...scope,
    ...stored,
    submission: decodeVonageSubmission(customer, result(first, failure)),
  };
  assert.deepEqual(await receipt("i"), []);
});
