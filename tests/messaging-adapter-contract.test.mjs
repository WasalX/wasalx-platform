import assert from "node:assert/strict";
import test from "node:test";
import {
  ChannelCapabilitiesSchema,
  CanonicalConversationSchema,
  ParticipantAddressSchema,
  parseChannelType,
} from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import {
  META_CHANNEL_CAPABILITIES,
  MessagingAdapterRegistry,
  RegisteredMessagingAdapter,
  WAHA_CHANNEL_CAPABILITIES,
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
