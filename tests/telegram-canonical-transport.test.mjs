import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { createTelegramAdapter } from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";
import {
  bindMessagingSecretResolver,
  SidecarSecretResolver,
} from "../services/connector-worker/dist/services/connector-worker/src/secrets.js";

const context = { tenantId: "tenant-a", connectionId: "conn-a" };
const token = "123:fixture-token";
const secret = "s".repeat(43);
const data = "س".repeat(32);
const secretHeader = "X-Telegram-Bot-Api-Secret-Token";
const headers = new Headers({ [secretHeader]: secret });
const chat_id = "-100123";
const wide = 2 ** 52 - 1;
const text = "  Hello مرحبًا  ";
const chat = { id: Number(chat_id), type: "supergroup" };
const from = { id: 45 };
const base = { message_id: 12, date: 1700000000, chat, from };
const message = { ...base, text };
const wire = (message) => ({ update_id: 99, message });
const update = wire(message);
const max = 2147483647;
const overflow = 4294967309;
const target = String(overflow);
const metadata = { eventKind: "EDITED" };
const address = (value) => ({ type: "EXTERNAL_ID", value });
const recipients = [address(chat_id)];
const outbound = {
  id: "local",
  conversationId: "conversation",
  externalId: "pending",
  sender: address("123"),
  recipients,
  direction: "OUTBOUND",
  provider: "telegram",
  type: "TEXT",
  text,
  sentAt: "2023-11-14T22:13:20.000Z",
};

const refs = { botToken: "secret://bot", webhookSecretToken: "secret://key" };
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
  const adapter = registry.getCanonical("telegram");
  const send = (fields) =>
    adapter.sendCanonicalMessage({ ...outbound, ...fields });
  const events = (body, h = headers) => adapter.normalizeWebhookEvents(body, h);
  const legacy = (body) =>
    adapter.normalizeWebhook(context.connectionId, body, headers);
  return { adapter, config, calls, send, events, legacy };
}

test("canonical factory binds the exact staged bot credential", async () => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const connectionId = "00000000-0000-4000-8000-000000000002";
  const secretReference = `secret://${tenantId}/connections/${connectionId}/telegram/${connectionId}`;
  const binding = { tenantId, connectionId, botId: "123", secretReference };
  const { config, calls } = register();
  const expected = { kind: "exact", expectedReference: secretReference };
  async function resolveRoutingCredential(ref, owner) {
    assert.equal(ref, secretReference);
    assert.deepEqual(owner, expected);
    return { accessToken: token, hmacKey: secret };
  }
  const deps = { ...config, resolveRoutingCredential };
  const registry = new MessagingAdapterRegistry();
  const factory = (fields) =>
    createTelegramAdapter({ ...binding, ...fields }, deps);
  assert.throws(() => factory({ tenantId: connectionId }));
  assert.throws(() => factory({ botToken: token }));
  const wrong = factory({ botId: "321" });
  await assert.rejects(wrong.sendCanonicalMessage(outbound));
  registry.registerCanonicalAdapter(factory());
  const adapter = registry.getCanonical("telegram");
  const raw = Buffer.from(JSON.stringify(update));
  assert(await adapter.verifyWebhook(raw, headers));
  assert.equal((await adapter.sendCanonicalMessage(outbound)).externalId, "13");
  assert.equal(calls.length, 1);
});

test("Telegram can read only the worker's reserved credential for this operation", async (t) => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const connectionId = "00000000-0000-4000-8000-000000000002";
  const revisionId = "00000000-0000-4000-8000-000000000003";
  const prefix = `secret://${tenantId}/connections/${connectionId}/telegram/`;
  const secretReference = prefix + "00000000-0000-4000-8000-000000000004";
  const reads = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    reads.push(JSON.parse(init.body));
    return Response.json({ accessToken: token, hmacKey: secret });
  });
  const resolver = new SidecarSecretResolver(
    "https://sidecar.example",
    "fixture",
    true,
    [],
    { now: () => 0 },
  );
  const resolveRoutingCredential = bindMessagingSecretResolver(resolver, {
    tenantId,
    connectionId,
    revisionId,
    provider: "telegram",
    secretReference,
  });
  const adapter = (ref) =>
    createTelegramAdapter(
      { tenantId, connectionId, botId: "123", secretReference: ref },
      { resolveRoutingCredential },
    );
  assert.equal(
    await adapter(secretReference).verifyWebhook(update, headers),
    true,
  );
  await assert.rejects(
    adapter(prefix + "00000000-0000-4000-8000-000000000005").verifyWebhook(
      update,
      headers,
    ),
    { code: "TELEGRAM_CREDENTIAL_CONTEXT_INVALID", retryable: false },
  );
  assert.deepEqual(reads, [{ reference: secretReference }]);
});

test("Telegram registry exposes only implemented capabilities and authenticates the exact update", async () => {
  const { adapter, events } = register();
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
  const [{ type, message: received }] = await events(body);
  assert.equal(type, "MESSAGE");
  assert.equal(received.text, message.text);
  assert.equal(received.metadata.eventId, "99");
  assert.equal(received.sender.value, "45");
  assert.equal(received.conversationId, "-100123");
  assert.equal(received.externalId, "12");
  assert.equal(received.metadata.chatType, "SUPERGROUP");
  assert.deepEqual(await events({ update_id: 100, poll: {} }), []);
});

test("missing, duplicate and incorrect secrets and malformed or ambiguous updates fail closed", async () => {
  const { adapter, events } = register();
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
      { message_id: max + 1 },
      { message_thread_id: overflow, is_topic_message: true },
      { reply_to_message: { message_id: overflow } },
      { message_thread_id: -1 },
      { chat: { id: 2 ** 52, type: "group" } },
      { voice: { file_id: "attach://bad" } },
    ].map((fields) => ({ ...update, message: { ...message, ...fields } })),
  ]) {
    assert.equal(await adapter.verifyWebhook(body, headers), false);
    await assert.rejects(events(body), /update/);
  }
});

test("scope is captured at construction and checked before credential or transport use", async () => {
  const { adapter, calls, config, send } = register();
  config.canonicalContext.connectionId = "conn-b";
  assert(await adapter.verifyWebhook(update, headers));
  const outside = adapter.normalizeWebhook("conn-b", update, headers);
  await assert.rejects(outside, /bound scope/);
  const scopes = [{ tenantId: "tenant-b" }, { connectionId: "conn-b" }];
  for (const metadata of scopes)
    await assert.rejects(send({ metadata }), /match the connection/);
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

test("ordinary replies stay separate from topics on messages, edits and human callbacks", async () => {
  const { events, legacy } = register({ now: () => 1700000010000 });
  const reply_to_message = { message_id: 11 };
  const reply = { ...message, message_thread_id: 42, reply_to_message };
  const bot = { id: 123, is_bot: true };
  const echo = wire({ ...reply, from: bot });
  assert.deepEqual(await events(echo), []);
  assert.equal(await legacy(echo), null);
  for (const topic of [false, true]) {
    const thread = topic ? "42" : undefined;
    const msg = topic ? { ...reply, is_topic_message: true } : reply;
    const prompt = { ...msg, from: bot };
    const callback = { message: prompt, id: "cb", data, from: { id: 99 } };
    const edited_message = { ...msg, edit_date: 1700000001 };
    const changes = [
      { message: msg },
      { edited_message },
      { callback_query: callback },
    ];
    for (const change of changes) {
      const body = { update_id: 100, ...change };
      const [{ message: m }] = await events(body);
      const old = await legacy(body);
      const quote = change.callback_query ? "12" : "11";
      assert.equal(m.metadata.chatType, topic ? "FORUM" : "SUPERGROUP");
      assert.equal(m.threadExternalId, thread);
      assert.equal(m.replyToExternalId, quote);
      assert.equal(old.threadId, thread);
      assert.equal(old.quotedMessageId, quote);
      if (change.edited_message) {
        assert.equal(m.metadata.eventKind, "EDITED");
        assert.equal(m.sentAt, "2023-11-14T22:13:21.000Z");
      }
      if (change.callback_query) {
        assert.equal(m.type, "CHOICE");
        assert.equal(m.sender.value, "99");
        assert.equal(m.sentAt, "2023-11-14T22:13:30.000Z");
        assert.deepEqual(m.interactive, { id: data, callbackQueryId: "cb" });
      }
    }
  }
});

test("message IDs use positive int32 while users and chats keep 52 bits", async () => {
  const { events, send, calls } = register();
  const location = { latitude: 0, longitude: 45 };
  for (const [type, id, expected] of [
    ["private", wide, "DIRECT"],
    ["group", -wide, "GROUP"],
  ]) {
    const chat = { type, id };
    const from = { id: wide };
    const point = { ...base, location, chat, from, message_id: max };
    const [{ message: m }] = await events(wire(point));
    assert.deepEqual(m.metadata.location, location);
    assert.equal(m.metadata.chatType, expected);
    assert.equal(m.conversationId, String(id));
    assert.equal(m.sender.value, String(wide));
    assert.equal(m.externalId, String(max));
  }
  await send({ threadExternalId: String(max), replyToExternalId: "1" });
  assert.equal(calls[0].body.message_thread_id, max);
  assert.equal(calls[0].body.reply_parameters.message_id, 1);
});

test("topic, quote, inline keyboard and edit target serialize independently", async () => {
  const { send, calls } = register();
  const sent = await send({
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
      chat_id,
      text,
      message_thread_id: 42,
      reply_parameters: { message_id: 11 },
      reply_markup: {
        inline_keyboard: [[{ text: "نعم", callback_data: data }]],
      },
    },
  });
  await send({ externalId: "13", metadata });
  assert(calls[1].url.endsWith("/editMessageText"));
  assert.deepEqual(calls[1].body, { chat_id, message_id: 13, text });
});

test("media round trips use bot file IDs without download URLs and preserve voice vs audio", async () => {
  const { events, send, calls } = register();
  const file = { file_id: "large_123-A" };
  for (const [key, type] of [
    ["photo", "IMAGE"],
    ["document", "DOCUMENT"],
    ["voice", "AUDIO"],
    ["audio", "AUDIO"],
    ["video", "VIDEO"],
  ]) {
    const value = key === "photo" ? [{ file_id: "small" }, file] : file;
    const body = wire({ ...base, caption: "ملف", [key]: value });
    const [event] = await events(body);
    const { mediaAttachments, text } = event.message;
    const [item] = mediaAttachments;
    assert.equal(item.type, type);
    assert.equal(item.url, undefined);
    assert.equal(item.providerMediaId, file.file_id);
    await send({ type: "MEDIA", text, mediaAttachments });
    const call = calls.at(-1);
    assert(call.url.endsWith("/send" + key[0].toUpperCase() + key.slice(1)));
    const expected = { chat_id, caption: "ملف", [key]: file.file_id };
    assert.deepEqual(call.body, expected);
  }
});

test("unsupported or unsafe requests never reach Telegram", async () => {
  const { adapter, send, legacy, calls } = register();
  const { connectionId } = context;
  const replyToMessageId = target;
  const request = { connectionId, groupId: chat_id, text, replyToMessageId };
  await assert.rejects(adapter.send(request));
  for (const message_id of [0, max + 1, overflow])
    assert.equal(await legacy(wire({ ...message, message_id })), null);
  const unsafe = ["https://x.test", "attach://a", "../id", "a?key", "a#key"];
  for (const fields of [
    { direction: "INBOUND" },
    { provider: "slack" },
    { type: "FLOW" },
    { metadata: { eventKind: "DELETED" } },
    { threadExternalId: "0" },
    { threadExternalId: target },
    { replyToExternalId: String(max + 1) },
    { metadata, externalId: target },
    { replyToExternalId: "-1" },
    { recipients: [...recipients, ...recipients] },
    { text: "x".repeat(4097) },
    { interactive: { options: [{ id: "س".repeat(33), label: "yes" }] } },
    ...unsafe.map((providerMediaId) => ({
      type: "MEDIA",
      mediaAttachments: [{ type: "IMAGE", providerMediaId }],
    })),
  ]) {
    await assert.rejects(send(fields), { code: "TELEGRAM_INVALID_REQUEST" });
  }
  assert.equal(calls.length, 0);
});

for (const status of [200, 421]) {
  test(`native fetch dispatches a Telegram message once on HTTP ${status}`, async (t) => {
    const { calls, reply } = mockPoolDispatcher(
      t,
      "telegram-api",
      "https://api.telegram.org",
    );
    const path = `/bot${token}/sendMessage`;
    reply(path, status, { ok: true, result: { message_id: 13 } });
    const sent = register({ fetchImpl: fetch }).send();
    if (status === 421)
      await assert.rejects(sent, { retryable: false, outcomeKnown: false });
    else assert.equal((await sent).externalId, "13");
    assert.deepEqual(calls, [["POST", path]]);
  });
}

test("endpoint restrictions precede secret lookup and transport errors never disclose credentials or trigger retries", async () => {
  const baseUrl = "https://example.test";
  assert.throws(() => register({ baseUrl }), /not an allowed/);
  const resolveSecret = mock.fn(() => token);
  const blocked = register({ resolveDns: dns("127.0.0.1"), resolveSecret });
  await assert.rejects(blocked.send(), /not allowed/);
  assert.equal(resolveSecret.mock.callCount(), 0);
  const fail = () => {
    throw new Error(token);
  };
  for (const resolveSecret of [fail, () => token + "/other"]) {
    const { send, calls } = register({ resolveSecret });
    await assert.rejects(send(), (error) => !String(error).includes(token));
    assert.equal(calls.length, 0);
  }
  for (const respond of [
    fail,
    () => new Response(token),
    () => Response.json({ ok: true, result: { message_id: 0 } }),
    () => Response.json({ ok: true, result: { message_id: overflow } }),
    () => Response.json({ ok: false, description: token }, { status: 503 }),
  ]) {
    const fetchImpl = mock.fn(respond);
    const { send } = register({ fetchImpl });
    await assert.rejects(
      send(),
      (error) =>
        error.outcomeKnown === false &&
        error.retryable === false &&
        !String(error).includes(token),
    );
    assert.equal(fetchImpl.mock.callCount(), 1);
  }
});
