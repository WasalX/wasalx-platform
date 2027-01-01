import assert from "node:assert/strict";
import test from "node:test";
import {
  ChannelCapabilitiesSchema,
  CanonicalConversationSchema,
  CanonicalMessageSchema,
  CanonicalMessagingEventsSchema,
  ParticipantAddressSchema,
  parseChannelType,
} from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import {
  META_CHANNEL_CAPABILITIES,
  MessagingAdapterRegistry,
  RegisteredMessagingAdapter,
  WAHA_CHANNEL_CAPABILITIES,
  registerCanonicalAdapter,
} from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";

test("messaging contracts reject unknown fields and invalid addresses", () => {
  assert.throws(() =>
    ParticipantAddressSchema.parse({
      type: "PHONE",
      value: "+15551234567",
      extra: true,
    }),
  );
  assert.throws(() =>
    ChannelCapabilitiesSchema.parse({
      ...WAHA_CHANNEL_CAPABILITIES,
      extra: true,
    }),
  );
  assert.throws(() =>
    CanonicalConversationSchema.parse({
      id: "conversation-1",
      channelType: "WHATSAPP",
      provider: "waha",
      externalId: "chat-1",
      participants: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  assert.throws(() => parseChannelType("whatsapp"));
});

test("registry exposes authoritative WAHA and Meta capabilities", async () => {
  assert.equal(WAHA_CHANNEL_CAPABILITIES.flows, false);
  assert.equal(META_CHANNEL_CAPABILITIES.flows, true);
  const calls = [];
  const delegate = {
    provider: "fixture",
    getState: async () => ({ state: "WORKING" }),
    getIdentity: async () => ({ phone: "+15551234567", sessionId: "fixture" }),
    listGroups: async () => ({ groups: [] }),
    normalizeWebhook: async () => null,
    send: async (input) => {
      calls.push(JSON.stringify(input));
      return { externalMessageId: "m-1", state: "SENT" };
    },
  };
  const adapter = new RegisteredMessagingAdapter({
    provider: "fixture",
    channelType: "WHATSAPP",
    capabilities: WAHA_CHANNEL_CAPABILITIES,
    adapter: delegate,
  });
  assert.deepEqual(await adapter.send({ idempotencyKey: "id-1" }), {
    externalMessageId: "m-1",
    state: "SENT",
  });
  assert.deepEqual(calls, ['{"idempotencyKey":"id-1"}']);
});

test("registry wraps the existing WAHA and Meta adapters", () => {
  const registry = new MessagingAdapterRegistry();
  const waha = registry.registerWaha({
    baseUrl: "https://waha.example",
    apiKey: "synthetic-key",
    sessionFor: () => "synthetic-session",
  });
  const meta = registry.registerMeta({
    accessToken: "synthetic-token-value",
    graphVersion: "v24.0",
    phoneNumberIdFor: () => "12345",
  });
  assert.equal(waha.delegate.constructor.name, "WahaAdapter");
  assert.equal(meta.delegate.constructor.name, "MetaGroupsAdapter");
  assert.equal(registry.list().length, 2);
});

test("registry fails closed on duplicate and missing providers", () => {
  const registry = new MessagingAdapterRegistry();
  const adapter = {
    provider: "fixture",
    getState: async () => ({ state: "WORKING" }),
    getIdentity: async () => ({ phone: "+15551234567", sessionId: "fixture" }),
    listGroups: async () => ({ groups: [] }),
    normalizeWebhook: async () => null,
    send: async () => ({ externalMessageId: "m-1", state: "SENT" }),
  };
  registry.register({
    provider: "fixture",
    channelType: "WHATSAPP",
    capabilities: WAHA_CHANNEL_CAPABILITIES,
    adapter,
  });
  assert.throws(
    () =>
      registry.register({
        provider: "fixture",
        channelType: "WHATSAPP",
        capabilities: WAHA_CHANNEL_CAPABILITIES,
        adapter,
      }),
    /already registered/,
  );
  assert.throws(() => registry.require("missing"), /not registered/);
});

test("capability defaults are additive and bounded", () => {
  const legacy = {
    text: true,
    media: false,
    location: false,
    choices: "NONE",
    templates: false,
    flows: false,
    reactions: false,
    groups: false,
    direct: true,
    customerServiceWindowSeconds: null,
  };
  const parsed = ChannelCapabilitiesSchema.parse(legacy);
  assert.equal(parsed.threads, false);
  assert.equal(parsed.publicComments, false);
  assert.equal(parsed.privateReplyFromCommentWindowSeconds, null);
  assert.equal(parsed.regionalAvailability, "GLOBAL");
  assert.deepEqual(parsed.authModes, []);
  assert.throws(() =>
    ChannelCapabilitiesSchema.parse({
      ...parsed,
      privateReplyFromCommentWindowSeconds: -1,
    }),
  );
  assert.throws(() =>
    ChannelCapabilitiesSchema.parse({
      ...parsed,
      authModes: ["UNKNOWN"],
    }),
  );
});

test("canonical message extensions stay strict and bounded", () => {
  const base = {
    id: "message-1",
    conversationId: "conversation-1",
    provider: "instagram",
    externalId: "external-message-1",
    direction: "INBOUND",
    sender: { type: "USERNAME", value: "alice" },
    recipients: [{ type: "USERNAME", value: "wasalx" }],
    type: "COMMENT",
    text: "A bounded comment",
    sentAt: new Date().toISOString(),
    commentId: "comment-1",
    threadExternalId: "thread-1",
    mediaAttachments: [{ type: "IMAGE", url: "https://cdn.example/image.jpg" }],
    interactive: { action: "reply", options: ["one", "two"] },
    metadata: { source: "synthetic", attempt: 1 },
  };
  assert.deepEqual(CanonicalMessageSchema.parse(base), base);
  assert.throws(() =>
    CanonicalMessageSchema.parse({ ...base, untrusted: true }),
  );
  assert.throws(() =>
    CanonicalMessageSchema.parse({
      ...base,
      metadata: { source: "x".repeat(4_097) },
    }),
  );
});

test("canonical registrations use unified lookup across synthetic channels", async () => {
  const message = {
    id: "message-1",
    conversationId: "conversation-1",
    provider: "fixture",
    externalId: "external-message-1",
    direction: "INBOUND",
    sender: { type: "EXTERNAL_ID", value: "sender-1" },
    recipients: [{ type: "EXTERNAL_ID", value: "recipient-1" }],
    type: "SYSTEM",
    sentAt: new Date().toISOString(),
  };
  const providers = [
    ["instagram", "INSTAGRAM"],
    ["slack", "SLACK"],
    ["tiktok", "TIKTOK"],
    ["webchat", "WEBCHAT"],
  ];
  const registry = new MessagingAdapterRegistry();
  for (const [provider, channelType] of providers) {
    registry.registerCanonicalAdapter({
      provider,
      channelType,
      capabilities: {
        ...WAHA_CHANNEL_CAPABILITIES,
        authModes: ["CUSTOM_HTTP"],
      },
      verifyWebhook: async () => true,
      normalizeWebhookEvents: async () => [
        { type: "MESSAGE", message: { ...message, provider } },
      ],
      sendCanonicalMessage: async (input) => input,
    });
  }
  assert.equal(registry.list().length, providers.length);
  for (const [provider, channelType] of providers) {
    const adapter = registry.lookup(provider, channelType);
    assert(adapter?.canonicalDelegate);
    assert.equal(await adapter.verifyWebhook({}, new Headers()), true);
    const events = await adapter.normalizeWebhookEvents({}, new Headers());
    assert.equal(events[0].type, "MESSAGE");
    assert.equal(events[0].message.provider, provider);
    assert.deepEqual(
      await adapter.sendCanonicalMessage({ ...message, provider }),
      {
        ...message,
        provider,
      },
    );
  }
  assert.equal(registry.getCanonical("slack")?.channelType, "SLACK");
  assert.equal(registry.lookup("slack", "WEBCHAT"), undefined);
  assert.deepEqual(
    CanonicalMessagingEventsSchema.parse([
      { type: "EVENT", eventType: "reaction", eventId: "event-1" },
    ]),
    [{ type: "EVENT", eventType: "reaction", eventId: "event-1" }],
  );
  const direct = registerCanonicalAdapter({
    provider: "direct-fixture",
    channelType: "WEBCHAT",
    capabilities: WAHA_CHANNEL_CAPABILITIES,
    verifyWebhook: async () => true,
    normalizeWebhookEvents: async () => [],
    sendCanonicalMessage: async (input) => input,
  });
  assert.equal(direct.provider, "direct-fixture");
});
