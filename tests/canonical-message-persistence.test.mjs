import assert from "node:assert/strict";
import test from "node:test";
import { persistCanonicalMessage as persistCanonical } from "../packages/core/src/canonical-message-persistence.ts";
import {
  persistMappedWhatsAppMessage as persistMapped,
  whatsAppMessage,
} from "../services/connector-worker/src/mapped-whatsapp-message.ts";

const { equal, deepEqual, rejects, doesNotMatch, fail } = assert;
const mapping = { connectionId: "neutral", revisionId: "revision" };
const row = { id: "row", mapping };
const source = {
  provider: "waha",
  connectionId: "line",
  messageId: "provider-message",
  participantId: "customer@lid",
  participantPhone: "+15550101001",
  groupId: "group@g.us",
  timestamp: "2026-12-01T00:00:00Z",
  quotedMessageId: "quoted",
  text: "Caption",
  media: { type: "image", url: "https://x.invalid/", fileName: "private.jpg" },
};

test("group projection keeps provider identities and omits media transport data and aliases", () => {
  deepEqual(whatsAppMessage(source, source.text, "normalized"), {
    id: "normalized",
    conversationId: "group@g.us",
    externalId: "provider-message",
    provider: "waha",
    direction: "INBOUND",
    sender: { type: "EXTERNAL_ID", value: "customer@lid" },
    recipients: [{ type: "EXTERNAL_ID", value: "group@g.us" }],
    type: "MEDIA",
    text: "Caption",
    sentAt: source.timestamp,
    replyToExternalId: "quoted",
  });
});

test("direct messages preserve direction, input type and canonical peer without copying form answers", () => {
  const direct = {
    provider: "meta",
    connectionId: "line",
    chatId: "peer",
    senderId: "peer",
    messageId: "wamid.message",
    timestamp: source.timestamp,
  };
  const project = (input, fromMe = false) =>
    whatsAppMessage({ ...direct, input, fromMe }, "answer", row.id);
  for (const [type, expected] of Object.entries({
    text: "TEXT",
    choice: "CHOICE",
    location: "LOCATION",
    reaction: "REACTION",
    unsupported: "UNSUPPORTED",
    flow_response: "FLOW",
  })) {
    const result = project({ type, flowToken: "private" });
    equal(result.type, expected);
    equal(result.text, type === "flow_response" ? undefined : "answer");
    deepEqual(result.sender, { type: "EXTERNAL_ID", value: "peer" });
    deepEqual(result.recipients, [{ type: "EXTERNAL_ID", value: "line" }]);
    doesNotMatch(JSON.stringify(result), /private/u);
  }
  const echo = project({ type: "text" }, true);
  equal(echo.direction, "OUTBOUND");
  deepEqual(echo.sender, { type: "EXTERNAL_ID", value: "line" });
  deepEqual(echo.recipients, [{ type: "EXTERNAL_ID", value: "peer" }]);
});

test("mapped WhatsApp uses the complete provider identity on both ingress paths", async () => {
  const limits = { waha: 1024, meta: 512 };
  for (const [provider, limit] of Object.entries(limits)) {
    const event = { provider, tenantId: "tenant", connectionId: "line" };
    const chat = " " + "a".repeat(506);
    const chatId = chat + "@c.us";
    const messageId = "m".repeat(limit - 1) + " ";
    const quotedMessageId = " " + "q".repeat(limit - 1);
    const base = { ...source, provider, messageId, quotedMessageId };
    for (const route of [
      { groupId: chat + "@g.us" },
      { chatId, senderId: chatId, input: { type: "text" } },
    ]) {
      const input = { ...base, ...route };
      const parsed = whatsAppMessage(input, source.text, row.id);
      equal(parsed.externalId, messageId);
      equal(parsed.replyToExternalId, quotedMessageId);
      equal(parsed.conversationId, route.chatId ?? route.groupId);
      equal(parsed.sender.value, route.senderId ?? source.participantId);
      const client = { query: () => ({ rows: [] }) };
      const persist = (value) =>
        persistMapped(client, event, row, value, source.text);
      await rejects(persist(input), /tenant write unavailable/u);
      const chatKey = route.chatId ? "chatId" : "groupId";
      for (const key of ["messageId", "quotedMessageId", chatKey]) {
        const tooLong = { ...input, [key]: input[key] + "x" };
        await rejects(persist(tooLong), /Invalid canonical/u);
      }
    }
  }
});

test("unmapped rows do no work, conflicts and malformed canonical input fail before database access", async () => {
  const client = { query: () => fail("unexpected query") };
  const event = { tenantId: "tenant", connectionId: "line", provider: "waha" };
  const scope = { ...event, ...mapping, channelType: "WHATSAPP" };
  const message = whatsAppMessage(source, source.text, "row");
  const write = (change, bound = row) => {
    const input = { ...source, ...change };
    return persistMapped(client, event, bound, input, source.text);
  };
  await write({}, { ...row, mapping: null });
  for (const change of [{ connectionId: "other" }, { provider: "meta" }])
    await rejects(write(change), /binding mismatch/u);
  const generic = (change, chat) =>
    persistCanonical(client, scope, { ...message, ...change }, chat);
  await rejects(generic({ provider: "other" }), /scope mismatch/u);
  for (const change of [
    { recipients: [] },
    { conversationId: "c".repeat(257) },
    { externalId: "m".repeat(513) },
    { replyToExternalId: "q".repeat(513) },
  ])
    await rejects(generic(change), /Invalid canonical/u);
  const other = {
    id: "other",
    channelType: scope.channelType,
    provider: scope.provider,
    externalId: "external",
    participants: [{ address: message.sender }],
    createdAt: message.sentAt,
    updatedAt: message.sentAt,
  };
  await rejects(generic({}, other), /scope mismatch/u);
});

test("a caller-supplied session UUID cannot authorize web chat persistence", async () => {
  const client = { query: () => fail("unexpected query") };
  const binding = {
    ...mapping,
    tenantId: "tenant",
    channelType: "WEB_CHAT",
    provider: "web-chat",
    webChat: { sessionId: "82ac33d4-9cda-4771-a204-60846e644e07" },
  };
  const message = {
    ...whatsAppMessage(source, source.text, "row"),
    provider: binding.provider,
  };
  await rejects(
    persistCanonical(client, binding, message),
    /intake unavailable/u,
  );
});
