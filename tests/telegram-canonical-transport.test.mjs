import assert from "node:assert/strict";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { createTelegramAdapter } from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";

const context = { tenantId: "tenant-a", connectionId: "conn-a" };
const token = "123:fixture-token";
const secret = "s".repeat(43);
const secretHeader = "X-Telegram-Bot-Api-Secret-Token";
const headers = new Headers({ [secretHeader]: secret });
const message = {
  message_id: 12,
  date: 1700000000,
  chat: { id: -100123, type: "supergroup" },
  from: { id: 45 },
  text: "  Hello مرحبًا  ",
};
const update = { update_id: 99, message };
const outbound = {
  id: "local",
  conversationId: "conversation",
  externalId: "pending",
  sender: { type: "EXTERNAL_ID", value: "123" },
  recipients: [{ type: "EXTERNAL_ID", value: "-100123" }],
  direction: "OUTBOUND",
  provider: "telegram",
  type: "TEXT",
  text: message.text,
  sentAt: "2023-11-14T22:13:20.000Z",
};

const refs = {
  botToken: "secret://token",
  webhookSecretToken: "secret://secret",
};
const dns = (address) => async () => [{ address, family: 4 }];
function register(overrides = {}) {
  const registry = new MessagingAdapterRegistry();
  const calls = [];
  const config = {
    canonicalContext: { ...context },
    connectionContextFor: () => context,
    credentialsFor: (scope) => ({ ...scope, ...refs }),
    resolveSecret: (ref, purpose, scope) => {
      assert.deepEqual(scope, context);
      const bot = purpose === "bot token";
      assert.equal(ref, bot ? refs.botToken : refs.webhookSecretToken);
      return bot ? token : secret;
    },
    resolveDns: dns("1.1.1.1"),
    fetchImpl: async (url, { redirect, body }) => {
      calls.push({ url: String(url), redirect, body: JSON.parse(body) });
      return Response.json({ ok: true, result: { message_id: 13 } });
    },
    ...overrides,
  };
  registry.registerTelegram(config);
  return { adapter: registry.getCanonical("telegram"), config, calls };
}

test("canonical factory binds the exact staged bot credential", async () => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const connectionId = "00000000-0000-4000-8000-000000000002";
  const secretReference = `secret://${tenantId}/connections/${connectionId}/telegram/${connectionId}`;
  const binding = { tenantId, connectionId, botId: "123", secretReference };
  const { config, calls } = register();
  const deps = {
    ...config,
    resolveRoutingCredential: async (ref, owner) => {
      assert.equal(ref, secretReference);
      assert.deepEqual(owner, {
        kind: "exact",
        expectedReference: secretReference,
      });
      return { accessToken: token, hmacKey: secret };
    },
  };
  const registry = new MessagingAdapterRegistry();
  const factory = (fields) =>
    createTelegramAdapter({ ...binding, ...fields }, deps);
  assert.throws(() => factory({ tenantId: connectionId }));
  assert.throws(() => factory({ botToken: token }));
  await assert.rejects(
    factory({ botId: "321" }).sendCanonicalMessage(outbound),
  );
  registry.registerCanonicalAdapter(factory());
  const adapter = registry.getCanonical("telegram");
  assert(
    await adapter.verifyWebhook(Buffer.from(JSON.stringify(update)), headers),
  );
  assert.equal((await adapter.sendCanonicalMessage(outbound)).externalId, "13");
  assert.equal(calls.length, 1);
});

test("Telegram registry exposes only implemented capabilities and authenticates the exact update", async () => {
  const { adapter } = register();
  assert(adapter);
  const caps = adapter.capabilities;
  assert.deepEqual(caps.authModes, ["BOT_TOKEN"]);
  assert(caps.threads && caps.edits && caps.userInitiatedOnly);
  assert(caps.direct && caps.groups);
  assert(!caps.deletes && !caps.readReceipts && !caps.deliveryReceipts);
  const body = {
    rawBody: Buffer.from(JSON.stringify(update)),
    payload: { ...update, message: { ...message, text: "substituted" } },
  };
  assert.equal(await adapter.verifyWebhook(body, headers), true);
  const [{ type, message: received }] = await adapter.normalizeWebhookEvents(
    body,
    headers,
  );
  assert.equal(type, "MESSAGE");
  assert.equal(received.text, message.text);
  assert.equal(received.metadata.eventId, "99");
  assert.equal(received.sender.value, "45");
  assert.equal(received.conversationId, "-100123");
  assert.equal(received.externalId, "12");
  assert.equal(received.metadata.chatType, "SUPERGROUP");
  assert.deepEqual(
    await adapter.normalizeWebhookEvents({ update_id: 100, poll: {} }, headers),
    [],
  );
});

test("missing, duplicate and incorrect secrets and malformed or ambiguous updates fail closed", async () => {
  const { adapter } = register();
  const duplicate = new Headers(headers);
  duplicate.append(secretHeader, secret);
  const wrong = new Headers({ [secretHeader]: secret.slice(1) });
  for (const h of [new Headers(), duplicate, wrong]) {
    assert.equal(await adapter.verifyWebhook(update, h), false);
    await assert.rejects(adapter.normalizeWebhookEvents(update, h), /secret/);
  }
  for (const body of [
    { rawBody: "{", payload: update },
    Buffer.of(0xff),
    { message },
    { ...update, edited_message: message },
    { ...update, connectionId: "conn-b" },
    ...[
      { message_id: 0 },
      { message_thread_id: -1 },
      { chat: { id: 2 ** 52, type: "group" } },
      { voice: { file_id: "attach://bad" } },
    ].map((fields) => ({ ...update, message: { ...message, ...fields } })),
  ]) {
    assert.equal(await adapter.verifyWebhook(body, headers), false);
    await assert.rejects(
      adapter.normalizeWebhookEvents(body, headers),
      /update/,
    );
  }
});

test("scope is captured at construction and checked before credential or transport use", async () => {
  const { adapter, calls, config } = register();
  config.canonicalContext.connectionId = "conn-b";
  assert(await adapter.verifyWebhook(update, headers));
  await assert.rejects(
    adapter.normalizeWebhook("conn-b", update, headers),
    /bound scope/,
  );
  const send = (metadata) =>
    adapter.sendCanonicalMessage({ ...outbound, metadata });
  await assert.rejects(send({ tenantId: "tenant-b" }), /match the connection/);
  await assert.rejects(
    send({ connectionId: "conn-b" }),
    /match the connection/,
  );
  assert.equal(calls.length, 0);
  for (const overrides of [
    { canonicalContext: undefined },
    { connectionContextFor: () => ({ ...context, tenantId: "tenant-b" }) },
    { credentialsFor: () => ({ ...refs, ...context, connectionId: "conn-b" }) },
  ]) {
    const other = register(overrides);
    const bound = other.adapter;
    const error = { code: "TELEGRAM_CREDENTIAL_CONTEXT_INVALID" };
    await assert.rejects(bound.verifyWebhook(update, headers), error);
    await assert.rejects(bound.sendCanonicalMessage(outbound), error);
    assert.equal(other.calls.length, 0);
  }
});

test("DMs, groups, edits, forum replies and button presses keep independent identifiers", async () => {
  const { adapter, calls } = register({ now: () => 1700000010000 });
  async function receive(data) {
    const body = { update_id: 100, ...data };
    return (await adapter.normalizeWebhookEvents(body, headers))[0].message;
  }
  for (const [type, id, expected] of [
    ["private", 45, "DIRECT"],
    ["group", -55, "GROUP"],
  ]) {
    const dm = await receive({ message: { ...message, chat: { id, type } } });
    assert.equal(dm.metadata.chatType, expected);
    assert.equal(dm.conversationId, String(id));
  }
  const location = { latitude: 0, longitude: 45 };
  const point = await receive({
    message: { ...message, text: undefined, location },
  });
  assert.deepEqual(point.metadata.location, location);
  const topic = {
    ...message,
    message_thread_id: 42,
    reply_to_message: { message_id: 11 },
  };
  const edit = await receive({
    edited_message: { ...topic, edit_date: 1700000001 },
  });
  assert.equal(edit.metadata.eventKind, "EDITED");
  assert.equal(edit.sentAt, "2023-11-14T22:13:21.000Z");
  assert.equal(edit.threadExternalId, "42");
  assert.equal(edit.replyToExternalId, "11");
  const data = "س".repeat(32);
  const choice = await receive({
    callback_query: { message: topic, id: "cb", data, from: { id: 99 } },
  });
  assert.equal(choice.type, "CHOICE");
  assert.equal(choice.sender.value, "99");
  assert.equal(choice.sentAt, "2023-11-14T22:13:30.000Z");
  assert.deepEqual(choice.interactive, { id: data, callbackQueryId: "cb" });
  assert.equal(choice.threadExternalId, "42");
  assert.equal(choice.replyToExternalId, "12");
  const sent = await adapter.sendCanonicalMessage({
    ...outbound,
    threadExternalId: "42",
    replyToExternalId: "11",
    type: "CHOICE",
    interactive: { options: [{ id: data, label: "نعم" }] },
  });
  assert.equal(sent.externalId, "13");
  assert.deepEqual(calls[0], {
    url: `https://api.telegram.org/bot${token}/sendMessage`,
    redirect: "error",
    body: {
      chat_id: "-100123",
      text: message.text,
      message_thread_id: 42,
      reply_parameters: { message_id: 11 },
      reply_markup: {
        inline_keyboard: [[{ text: "نعم", callback_data: data }]],
      },
    },
  });
  await adapter.sendCanonicalMessage({
    ...outbound,
    externalId: "13",
    metadata: { eventKind: "EDITED" },
  });
  assert(calls[1].url.endsWith("/editMessageText"));
  assert.deepEqual(calls[1].body, {
    chat_id: "-100123",
    message_id: 13,
    text: message.text,
  });
});

test("media round trips use bot file IDs without download URLs and preserve voice vs audio", async () => {
  const { adapter, calls } = register();
  const file = { file_id: "large_123-A" };
  for (const [key, type] of [
    ["photo", "IMAGE"],
    ["document", "DOCUMENT"],
    ["voice", "AUDIO"],
    ["audio", "AUDIO"],
    ["video", "VIDEO"],
  ]) {
    const value = key === "photo" ? [{ file_id: "small" }, file] : file;
    const content = {
      ...message,
      text: undefined,
      caption: "ملف",
      [key]: value,
    };
    const body = { ...update, message: content };
    const [event] = await adapter.normalizeWebhookEvents(body, headers);
    const media = event.message.mediaAttachments;
    assert.equal(media[0].type, type);
    assert.equal(media[0].url, undefined);
    assert.equal(media[0].providerMediaId, file.file_id);
    await adapter.sendCanonicalMessage({
      ...outbound,
      type: "MEDIA",
      text: event.message.text,
      mediaAttachments: media,
    });
    const call = calls.at(-1);
    assert(call.url.endsWith("/send" + key[0].toUpperCase() + key.slice(1)));
    assert.deepEqual(call.body, {
      chat_id: "-100123",
      caption: "ملف",
      [key]: file.file_id,
    });
  }
});

test("unsupported or unsafe requests never reach Telegram", async () => {
  const { adapter, calls } = register();
  const unsafe = [
    "https://example.test/a",
    "attach://blob",
    "../id",
    "a?key",
    "a#key",
  ];
  for (const fields of [
    { direction: "INBOUND" },
    { provider: "slack" },
    { type: "FLOW" },
    { metadata: { eventKind: "DELETED" } },
    { threadExternalId: "0" },
    { replyToExternalId: "-1" },
    { recipients: [...outbound.recipients, ...outbound.recipients] },
    { text: "x".repeat(4097) },
    { interactive: { options: [{ id: "س".repeat(33), label: "yes" }] } },
    ...unsafe.map((providerMediaId) => ({
      type: "MEDIA",
      mediaAttachments: [{ type: "IMAGE", providerMediaId }],
    })),
  ]) {
    await assert.rejects(
      adapter.sendCanonicalMessage({ ...outbound, ...fields }),
      { code: "TELEGRAM_INVALID_REQUEST" },
    );
  }
  assert.equal(calls.length, 0);
});

test("endpoint restrictions precede secret lookup and transport errors never disclose credentials or trigger retries", async () => {
  const baseUrl = "https://example.test";
  assert.throws(() => register({ baseUrl }), /not an allowed/);
  let resolutions = 0;
  const blocked = register({
    resolveDns: dns("127.0.0.1"),
    resolveSecret: () => {
      resolutions++;
      return token;
    },
  });
  await assert.rejects(
    blocked.adapter.sendCanonicalMessage(outbound),
    /allowed/,
  );
  assert.equal(resolutions, 0);
  const fail = () => {
    throw new Error(token);
  };
  for (const resolveSecret of [fail, () => token + "/other"]) {
    const { adapter, calls } = register({ resolveSecret });
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound),
      (error) => !String(error).includes(token),
    );
    assert.equal(calls.length, 0);
  }
  for (const respond of [
    fail,
    () => new Response(token),
    () => Response.json({ ok: true, result: { message_id: 0 } }),
    () => Response.json({ ok: false, description: token }, { status: 503 }),
  ]) {
    let attempts = 0;
    const { adapter } = register({
      fetchImpl: async () => {
        attempts++;
        return respond();
      },
    });
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound),
      (error) =>
        error.outcomeKnown === false &&
        error.retryable === false &&
        !String(error).includes(token),
    );
    assert.equal(attempts, 1);
  }
});
