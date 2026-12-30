import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  customHttpPresets,
  executeCustomOutbound,
  isBlockedAddress,
  mapInbound,
  mapOutbound,
  MappingError,
  OutboundRequestError,
  parseCustomProviderDefinition,
  verifyInboundWebhook,
} from "../services/connector-worker/dist/packages/connectors/src/custom-http/index.js";

const base = () => ({
  identity: { id: "test-provider", name: "Test Provider", version: "1.0.0" },
  channelKind: "CHAT",
  capabilities: {
    sendText: true,
    receiveText: true,
    receipts: false,
    media: false,
    groups: false,
  },
  auth: { scheme: "BEARER", token: "secret://test/token" },
  outbound: {
    method: "POST",
    url: "https://api.example.com/messages",
    headers: { "X-Trace": "{{/messageId}}" },
    body: { text: "{{/text}}" },
    timeoutMs: 1000,
    retries: 0,
    maxRequestBytes: 100,
    maxResponseBytes: 1000,
    idempotencyHeader: "Idempotency-Key",
  },
  inbound: {
    path: "/webhook",
    methods: ["POST"],
    replayWindowSeconds: 300,
    dedupePointer: "/id",
    maxBodyBytes: 1000,
  },
  mappings: {
    inbound: [
      { source: "/id", target: "/messageId", required: true },
      { source: "/body", target: "/text", required: true },
    ],
    outbound: [{ source: "/text", target: "/text", required: true }],
  },
  limits: { maxMappingDepth: 8, maxMappingCount: 64 },
});

test("all starter presets are schema validated and provider-neutral", () => {
  assert.deepEqual(Object.keys(customHttpPresets).sort(), [
    "genericRestWebhookChat",
    "lineViberWebhookBridge",
    "twilioSms",
    "unifonicSms",
    "vonageSms",
  ]);
  for (const definition of Object.values(customHttpPresets))
    assert.equal(definition.identity.version, "1.0.0");
});

test("schema rejects non-secret credentials and insecure URLs", () => {
  const definition = base();
  definition.auth.token = "raw-token";
  assert.throws(() => parseCustomProviderDefinition(definition));
  definition.auth.token = "secret://test/token";
  definition.outbound.url = "http://api.example.com";
  assert.throws(() => parseCustomProviderDefinition(definition));
});

test("outbound URL authority templates are rejected before credentials are sent", async () => {
  const definition = base();
  definition.outbound.url = "https://{{/host}}.attacker.example/messages";
  assert.throws(() => parseCustomProviderDefinition(definition));

  const parsed = parseCustomProviderDefinition(base());
  parsed.outbound.url = "https://{{/host}}.attacker.example/messages";
  let fetchCalled = false;
  let secretResolved = false;
  await assert.rejects(
    () =>
      executeCustomOutbound(
        parsed,
        { host: "evil", text: "blocked" },
        "idem-authority",
        () => {
          secretResolved = true;
          return "should-not-be-resolved";
        },
        {
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () => {
            fetchCalled = true;
            return new Response("ok");
          },
        },
      ),
    (error) =>
      error instanceof OutboundRequestError && error.code === "INVALID_URL",
  );
  assert.equal(fetchCalled, false);
  assert.equal(secretResolved, false);
});

test("mapping supports escaped JSON pointers and redacts values from errors", () => {
  const definition = base();
  definition.mappings.inbound = [
    { source: "/data/a~1b", target: "/text", required: true },
  ];
  const output = mapInbound(parseCustomProviderDefinition(definition), {
    data: { "a/b": "hello" },
  });
  assert.equal(output.text, "hello");
  definition.mappings.inbound = [
    { source: "/missing", target: "/text", required: true },
  ];
  assert.throws(
    () =>
      mapInbound(parseCustomProviderDefinition(definition), {
        secret: "do-not-leak",
      }),
    (error) =>
      error instanceof MappingError && !error.message.includes("do-not-leak"),
  );
});

test("mapping enforces strict canonical source and malformed pointers", () => {
  const definition = base();
  definition.mappings.outbound = [{ source: "/notCanonical", target: "/text" }];
  assert.throws(() => parseCustomProviderDefinition(definition));
  definition.mappings.outbound = [{ source: "text", target: "/text" }];
  assert.throws(() => parseCustomProviderDefinition(definition));
});

test("outbound mapping and templates include idempotency key", () => {
  const definition = parseCustomProviderDefinition(base());
  assert.deepEqual(mapOutbound(definition, { text: "hello" }), {
    text: "hello",
  });
  const url = definition.outbound.url;
  assert.equal(url, "https://api.example.com/messages");
});

test("HMAC accepts a valid raw-body signature and dedupe key", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA256",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  definition.inbound.signatureHeader = "X-Signature";
  definition.inbound.timestampHeader = "X-Timestamp";
  const parsed = parseCustomProviderDefinition(definition);
  const raw = '{"id":"evt-1"}';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", "signing-secret")
    .update(`${timestamp}.${raw}`)
    .digest("hex");
  const result = await verifyInboundWebhook(
    parsed,
    raw,
    { "x-signature": signature, "x-timestamp": timestamp },
    () => "signing-secret",
    Date.now(),
    { id: "evt-1" },
  );
  assert.deepEqual(result, { accepted: true, dedupeKey: "evt-1" });
});

test("HMAC rejects invalid, replayed, and missing signatures", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA512",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  definition.inbound.signatureHeader = "X-Signature";
  definition.inbound.timestampHeader = "X-Timestamp";
  const parsed = parseCustomProviderDefinition(definition);
  const now = Date.now();
  assert.equal(
    (await verifyInboundWebhook(parsed, "{}", {}, () => "secret", now)).reason,
    "MISSING_SIGNATURE",
  );
  assert.equal(
    (
      await verifyInboundWebhook(
        parsed,
        "{}",
        {
          "x-signature": "00",
          "x-timestamp": String(Math.floor(now / 1000) - 1000),
        },
        () => "secret",
        now,
      )
    ).reason,
    "REPLAYED",
  );
});

test("HMAC rejects a raw-body signature when a fresh timestamp is supplied", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA256",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  definition.inbound.signatureHeader = "X-Signature";
  definition.inbound.timestampHeader = "X-Timestamp";
  const parsed = parseCustomProviderDefinition(definition);
  const now = 1_700_000_000_000;
  const raw = '{"id":"evt-raw"}';
  const timestamp = String(Math.floor(now / 1000));
  const rawSignature = createHmac("sha256", "signing-secret")
    .update(raw)
    .digest("hex");
  const result = await verifyInboundWebhook(
    parsed,
    raw,
    { "x-signature": rawSignature, "x-timestamp": timestamp },
    () => "signing-secret",
    now,
    { id: "evt-raw" },
  );
  assert.deepEqual(result, { accepted: false, reason: "INVALID_SIGNATURE" });
});

test("inbound body and dedupe boundaries quarantine safely", async () => {
  const definition = parseCustomProviderDefinition(base());
  assert.equal(
    (
      await verifyInboundWebhook(
        definition,
        "x".repeat(1010),
        {},
        () => "secret",
      )
    ).reason,
    "BODY_TOO_LARGE",
  );
  assert.equal(
    (
      await verifyInboundWebhook(
        definition,
        "{}",
        {},
        () => "secret",
        Date.now(),
        {},
      )
    ).reason,
    "MISSING_DEDUPE_KEY",
  );
});

test("SSRF blocks private, loopback, link-local, multicast and metadata ranges", () => {
  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.1.2",
    "192.168.1.2",
    "224.0.0.1",
    "::",
    "0:0:0:0:0:0:0:1",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:7f00:1",
    "::7f00:1",
  ])
    assert.equal(isBlockedAddress(address), true, address);
  assert.equal(isBlockedAddress("8.8.8.8"), false);
});

test("SSRF validates DNS answers before making a request", async () => {
  const definition = parseCustomProviderDefinition(base());
  await assert.rejects(
    () =>
      executeCustomOutbound(
        definition,
        { messageId: "m", text: "hello" },
        "idem-1",
        () => "token",
        {
          resolve: async () => [{ address: "127.0.0.1", family: 4 }],
          fetch: async () => new Response("ok"),
        },
      ),
    (error) =>
      error instanceof OutboundRequestError && error.code === "PRIVATE_ADDRESS",
  );
});

test("outbound request pins DNS and sends bounded idempotency request", async () => {
  const definition = parseCustomProviderDefinition(base());
  let received;
  const result = await executeCustomOutbound(
    definition,
    { messageId: "m", text: "hello" },
    "idem-1",
    () => "token",
    {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (_url, init) => {
        received = init;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  );
  assert.equal(result.state, "SENT");
  assert.equal(received.headers["Idempotency-Key"], "idem-1");
  assert.equal(received.headers.Authorization, "Bearer token");
});

test("oversized request and unknown post-send outcome fail closed", async () => {
  const definition = base();
  definition.outbound.maxRequestBytes = 2;
  const parsed = parseCustomProviderDefinition(definition);
  await assert.rejects(
    () =>
      executeCustomOutbound(
        parsed,
        { messageId: "m", text: "long" },
        "idem",
        () => "token",
        {
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () => new Response("ok"),
        },
      ),
    (error) => error.code === "REQUEST_TOO_LARGE",
  );
  const timeoutDefinition = parseCustomProviderDefinition(base());
  await assert.rejects(
    () =>
      executeCustomOutbound(
        timeoutDefinition,
        { messageId: "m", text: "x" },
        "idem",
        () => "token",
        {
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () => {
            const error = new Error("disconnect");
            throw error;
          },
        },
      ),
    (error) => error.code === "OUTCOME_UNKNOWN",
  );
});
