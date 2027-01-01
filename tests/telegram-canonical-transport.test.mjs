import assert from "node:assert/strict";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";

const context = { tenantId: "tenant-a", connectionId: "conn-a" };
const token = "123:fixture-token";
const secret = "test_telegram-secret";
const headers = new Headers({ "X-Telegram-Bot-Api-Secret-Token": secret });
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

function register(overrides = {}) {
  const registry = new MessagingAdapterRegistry();
  const calls = [];
  const config = {
    canonicalContext: { ...context },
    connectionContextFor: () => context,
    credentialsFor: (scope) => ({
      ...scope,
      botToken: "secret://token",
      webhookSecretToken: "secret://secret",
    }),
    resolveSecret: (ref, purpose, scope) => {
      assert.deepEqual(scope, context);
      assert.equal(
        ref,
        purpose === "bot token" ? "secret://token" : "secret://secret",
      );
      return ref === "secret://token" ? token : secret;
    },
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    fetchImpl: async (url, init) => {
      calls.push({
        url: String(url),
        redirect: init.redirect,
        body: JSON.parse(init.body),
      });
      return Response.json({ ok: true, result: { message_id: 13 } });
    },
    ...overrides,
  };
  registry.registerTelegram(config);
  return { adapter: registry.getCanonical("telegram"), config, calls };
}

test("Telegram registry exposes only implemented capabilities and authenticates the exact update", async () => {
  const { adapter } = register();
  assert(adapter);
  const caps = adapter.capabilities;
  assert.deepEqual(caps.authModes, ["BOT_TOKEN"]);
  assert(
    caps.threads &&
      caps.edits &&
      caps.userInitiatedOnly &&
      caps.direct &&
      caps.groups,
  );
  assert(!caps.deletes && !caps.readReceipts && !caps.deliveryReceipts);
  const body = {
    rawBody: Buffer.from(JSON.stringify(update)),
    payload: { ...update, message: { ...message, text: "substituted" } },
  };
  assert.equal(await adapter.verifyWebhook(body, headers), true);
  const [event] = await adapter.normalizeWebhookEvents(body, headers);
  assert.equal(event.type, "MESSAGE");
  assert.equal(event.message.text, message.text);
  assert.equal(event.message.metadata.eventId, "99");
  assert.equal(event.message.sender.value, "45");
  assert.equal(event.message.conversationId, "-100123");
  assert.equal(event.message.externalId, "12");
  assert.equal(event.message.metadata.chatType, "SUPERGROUP");
  assert.deepEqual(
    await adapter.normalizeWebhookEvents({ update_id: 100, poll: {} }, headers),
    [],
  );
});

test("missing, duplicate and incorrect secrets and malformed or ambiguous updates fail closed", async () => {
  const { adapter } = register();
  const duplicate = new Headers(headers);
  duplicate.append("x-telegram-bot-api-secret-token", secret);
  for (const h of [
    new Headers(),
    duplicate,
    new Headers({ "x-telegram-bot-api-secret-token": secret.slice(1) }),
  ]) {
    assert.equal(await adapter.verifyWebhook(update, h), false);
    await assert.rejects(
      adapter.normalizeWebhookEvents(update, h),
      /secret is invalid/,
    );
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
      /update is invalid/,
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
  for (const metadata of [
    { tenantId: "tenant-b" },
    { connectionId: "conn-b" },
  ]) {
    await assert.rejects(
      adapter.sendCanonicalMessage({ ...outbound, metadata }),
      /match the connection/,
    );
  }
  assert.equal(calls.length, 0);
  for (const overrides of [
    { canonicalContext: undefined },
    { connectionContextFor: () => ({ ...context, tenantId: "tenant-b" }) },
    {
      credentialsFor: () => ({
        ...context,
        connectionId: "conn-b",
        botToken: token,
        webhookSecretToken: secret,
      }),
    },
  ]) {
    const other = register(overrides);
    await assert.rejects(other.adapter.verifyWebhook(update, headers), {
      code: "TELEGRAM_CREDENTIAL_CONTEXT_INVALID",
    });
    await assert.rejects(other.adapter.sendCanonicalMessage(outbound), {
      code: "TELEGRAM_CREDENTIAL_CONTEXT_INVALID",
    });
    assert.equal(other.calls.length, 0);
  }
});

test("DMs, groups, edits, forum replies and button presses keep independent identifiers", async () => {
  const { adapter, calls } = register({ now: () => 1700000010000 });
  async function receive(data) {
    const [event] = await adapter.normalizeWebhookEvents(
      { update_id: 100, ...data },
      headers,
    );
    return event.message;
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
    const [event] = await adapter.normalizeWebhookEvents(
      {
        ...update,
        message: {
          ...message,
          text: undefined,
          caption: "ملف",
          [key]: key === "photo" ? [{ file_id: "small" }, file] : file,
        },
      },
      headers,
    );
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
    ...[
      "https://example.test/a",
      "attach://blob",
      "../id",
      "a?key",
      "a#key",
    ].map((providerMediaId) => ({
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
  assert.throws(
    () => register({ baseUrl: "https://example.test" }),
    /not an allowed/,
  );
  let resolutions = 0;
  const blocked = register({
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
    resolveSecret: () => {
      resolutions++;
      return token;
    },
  });
  await assert.rejects(
    blocked.adapter.sendCanonicalMessage(outbound),
    /not allowed/,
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
