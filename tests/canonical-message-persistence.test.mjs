import assert from "node:assert/strict";
import test from "node:test";
import {
  persistCanonicalMessage,
  persistMappedWhatsAppMessage,
  whatsAppMessage,
} from "../services/connector-worker/src/canonical-message-persistence.ts";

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
  media: {
    type: "image",
    url: "https://example.invalid/private",
    fileName: "private.jpg",
  },
};

test("group projection keeps provider identities and omits media transport data and aliases", () => {
  assert.deepEqual(whatsAppMessage(source, source.text, "normalized"), {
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
  for (const [type, expected] of Object.entries({
    text: "TEXT",
    choice: "CHOICE",
    location: "LOCATION",
    reaction: "REACTION",
    unsupported: "UNSUPPORTED",
    flow_response: "FLOW",
  })) {
    const result = whatsAppMessage(
      { ...direct, input: { type, flowToken: "private" } },
      "answer",
      "row",
    );
    assert.equal(result.type, expected);
    assert.equal(result.text, type === "flow_response" ? undefined : "answer");
    assert.deepEqual(result.sender, { type: "EXTERNAL_ID", value: "peer" });
    assert.deepEqual(result.recipients, [
      { type: "EXTERNAL_ID", value: "line" },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private/u);
  }
  const echo = whatsAppMessage(
    { ...direct, fromMe: true, input: { type: "text" } },
    "reply",
    "row",
  );
  assert.equal(echo.direction, "OUTBOUND");
  assert.deepEqual(echo.sender, { type: "EXTERNAL_ID", value: "line" });
  assert.deepEqual(echo.recipients, [{ type: "EXTERNAL_ID", value: "peer" }]);
});

test("unmapped rows do no work, conflicts and malformed canonical input fail before database access", async () => {
  const client = { query: () => assert.fail("unexpected query") };
  const event = { tenantId: "tenant", connectionId: "line", provider: "waha" };
  const mapping = { connectionId: "neutral", revisionId: "revision" };
  const scope = { ...event, ...mapping, channelType: "WHATSAPP" };
  const message = whatsAppMessage(source, source.text, "row");
  await persistMappedWhatsAppMessage(
    client,
    event,
    { id: "row", mapping: null },
    source,
    source.text,
  );
  for (const change of [{ connectionId: "other" }, { provider: "meta" }]) {
    await assert.rejects(
      persistMappedWhatsAppMessage(
        client,
        event,
        { id: "row", mapping },
        { ...source, ...change },
        source.text,
      ),
      /binding mismatch/u,
    );
  }
  await assert.rejects(
    persistCanonicalMessage(client, scope, { ...message, provider: "other" }),
    /scope mismatch/u,
  );
  await assert.rejects(
    persistCanonicalMessage(client, scope, { ...message, recipients: [] }),
    /Invalid canonical/u,
  );
  await assert.rejects(
    persistCanonicalMessage(client, scope, message, {
      id: "other",
      channelType: scope.channelType,
      provider: scope.provider,
      externalId: "external",
      participants: [{ address: message.sender }],
      createdAt: message.sentAt,
      updatedAt: message.sentAt,
    }),
    /scope mismatch/u,
  );
});
