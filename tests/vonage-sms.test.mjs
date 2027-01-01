import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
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
