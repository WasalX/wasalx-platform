import assert from "node:assert/strict";
import test from "node:test";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
import {
  decodeUnifonicDlr,
  prepareUnifonicSms,
  unifonicProvider,
  unifonicWebhookHeader,
} from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic.js";

const preset = customHttpPresets.unifonicSms;
const sendBinding = {
  senderId: "Example-AD",
  appSidRef: "secret://sms/app-id",
};
const appSid = "synthetic+sid&x=y%23";
const input = {
  from: sendBinding.senderId,
  to: "+12025550123",
  text: "أهلاً + &=%\nHello",
};
const externalId = "9223372036854775807";
const data = {
  MessageID: externalId,
  Status: "Sent",
  Recipient: "12025550123",
};
const success = { success: true, errorCode: "ER-00", data };
const rejection = {
  success: false,
  errorCode: "ER-04",
  message: "private response",
  data: {},
};

test("single-send uses the preset identity and confines AppSid and text to the UTF-8 form", () => {
  assert.equal(unifonicProvider, preset.identity.id);
  const { request, recipient } = prepareUnifonicSms(sendBinding, {
    ...input,
    to: "+1 (202) 555-0123",
  });
  assert.equal(recipient, input.to);
  assert.equal(request.url, "https://el.cloud.unifonic.com/rest/SMS/messages");
  assert.equal(request.method, "POST");
  assert.equal(request.retries, 0);
  assert.equal(request.preset, "unifonicSms");
  assert.equal(request.appSidRef, sendBinding.appSidRef);
  assert.ok(!JSON.stringify(request).includes(appSid));
  assert.equal(request.redirect, "error");
  assert.deepEqual(request.headers, {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
  });
  assert.deepEqual(
    [...new URLSearchParams(request.encodeBody(appSid))],
    [
      ["AppSid", appSid],
      ["SenderID", sendBinding.senderId],
      ["Recipient", "12025550123"],
      ["Body", input.text],
      ["responseType", "JSON"],
      ["async", "false"],
    ],
  );
});

test("binding rejects sender substitution, unresolved credentials and multi-recipient sends", () => {
  for (const appSidRef of ["", appSid, "secret://", null])
    assert.throws(
      () => prepareUnifonicSms({ ...sendBinding, appSidRef }, input),
      { code: "UNIFONIC_INVALID_REQUEST" },
    );
  const { request } = prepareUnifonicSms(sendBinding, input);
  for (const appSid of ["", "secret://provider/token", "a\nb", null])
    assert.throws(() => request.encodeBody(appSid), {
      code: "UNIFONIC_INVALID_CREDENTIAL",
    });
  for (const senderId of ["", "A".repeat(12), "A\nB", "A,B", " A"])
    assert.throws(
      () =>
        prepareUnifonicSms(
          { ...sendBinding, senderId },
          { ...input, from: senderId },
        ),
      { code: "UNIFONIC_INVALID_REQUEST" },
    );
  for (const overrides of [
    { from: "Other" },
    { to: "12025550123" },
    { to: "+12025550123,+12025550124" },
    { to: "0012025550123" },
    { text: "   " },
    { text: null },
  ])
    assert.throws(
      () => prepareUnifonicSms(sendBinding, { ...input, ...overrides }),
      { code: "UNIFONIC_INVALID_REQUEST" },
    );
});

test("the ten-part cap uses Arabic UCS-2 units, GSM escapes and indivisible pairs", () => {
  for (const [symbol, limit] of [
    ["س", 670],
    ["A", 1530],
    ["^", 760],
    ["🙂", 330],
  ]) {
    const text = symbol.repeat(limit);
    const { request } = prepareUnifonicSms(sendBinding, { ...input, text });
    assert.equal(
      new URLSearchParams(request.encodeBody(appSid)).get("Body"),
      text,
    );
    assert.throws(
      () => prepareUnifonicSms(sendBinding, { ...input, text: text + symbol }),
      { code: "UNIFONIC_INVALID_REQUEST" },
    );
  }
  assert.throws(
    () => prepareUnifonicSms(sendBinding, { ...input, text: "\ud800" }),
    { code: "UNIFONIC_INVALID_REQUEST" },
  );
});

const { decode: decodeResult } = prepareUnifonicSms(sendBinding, input);
const decode = (status, body) =>
  decodeResult({
    status,
    body,
    state: status === 200 ? "SENT" : "FAILED",
    attempts: 1,
  });

test("both documented success variants preserve string and numeric IDs exactly", () => {
  assert.equal(decode(200, JSON.stringify(success)), externalId);
  const queued = {
    ...success,
    success: "true",
    data: { ...data, Status: "Queued", SenderID: sendBinding.senderId },
  };
  assert.equal(
    decode(
      200,
      JSON.stringify(queued).replace(JSON.stringify(externalId), externalId),
    ),
    externalId,
  );
});

test("only explicit rejection is a known failure; ambiguous submissions never invite a retry", () => {
  for (const status of [200, 400])
    assert.throws(() => decode(status, JSON.stringify(rejection)), {
      message: "Unifonic rejected SMS",
      code: "UNIFONIC_REJECTED",
      retryable: false,
      outcomeKnown: true,
    });
  const unknown = {
    message: "Unconfirmed Unifonic SMS submission",
    code: "OUTCOME_UNKNOWN",
    retryable: false,
    outcomeKnown: false,
  };
  for (const overrides of [
    { attempts: 2 },
    { state: "OUTCOME_UNKNOWN" },
    { state: "FAILED" },
    { body: success },
    { status: undefined },
  ])
    assert.throws(
      () =>
        decodeResult({
          status: 200,
          attempts: 1,
          state: "SENT",
          body: JSON.stringify(success),
          ...overrides,
        }),
      unknown,
    );
  for (const status of [202, 301, 400, 408, 409, 500, 599])
    assert.throws(() => decode(status, JSON.stringify(success)), unknown);
  for (const status of [408, 409, 425, 500])
    assert.throws(() => decode(status, JSON.stringify(rejection)), unknown);
  for (const raw of [
    "",
    "not-json-private",
    JSON.stringify(success).padEnd(preset.outbound.maxResponseBytes + 1),
    JSON.stringify({ ...success, success: "1" }),
    JSON.stringify({ ...success, success: false }),
    JSON.stringify({ ...success, errorCode: "ER-04" }),
    JSON.stringify({ ...success, errorCode: undefined }),
    JSON.stringify({ ...rejection, data }),
    ...["1e6", "-1", "5.0"].map((id) =>
      JSON.stringify(success).replace(JSON.stringify(externalId), id),
    ),
  ])
    assert.throws(() => decode(200, raw), unknown);
  for (const override of [
    { Recipient: undefined },
    { Recipient: "12025550124" },
    { Recipient: "+12025550123" },
    { SenderID: "Other" },
    { Status: undefined },
    { Status: "Failed" },
    { Status: "Rejected" },
    { Status: "Unknown" },
    ...[0, null, undefined, "", "0", "01", "123x", "1".repeat(65)].map(
      (MessageID) => ({ MessageID }),
    ),
  ])
    assert.throws(
      () =>
        decode(
          200,
          JSON.stringify({ ...success, data: { ...data, ...override } }),
        ),
      unknown,
    );
});

const binding = {
  accountId: "example-account",
  webhookSecret: "synthetic-test-header-only",
};
const headers = new Headers({ [unifonicWebhookHeader]: binding.webhookSecret });
const report = {
  productName: "sms",
  eventName: "dlr",
  accountId: binding.accountId,
  timeStamp: "2026-01-25T12:00:00+03:00",
  body: {
    messageId: externalId,
    finalStatus: "DELIVRD",
    destinationAddress: data.Recipient,
    submitUnitCount: "1",
    deliveredUnitCount: "1",
    errorCode: "000",
    correlationId: "untrusted",
    freeText: "sensitive text",
    doneDate: "202601251100",
  },
};
const raw = JSON.stringify(report);
const now = Date.parse("2026-01-25T09:00:00Z");
const invalid = {
  code: "UNIFONIC_INVALID_DLR",
  message: "Invalid Unifonic delivery receipt",
};
function parseBody(overrides) {
  return decodeUnifonicDlr(
    binding,
    JSON.stringify({ ...report, body: { ...report.body, ...overrides } }),
    headers,
    now,
  );
}

test("authenticated delivery reports expose only scoped matching fields and normalized UTC time", () => {
  const result = decodeUnifonicDlr(binding, raw, headers, now);
  assert.match(result.dedupeKey, /^[a-f0-9]{64}$/u);
  assert.deepEqual(result, {
    dedupeKey: result.dedupeKey,
    recipient: input.to,
    receipt: {
      provider: preset.identity.id,
      externalMessageId: externalId,
      status: "DELIVERED",
      receivedAt: "2026-01-25T09:00:00.000Z",
    },
  });
  assert.deepEqual(
    decodeUnifonicDlr(
      binding,
      raw.replace(JSON.stringify(externalId), externalId),
      headers,
      now,
    ),
    result,
  );
  assert.deepEqual(
    parseBody({ finalStatus: "DELIVERED", freeText: "changed" }),
    result,
  );
  assert.equal(
    decodeUnifonicDlr(
      binding,
      raw.replace("12:00:00", "12:00:01"),
      headers,
      now,
    ).dedupeKey,
    result.dedupeKey,
  );
  assert.notEqual(parseBody({ messageId: "123" }).dedupeKey, result.dedupeKey);
  const accountId = "other-account";
  assert.notEqual(
    decodeUnifonicDlr(
      { ...binding, accountId },
      JSON.stringify({ ...report, accountId }),
      headers,
      now,
    ).dedupeKey,
    result.dedupeKey,
  );
  for (const finalStatus of [
    "UNDELIV",
    "UNDELIVERED",
    "EXPIRED",
    "REJECTD",
    "REJECTED",
  ]) {
    const failed = parseBody({ finalStatus, deliveredUnitCount: "0" });
    assert.equal(failed.receipt.status, "FAILED");
    assert.notEqual(failed.dedupeKey, result.dedupeKey);
  }
});

for (const [finalStatus, submitUnitCount, deliveredUnitCount, expected] of [
  ["UNDELIV", "1", "1", "INVALID"],
  ["EXPIRED", "2", "2", "INVALID"],
  ["UNDELIV", "2", "1", "FAILED"],
  ["DELIVRD", "2", "2", "DELIVERED"],
]) {
  test(`${finalStatus} with ${deliveredUnitCount}/${submitUnitCount} parts delivered is ${expected}`, () => {
    const body = { finalStatus, submitUnitCount, deliveredUnitCount };
    if (expected === "INVALID") assert.throws(() => parseBody(body), invalid);
    else assert.equal(parseBody(body).receipt.status, expected);
  });
}

test("partial delivery and contradictory unit counts cannot confirm multipart delivery", () => {
  assert.equal(
    parseBody({ submitUnitCount: "10", deliveredUnitCount: "10" }).receipt
      .status,
    "DELIVERED",
  );
  for (const overrides of [
    { submitUnitCount: "2" },
    { deliveredUnitCount: "0" },
    { deliveredUnitCount: "2" },
    { submitUnitCount: "0" },
    { submitUnitCount: "11" },
    { deliveredUnitCount: "abc" },
  ])
    assert.throws(() => parseBody(overrides), invalid);
});

test("wrong, missing, duplicated or unconfigured header secrets and foreign accounts fail closed", () => {
  const duplicate = new Headers(headers);
  duplicate.append(unifonicWebhookHeader, binding.webhookSecret);
  for (const supplied of [
    new Headers(),
    duplicate,
    new Headers({ [unifonicWebhookHeader]: "synthetic-test-header-ONLY" }),
  ])
    assert.throws(
      () => decodeUnifonicDlr(binding, raw, supplied, now),
      invalid,
    );
  for (const webhookSecret of [
    "",
    "short",
    "secret://provider/dlr",
    "a".repeat(257),
  ])
    assert.throws(
      () =>
        decodeUnifonicDlr(
          { ...binding, webhookSecret },
          raw,
          new Headers({ [unifonicWebhookHeader]: webhookSecret }),
          now,
        ),
      invalid,
    );
  assert.throws(
    () =>
      decodeUnifonicDlr({ ...binding, accountId: "other" }, raw, headers, now),
    invalid,
  );
});

test("reject invalid timestamps, stale replays and implausible future reports", () => {
  const window = preset.inbound.replayWindowSeconds * 1000;
  for (const offset of [-window, window])
    assert.equal(
      decodeUnifonicDlr(binding, raw, headers, now + offset).receipt.status,
      "DELIVERED",
    );
  for (const offset of [-window - 1, window + 1, NaN, Infinity])
    assert.throws(
      () => decodeUnifonicDlr(binding, raw, headers, now + offset),
      invalid,
    );
  for (const timeStamp of [
    "2026-01-25T09:00:00",
    "2026-02-29T00:00:00Z",
    now,
    null,
    undefined,
  ])
    assert.throws(
      () =>
        decodeUnifonicDlr(
          binding,
          JSON.stringify({ ...report, timeStamp }),
          headers,
          now,
        ),
      invalid,
    );
});

test("do not accept inbound texts, batches, invalid identifiers or unsupported receipt states", () => {
  for (const body of [
    "{",
    JSON.stringify([report]),
    raw.padEnd(preset.inbound.maxBodyBytes + 1),
    raw.replace('"dlr"', '"mo"'),
    raw.replace('"sms"', '"voice"'),
  ])
    assert.throws(
      () => decodeUnifonicDlr(binding, body, headers, now),
      invalid,
    );
  for (const overrides of [
    { messageId: null },
    { messageId: "01" },
    { messageId: "1e3" },
    { destinationAddress: undefined },
    { destinationAddress: "+" + data.Recipient },
    { destinationAddress: "12025550123,12025550124" },
    { finalStatus: "SENT" },
    { finalStatus: "READ" },
    { finalStatus: "UNKNOWN" },
  ])
    assert.throws(() => parseBody(overrides), invalid);
});
