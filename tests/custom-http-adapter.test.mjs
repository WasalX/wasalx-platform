import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  CustomHttpMessagingAdapter,
  MessagingAdapterRegistry,
  ProviderError,
} from "../services/connector-worker/dist/packages/connectors/src/index.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/index.js";
import { unifonicEndpoint } from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic.js";

const scope = { tenantId: "t1", connectionId: "c1", revisionId: "r1" };
const denied = { name: "ProviderError", code: "CUSTOM_HTTP_UNAVAILABLE" };
const invalid = { code: "CUSTOM_HTTP_INVALID_MESSAGE" };
const publicIp = { address: "93.184.216.34", family: 4 };
const now = 1700000000000;
const sentAt = new Date(now).toISOString();
const localAddress = { type: "EXTERNAL_ID", value: "local" };
const sender = { type: "EXTERNAL_ID", value: "sender" };
const secret = "synthetic-value";
const webhookSecretRef = "secret://synthetic/webhook";
const webhookKey = "synthetic-webhook";
const signed = customHttpPresets.lineViberWebhookBridge;
const generic = customHttpPresets.genericRestWebhookChat;
const bearer = {
  ...generic,
  inbound: {
    ...generic.inbound,
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
    hmacAlgorithm: "SHA256",
  },
};
const raw = Buffer.from(
  ' { "event":{"id":"m-1","sender":{"id":"sender"},"message":{"text":"hello"}}}\n',
);
const message = {
  id: "m-1",
  externalId: "m-1",
  provider: "custom_http",
  conversationId: "sender",
  direction: "INBOUND",
  sender,
  recipients: [localAddress],
  type: "TEXT",
  text: "hello",
  sentAt,
};
const outbound = {
  ...message,
  externalId: "external-outbound-1",
  direction: "OUTBOUND",
  sender: localAddress,
  recipients: [sender],
};

function headers(
  body,
  timestamp = now / 1000,
  key = webhookKey,
  algorithm = "sha256",
) {
  return new Headers({
    "X-Timestamp": String(timestamp),
    "X-Signature": createHmac(algorithm, key)
      .update(timestamp + ".")
      .update(body)
      .digest("hex"),
  });
}

async function fixture(
  definition = signed,
  overrides = {},
  requested = scope,
  binding = {},
  registry = new MessagingAdapterRegistry(),
) {
  const accepted = new Map();
  const quarantine = [];
  const calls = [];
  await CustomHttpMessagingAdapter.register(registry, requested, {
    resolveActive: async (context) => ({
      ...context,
      definition,
      webhookSecretRef,
      localAddress,
      ...binding,
    }),
    resolveSecret: async (context, reference) => ({
      ...context,
      reference,
      value: reference === webhookSecretRef ? webhookKey : secret,
    }),
    now: () => now,
    quarantine: async (context, reason) => quarantine.push([context, reason]),
    acceptOnce: async (context, key, event) => {
      assert.deepEqual(context, requested);
      assert.match(key, /^[a-f0-9]{64}$/u);
      if (accepted.has(key)) return "duplicate";
      accepted.set(key, event);
      return "accepted";
    },
    transport: {
      resolve: async () => [publicIp],
      fetch: async (url, init) => {
        calls.push([url, init]);
        return new Response("untrusted response", { status: 202 });
      },
    },
    ...overrides,
  });

  const adapter = registry.getCanonical("custom_http");
  return { adapter, registry, accepted, quarantine, calls };
}

test("registry binds a definition snapshot and commits a verified event only once", async () => {
  const definition = structuredClone(signed);
  const { adapter, registry, accepted, quarantine } = await fixture(definition);
  definition.mappings.inbound.length = 0;
  assert.equal(registry.require("custom_http", "SOCIAL"), adapter);
  assert.equal(adapter.capabilities.groups, false);
  assert.equal(adapter.capabilities.deliveryReceipts, true);
  assert.deepEqual(adapter.capabilities.authModes, ["CUSTOM_HTTP"]);
  assert.equal(await adapter.verifyWebhook(raw, headers(raw)), true);
  assert.equal(accepted.size, 0);
  const events = await Promise.all(
    [raw, raw.toString()].map((body) =>
      adapter.normalizeWebhookEvents(body, headers(body)),
    ),
  );
  assert.deepEqual(events.flat(), [{ type: "MESSAGE", message }]);
  assert.deepEqual([...accepted.values()], events.flat());
  assert.deepEqual(quarantine, []);
});

test("normalization independently verifies the signed bytes and quarantines only safe reasons", async () => {
  const { adapter, accepted, quarantine } = await fixture(signed);
  assert.equal(await adapter.verifyWebhook(raw, headers(raw)), true);
  const oversized = "x".repeat(signed.inbound.maxBodyBytes + 1);
  const invalidId = JSON.stringify({ event: { id: "x".repeat(257) } });
  for (const [body, signature, reason] of [
    [JSON.parse(raw), headers(raw), "INVALID_BODY"],
    [raw.toString().trim(), headers(raw), "INVALID_SIGNATURE"],
    [raw, headers(raw, now / 1000 - 301), "REPLAYED"],
    [raw, new Headers(), "MISSING_SIGNATURE"],
    ["bad", headers("bad"), "INVALID_BODY"],
    ["{}", headers("{}"), "MISSING_DEDUPE_KEY"],
    [invalidId, headers(invalidId), "MISSING_DEDUPE_KEY"],
    [oversized, new Headers(), "BODY_TOO_LARGE"],
  ]) {
    assert.deepEqual(await adapter.normalizeWebhookEvents(body, signature), []);
    assert.deepEqual(quarantine.pop(), [scope, reason]);
  }
  assert.equal(accepted.size, 0);
  const unsigned = await fixture(bearer);
  assert.equal(await unsigned.adapter.verifyWebhook(raw, new Headers()), false);
  const noTimestamp = headers(raw);
  noTimestamp.delete("X-Timestamp");
  assert.equal(await adapter.verifyWebhook(raw, noTimestamp), false);
});

test("registration cannot expose receive capabilities without independent inbound signing", async () => {
  const registry = new MessagingAdapterRegistry();
  for (const partial of [
    { signatureHeader: undefined },
    { timestampHeader: undefined },
    { hmacAlgorithm: undefined },
    { timestampHeader: signed.inbound.signatureHeader.toLowerCase() },
  ]) {
    const definition = {
      ...signed,
      inbound: { ...signed.inbound, ...partial },
    };
    await assert.rejects(fixture(definition, {}, scope, {}, registry), denied);
    assert.equal(registry.getCanonical("custom_http"), undefined);
  }
  for (const key of ["resolveSecret", "acceptOnce", "quarantine"]) {
    await assert.rejects(
      fixture(signed, { [key]: undefined }, scope, {}, registry),
      denied,
    );
  }
  await assert.rejects(fixture(generic, {}, scope, {}, registry), denied);
  assert.deepEqual(registry.list(), []);
  const { adapter } = await fixture(bearer, {}, scope, {}, registry);
  assert.equal(adapter.capabilities.deliveryReceipts, true);
  const body = JSON.stringify({
    id: "m-1",
    text: "hello",
    sender: { id: "sender" },
  });
  assert.equal(await adapter.verifyWebhook(body, new Headers()), false);
  assert.equal(await adapter.verifyWebhook(body, headers(body)), true);
});

async function assertUnavailableBeforeIO(definition) {
  const registry = new MessagingAdapterRegistry();
  const calls = [];
  const overrides = {
    resolveSecret: async () => calls.push("secret"),
    transport: {
      resolve: async () => calls.push("DNS"),
      fetch: async () => calls.push("network"),
    },
  };
  await assert.rejects(
    fixture(definition, overrides, scope, {}, registry),
    denied,
  );
  assert.deepEqual(registry.list(), []);
  assert.deepEqual(calls, []);
}

test("signed generic SMS cannot register without recipient-bound suppression", async () => {
  await assertUnavailableBeforeIO({ ...bearer, channelKind: "SMS" });
});

const smsPresets = Object.values(customHttpPresets).filter(
  (preset) => preset.channelKind === "SMS",
);
for (const preset of smsPresets) {
  test(`${preset.identity.id} stays unavailable even with inbound signing`, async () => {
    await assertUnavailableBeforeIO(preset);
    await assertUnavailableBeforeIO({ ...preset, inbound: bearer.inbound });
  });

  test(`${preset.identity.id} cannot register as chat at a different host`, async () => {
    await assertUnavailableBeforeIO({ ...bearer, identity: preset.identity });
  });
}

for (const url of [
  ...smsPresets.map((preset) => preset.outbound.url),
  unifonicEndpoint,
]) {
  const { hostname } = new URL(url);
  test(`a renamed chat cannot target ${hostname} through a different path`, async () => {
    const destination = `https://${hostname.toUpperCase()}.:443/other`;
    await assertUnavailableBeforeIO({
      ...bearer,
      outbound: { ...bearer.outbound, url: destination },
    });
    await assertUnavailableBeforeIO({
      ...bearer,
      auth: {
        scheme: "OAUTH2_CLIENT_CREDENTIALS",
        tokenUrl: destination,
        clientId: "secret://test/client",
        clientSecret: "secret://test/key",
      },
    });
  });
}

test("signed chat can send when a carrier name is only part of another host", async () => {
  const { hostname } = new URL(unifonicEndpoint);
  const url = `https://${hostname}.example.invalid/chat`;
  const { adapter, calls } = await fixture({
    ...bearer,
    outbound: { ...bearer.outbound, url },
  });
  assert.deepEqual(await adapter.sendCanonicalMessage(outbound), outbound);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].href, url);
});

test("receipts use configured nested pointers and reject invalid statuses before claiming the event", async () => {
  const definition = structuredClone(signed);
  definition.mappings.inbound = [
    { source: "/event/message", target: "/receipt/externalMessageId" },
    { source: "/event/local", target: "/messageId" },
    { source: "/event/state", target: "/receipt/status", required: true },
  ];
  const { adapter, accepted, quarantine } = await fixture(definition);
  const normalize = (state) => {
    const body = JSON.stringify({
      event: { id: "receipt-1", local: "m-1", message: "provider-1", state },
    });
    return adapter.normalizeWebhookEvents(body, headers(body));
  };
  assert.deepEqual(await normalize("unexpected"), []);
  assert.deepEqual(await normalize(undefined), []);
  assert.equal(accepted.size, 0);
  assert.deepEqual(quarantine, [
    [scope, "INVALID_MAPPING"],
    [scope, "INVALID_MAPPING"],
  ]);
  assert.deepEqual(await normalize("delivered"), [
    {
      type: "RECEIPT",
      receipt: {
        provider: "custom_http",
        messageId: "m-1",
        externalMessageId: "provider-1",
        status: "DELIVERED",
        receivedAt: sentAt,
      },
    },
  ]);
});

test("rejects invalid definitions and mismatched connection, revision or secret bindings", async () => {
  await assert.rejects(
    fixture({ ...signed, auth: { scheme: "BEARER", token: secret } }),
    denied,
  );
  for (const key of Object.keys(scope)) {
    await assert.rejects(
      fixture(signed, {}, scope, { [key]: "other" }),
      denied,
    );
    const resolveSecret = async (context, reference) => ({
      ...context,
      [key]: "other",
      reference,
      value: reference === webhookSecretRef ? webhookKey : secret,
    });
    const { adapter } = await fixture(signed, { resolveSecret });
    await assert.rejects(
      adapter.normalizeWebhookEvents(raw, headers(raw)),
      denied,
    );
    const send = await fixture(bearer, { resolveSecret });
    await assert.rejects(send.adapter.sendCanonicalMessage(outbound), denied);
    assert.equal(send.calls.length, 0);
  }
});

test("outbound executes the scoped mapping, keeps stable idempotency and rejects mismatched messages", async () => {
  const { adapter, calls } = await fixture(bearer);
  assert.deepEqual(await adapter.sendCanonicalMessage(outbound), outbound);
  const [[url, init]] = calls;
  assert.equal(url.href, bearer.outbound.url);
  assert.equal(init.headers.Authorization, "Bearer " + secret);
  assert.equal(init.redirect, "error");
  const body = { text: "hello", recipient: "sender" };
  assert.deepEqual(JSON.parse(init.body), body);
  assert.equal(calls.length, 1);
  for (const [field, same] of [
    ["revisionId", true],
    ["tenantId", false],
    ["connectionId", false],
  ]) {
    const other = await fixture(bearer, {}, { ...scope, [field]: "other" });
    await other.adapter.sendCanonicalMessage(outbound);
    assert.equal(
      other.calls[0][1].headers["Idempotency-Key"] ===
        init.headers["Idempotency-Key"],
      same,
    );
  }
  for (const patch of [
    { direction: "INBOUND" },
    { sender },
    { provider: "other" },
    { recipients: [sender, sender] },
    { type: "SYSTEM" },
  ])
    await assert.rejects(
      adapter.sendCanonicalMessage({ ...outbound, ...patch }),
      invalid,
    );
  assert.equal(calls.length, 1);
});

test("executor rejection, DNS policy and ambiguous dispatch retain distinct safe delivery outcomes", async () => {
  for (const [status, code, known, retryable] of [
    [400, "CUSTOM_HTTP_REJECTED", true, false],
    [429, "CUSTOM_HTTP_REJECTED", true, true],
    [503, "OUTCOME_UNKNOWN", false, false],
    [408, "OUTCOME_UNKNOWN", false, false],
    [0, "OUTCOME_UNKNOWN", false, false],
    [200, "OUTCOME_UNKNOWN", false, false],
    [null, "PRIVATE_ADDRESS", true, false],
  ]) {
    let calls = 0;
    const definition = {
      ...bearer,
      outbound: { ...bearer.outbound, retries: 0, maxResponseBytes: 16 },
    };
    const { adapter } = await fixture(definition, {
      transport: {
        resolve: async () =>
          status === null ? [{ address: "127.0.0.1", family: 4 }] : [publicIp],
        fetch: async () => {
          calls++;
          if (!status) throw new Error(secret);
          return new Response(status === 200 ? secret.repeat(2) : secret, {
            status,
          });
        },
      },
    });
    await assert.rejects(adapter.sendCanonicalMessage(outbound), (error) => {
      assert(error instanceof ProviderError);
      assert.equal(error.code, code);
      assert.equal(error.retryable, retryable);
      assert.equal(error.outcomeKnown, known);
      assert(!error.message.includes(secret));
      return true;
    });
    assert.equal(calls, status === null ? 0 : 1);
  }
});

test("signed bridge sends a timestamped MAC over the final JSON through the pinned executor", async () => {
  const { adapter, calls } = await fixture();
  assert.deepEqual(await adapter.sendCanonicalMessage(outbound), outbound);
  const [[, init]] = calls;
  assert(init.dispatcher);
  assert.equal(init.redirect, "error");
  const body = { recipient: "sender", message: "hello" };
  assert.deepEqual(JSON.parse(init.body), body);
  for (const [name, value] of headers(init.body, now / 1000, secret))
    assert.equal(init.headers.get(name), value);
  assert.match(init.headers.get("X-Idempotency-Key"), /^[a-f0-9]{64}$/u);
  const missing = await fixture(signed, {
    resolveSecret: async () => undefined,
  });
  await assert.rejects(missing.adapter.sendCanonicalMessage(outbound), {
    code: "AUTH_FAILED",
    outcomeKnown: true,
  });
  assert.equal(missing.calls.length, 0);
});

test("a failed atomic write is never acknowledged and cannot leak event details", async () => {
  const { adapter } = await fixture(signed, {
    acceptOnce: async () => {
      throw new Error(secret);
    },
  });
  await assert.rejects(adapter.normalizeWebhookEvents(raw, headers(raw)), {
    code: "CUSTOM_HTTP_UNAVAILABLE",
    message: "Custom HTTP connection is unavailable",
  });
});

test("auth and idempotency headers cannot be overridden by templates", async () => {
  const definition = structuredClone(bearer);
  definition.outbound.headers["idempotency-key"] = "{{/text}}";
  const { adapter, calls } = await fixture(definition);
  await assert.rejects(adapter.sendCanonicalMessage(outbound), denied);
  assert.equal(calls.length, 0);
});

test("webhook signing is independent of outbound credentials and requires the active reference", async () => {
  const definition = {
    ...signed,
    auth: bearer.auth,
    inbound: { ...signed.inbound, hmacAlgorithm: "SHA512" },
  };
  const { adapter } = await fixture(definition);
  const wrongKey = headers(raw, now / 1000, secret, "sha512");
  assert.equal(await adapter.verifyWebhook(raw, wrongKey), false);
  const signature = headers(raw, now / 1000, webhookKey, "sha512");
  assert.deepEqual(await adapter.normalizeWebhookEvents(raw, signature), [
    { type: "MESSAGE", message },
  ]);
  assert.equal(await adapter.verifyWebhook(raw, headers(raw)), false);
  const bridge = await fixture();
  const reflected = headers(raw, now / 1000, secret);
  assert.equal(await bridge.adapter.verifyWebhook(raw, reflected), false);
  for (const ref of [undefined, secret, signed.auth.secret])
    await assert.rejects(
      fixture(signed, {}, scope, { webhookSecretRef: ref }),
      denied,
    );
});

test("media support requires the configured body to carry the attachment URL", async () => {
  const url = "https://files.example.invalid/photo";
  const media = {
    ...outbound,
    type: "MEDIA",
    mediaAttachments: [{ type: "IMAGE", url }],
  };
  const { adapter, calls } = await fixture(bearer);
  await assert.rejects(adapter.sendCanonicalMessage(media), invalid);
  assert.equal(adapter.capabilities.media, false);
  assert.equal(calls.length, 0);
  const definition = structuredClone(bearer);
  definition.mappings.outbound.push({
    source: "/media/url",
    target: "/photo.url",
  });
  assert.equal((await fixture(definition)).adapter.capabilities.media, false);
  definition.outbound.body.photo = "{{/payload/photo.url}}";
  const enabled = await fixture(definition);
  assert.equal(enabled.adapter.capabilities.media, true);
  await enabled.adapter.sendCanonicalMessage(media);
  assert.equal(JSON.parse(enabled.calls[0][1].body).photo, url);
});
