import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { messagingProviderDescriptor } from "../packages/core/dist/messaging-providers.js";
import { createTwilioSmsAdapter } from "../services/connector-worker/dist/packages/connectors/src/sms/twilio.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";

const secret = "synthetic-test-key";
const accountSid = "AC" + "a".repeat(32);
const sid = "SM" + "b".repeat(32);
const sender = "+12025550101";
const recipient = "+12025550102";
const instant = "2026-01-01T00:00:00.000Z";
const scope = { tenantId: "tenant-a", connectionId: "sms-a" };
const config = {
  ...scope,
  sender,
  accountSid,
  inboundUrl: "https://hooks.example.invalid/in?b=x%2fy&a=+%20",
  statusCallbackUrl: "https://hooks.example.invalid/status?id=1",
};
const provider = customHttpPresets.twilioSms.identity.id;
const base = { AccountSid: accountSid, MessageSid: sid };
const incoming = {
  ...base,
  To: sender,
  Body: " مرحبا + & = ",
  From: recipient,
  SmsStatus: "received",
  FutureField: "value",
};
const dlr = {
  ...base,
  From: sender,
  To: recipient,
  MessageStatus: "delivered",
};
const outbound = {
  id: "local-1",
  conversationId: "conversation",
  provider,
  direction: "OUTBOUND",
  externalId: "pending",
  sender: { type: "PHONE", value: sender },
  recipients: [{ type: "PHONE", value: recipient }],
  sentAt: instant,
  type: "TEXT",
  text: incoming.Body,
};
const delivery = {
  ...scope,
  externalMessageId: sid,
  messageId: outbound.id,
  recipient,
};
const accepted = {
  state: "SENT",
  attempts: 1,
  status: 201,
  body: { sid, status: "queued", account_sid: accountSid },
};

function fixture(deps = {}, options = {}) {
  const registry = new MessagingAdapterRegistry();
  const adapter = createTwilioSmsAdapter(
    { ...config, ...options },
    {
      resolveSigningKey: async (input) => ({ ...input, secret }),
      resolveDelivery: async () => delivery,
      now: () => new Date(instant),
      authorizeSend: async () => false,
      send: assert.fail,
      ...deps,
    },
  );
  registry.registerCanonicalAdapter(adapter);
  return registry.getCanonical(provider);
}

function signed(
  fields = incoming,
  url = config.inboundUrl,
  algorithm = "sha1",
) {
  const pairs = Object.keys(fields)
    .sort()
    .map((name) => name + fields[name]);
  const mac = createHmac(algorithm, secret);
  const signature = mac.update(url + pairs.join("")).digest("base64");
  const requestTarget = url.slice(new URL(url).origin.length);
  const rawBody = new URLSearchParams(fields).toString();
  return [
    { method: "POST", requestTarget, rawBody },
    new Headers({
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Twilio-Signature": signature,
    }),
  ];
}
const receipt = (fields = {}) =>
  signed({ ...dlr, ...fields }, config.statusCallbackUrl);

async function invalid(adapter, args) {
  assert.equal(await adapter.verifyWebhook(...args), false);
  await assert.rejects(adapter.normalizeWebhookEvents(...args), {
    code: "TWILIO_INVALID_WEBHOOK",
  });
}

test("registry isolates Twilio adapters and validates binding and capabilities", async () => {
  const a = fixture();
  assert.deepEqual(
    a.capabilities,
    messagingProviderDescriptor({ provider: a.provider }).capabilities,
  );
  assert.equal(a.channelType, "SMS");
  for (const key of ["text", "direct", "deliveryReceipts"])
    assert.equal(a.capabilities[key], true);
  for (const key of ["media", "groups", "readReceipts"])
    assert.equal(a.capabilities[key], false);
  for (const inboundUrl of [
    "bad",
    "http://example.invalid/x",
    "https://user@example.invalid/hook",
    "https://example.invalid/x#foo",
    "https://127.0.0.1/x",
    config.statusCallbackUrl,
  ]) {
    assert.throws(
      () => fixture({}, { inboundUrl }),
      /Invalid Twilio SMS binding/,
    );
  }
  for (const options of [
    { accountSid: "bad" },
    { sender: "local" },
    { tenantId: "" },
    { authToken: secret },
  ])
    assert.throws(() => fixture({}, options));
  assert.throws(() => fixture({ authorizeSend: undefined }));
  const other = { ...scope, tenantId: "other", accountSid, secret };
  await invalid(fixture({ resolveSigningKey: async () => other }), signed());
  await invalid(
    fixture({}, { connectionId: "sms-b", sender: recipient }),
    signed(),
  );
});

test("signature covers exact public URL, original query and every decoded form value", async () => {
  const a = fixture();
  const [payload, headers] = signed();
  // Independently calculated HMAC fixture, including UTF-8 and literal plus.
  assert.equal(
    headers.get("X-Twilio-Signature"),
    "0PvGSQV9xjKPP40ASgeZoS3ntXw=",
  );
  headers.set("X-Forwarded-Host", "ignored.invalid");
  payload.rawBody = Buffer.from(payload.rawBody);
  assert.equal(await a.verifyWebhook(payload, headers), true);
  const events = await a.normalizeWebhookEvents(payload, headers);
  assert.deepEqual(events, [
    {
      type: "MESSAGE",
      message: {
        ...outbound,
        id: sid,
        externalId: sid,
        conversationId: recipient,
        direction: "INBOUND",
        sender: outbound.recipients[0],
        recipients: [outbound.sender],
        metadata: { smsOptOut: false, smsProviderHandled: false },
      },
    },
  ]);
  assert.deepEqual(await a.normalizeWebhookEvents(payload, headers), events);
  for (const rawBody of [
    payload.rawBody + "&To=x",
    payload.rawBody + "&%42ody=y",
    payload.rawBody + "&to=y",
    payload.rawBody + "&bad=%C0",
    payload.rawBody.toString().replace("value", "changed"),
    Buffer.from([255]),
    "x".repeat(262145),
  ])
    await invalid(a, [{ ...payload, rawBody }, headers]);
  for (const change of [
    { method: "GET" },
    { requestTarget: "/in?b=x%2Fy&a=+%20" },
    { url: config.inboundUrl },
  ])
    await invalid(a, [{ ...payload, ...change }, headers]);
  await invalid(a, [
    payload,
    signed(incoming, config.inboundUrl.replace("hooks.", "wrong."))[1],
  ]);
  const invalidType = new Headers(headers);
  invalidType.set("Content-Type", "application/json");
  await invalid(a, [payload, invalidType]);
  headers.append("X-Twilio-Signature", "extra");
  await invalid(a, [payload, headers]);
});

test("shared keys are selected by trusted config without downgrade", async () => {
  const signing = {
    keyId: "webhooks_sharedkey_" + "a".repeat(26),
    algorithm: "HMAC_SHA256",
  };
  const a = fixture({}, { signing });
  const args = signed(incoming, config.inboundUrl, "sha256");
  args[1].set(
    "X-Twilio-Webhooks-Signature-Settings",
    `key=${signing.keyId},algorithm=${signing.algorithm}`,
  );
  assert.equal(await a.verifyWebhook(...args), true);
  await invalid(a, signed());
  await invalid(fixture(), args);
});

test("rejects signed conflicts, mixed callbacks, invalid account, address or content", async () => {
  const a = fixture();
  for (const change of [
    { AccountSid: "AC" + "b".repeat(32) },
    { From: "bad" },
    { To: recipient },
    { MessageSid: "bad" },
    { SmsSid: "SM" + "c".repeat(32) },
    { optouttype: "STOP" },
    { MessageStatus: "sent" },
    { Body: "" },
    { OptOutType: "UNKNOWN" },
    { NumMedia: "1" },
  ])
    await invalid(a, signed({ ...incoming, ...change }));
  for (const change of [
    { Body: "body" },
    { OptOutType: "HELP" },
    { From: recipient },
    { To: sender },
    { SmsStatus: "failed" },
    { MessageStatus: "read" },
    { ErrorCode: "30003" },
  ])
    await invalid(a, receipt(change));
  for (const change of [
    { connectionId: "other" },
    { tenantId: "other" },
    { externalMessageId: "other" },
    { recipient: sender },
  ])
    await invalid(
      fixture({ resolveDelivery: async () => ({ ...delivery, ...change }) }),
      receipt(),
    );
});

test("classifies STOP independently of provider-handled confirmations, never opts in", async () => {
  const a = fixture({}, { additionalOptOutKeywords: ["halt"] });
  for (const [Body, OptOutType, stop] of [
    [" stop ", null, true],
    ["توقف", null, true],
    ["halt", null, true],
    ["custom", "STOP", true],
    ["HELP", "HELP", false],
    ["START", "START", false],
    ["STOP", "START", true],
  ]) {
    const [{ message }] = await a.normalizeWebhookEvents(
      ...signed({ ...incoming, Body, ...(OptOutType && { OptOutType }) }),
    );
    assert.deepEqual(message.metadata, {
      smsOptOut: stop,
      smsProviderHandled: !!OptOutType,
      ...(OptOutType && { smsOptOutType: OptOutType }),
    });
  }
});

test("receipts bind SID and tenant recipient, never claim early delivery", async () => {
  const a = fixture();
  for (const MessageStatus of ["scheduled", "accepted", "queued", "sending"])
    assert.deepEqual(
      await a.normalizeWebhookEvents(...receipt({ MessageStatus })),
      [],
    );
  for (const [MessageStatus, status] of [
    ["sent", "SENT"],
    ["delivered", "DELIVERED"],
    ["failed", "FAILED"],
    ["undelivered", "FAILED"],
    ["canceled", "FAILED"],
  ]) {
    const ErrorCode = status === "FAILED" ? "30003" : undefined;
    const args = receipt({ MessageStatus, ...(ErrorCode && { ErrorCode }) });
    const expected = {
      messageId: outbound.id,
      externalMessageId: sid,
      provider,
      status,
      receivedAt: instant,
      ...(ErrorCode && { errorCode: ErrorCode }),
    };
    const events = await a.normalizeWebhookEvents(...args);
    assert.deepEqual(events, [{ type: "RECEIPT", receipt: expected }]);
  }
});

test("validates before tenant suppression gate, rechecks every attempt and submits exactly once", async () => {
  const calls = [];
  let allowed = true;
  const a = fixture({
    authorizeSend: async (input) => {
      calls.push(input);
      return allowed;
    },
    send: async (req) => {
      calls.push(req);
      return accepted;
    },
  });
  for (const change of [
    { direction: "INBOUND" },
    { provider: "other" },
    { type: "MEDIA" },
    { recipients: [outbound.sender, ...outbound.recipients] },
    { sender: outbound.recipients[0] },
    { recipients: [{ type: "PHONE", value: "local" }] },
    { text: " " },
    { text: "x".repeat(1601) },
    { text: "\ud800" },
    { metadata: { smsProviderHandled: true } },
  ])
    await assert.rejects(a.sendCanonicalMessage({ ...outbound, ...change }), {
      code: "SMS_INVALID_MESSAGE",
    });
  assert.deepEqual(calls, []);
  assert.deepEqual(await a.sendCanonicalMessage(outbound), {
    ...outbound,
    externalId: sid,
  });
  for (allowed of [false, undefined, "true"])
    await assert.rejects(a.sendCanonicalMessage(outbound), {
      code: "SMS_SEND_BLOCKED",
    });
  const gate = { ...scope, recipient };
  const { idempotencyKey } = calls[1];
  assert.match(idempotencyKey, /^[\da-f]{64}$/u);
  assert.deepEqual(calls, [
    gate,
    {
      ...scope,
      idempotencyKey,
      preset: "twilioSms",
      accountId: accountSid,
      fields: {
        To: recipient,
        From: sender,
        Body: outbound.text,
        StatusCallback: config.statusCallbackUrl,
      },
      retries: 0,
    },
    gate,
    gate,
    gate,
  ]);
});

test("definite rejection vs uncertain acceptance, without leaking response or retrying", async () => {
  for (const change of [
    { status: 400 },
    { status: 408 },
    { status: 503 },
    { attempts: 2 },
    { state: "OUTCOME_UNKNOWN" },
    { body: {} },
    { body: { sid: "bad" } },
    { body: { sid, to: sender } },
    { body: { sid, status: "failed" } },
    { body: { sid, account_sid: "other" } },
    null,
  ]) {
    let attempts = 0;
    const a = fixture({
      authorizeSend: async () => true,
      send: async () => {
        attempts++;
        if (!change) throw new Error(secret);
        return { ...accepted, ...change };
      },
    });
    const rejected = change?.status === 400;
    await assert.rejects(a.sendCanonicalMessage(outbound), {
      code: rejected ? "TWILIO_REJECTED" : "OUTCOME_UNKNOWN",
      outcomeKnown: rejected,
      retryable: false,
      message: rejected
        ? "Twilio rejected SMS"
        : "SMS delivery outcome unknown",
    });
    assert.equal(attempts, 1);
  }
});
