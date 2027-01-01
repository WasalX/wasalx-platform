import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  SLACK_CHANNEL_CAPABILITIES,
  TELEGRAM_CHANNEL_CAPABILITIES,
  MessagingAdapterRegistry,
} from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  SlackAdapter,
  slackUrlVerificationChallenge,
  verifySlackSignature,
} from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";
import {
  TelegramAdapter,
  verifyTelegramWebhookSecret,
} from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";

const slackSecret = "signing-secret-fixture";
const now = 1_700_000_000_000;
const connectionContextFor = (connectionId) => ({
  tenantId: "tenant-fixture",
  connectionId,
});
const publicDns = async () => [{ address: "1.1.1.1", family: 4 }];

function signedSlackHeaders(
  rawBody,
  timestamp = Math.floor(now / 1000),
  secret = slackSecret,
) {
  const signature = createHmac("sha256", secret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex");
  return new Headers({
    "x-slack-request-timestamp": String(timestamp),
    "x-slack-signature": `v0=${signature}`,
  });
}

function slackAdapter(
  fetchImpl = async () =>
    new Response(JSON.stringify({ ok: true, ts: "1710000000.001" }), {
      headers: { "content-type": "application/json" },
    }),
) {
  return new SlackAdapter({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: "xoxb-fixture-token",
      signingSecret: slackSecret,
    }),
    resolveDns: publicDns,
    now: () => now,
    fetchImpl,
  });
}

test("Slack signature validation is strict, replay guarded, and constant-time compatible", () => {
  const raw = '{"type":"url_verification","challenge":"fixture"}';
  assert.equal(
    verifySlackSignature(raw, signedSlackHeaders(raw), slackSecret, () => now),
    true,
  );
  assert.throws(
    () =>
      verifySlackSignature(
        raw,
        signedSlackHeaders(raw, Math.floor(now / 1000) - 301),
        slackSecret,
        () => now,
      ),
    /expired/,
  );
  assert.throws(
    () =>
      verifySlackSignature(
        raw,
        new Headers({
          "x-slack-request-timestamp": String(Math.floor(now / 1000)),
        }),
        slackSecret,
        () => now,
      ),
    /missing/,
  );
  assert.throws(
    () =>
      verifySlackSignature(
        raw,
        new Headers({
          "x-slack-request-timestamp": "not-a-timestamp",
          "x-slack-signature": "v0=bad",
        }),
        slackSecret,
        () => now,
      ),
    /missing|malformed/,
  );
});

test("Slack URL verification, bot echo suppression, Arabic text, threads, edits, files, and reactions normalize", async () => {
  const challenge = {
    type: "url_verification",
    challenge: "challenge-fixture",
  };
  const challengeRaw = JSON.stringify(challenge);
  assert.equal(slackUrlVerificationChallenge(challenge), "challenge-fixture");
  assert.equal(
    await slackAdapter().normalizeWebhook(
      "connection-1",
      { rawBody: challengeRaw, payload: challenge },
      signedSlackHeaders(challengeRaw),
    ),
    null,
  );

  const signed = {
    type: "event_callback",
    event_id: "evt-signed",
    event: {
      type: "message",
      user: "U1",
      channel: "C1",
      ts: "1710000000.002",
      text: "verified body",
    },
  };
  const signedRaw = JSON.stringify(signed);
  const substituted = await slackAdapter().normalizeWebhook(
    "connection-1",
    {
      rawBody: signedRaw,
      payload: {
        ...signed,
        event: { ...signed.event, text: "unverified wrapper" },
      },
    },
    signedSlackHeaders(signedRaw),
  );
  assert.equal(substituted.text, "verified body");

  const bot = {
    type: "event_callback",
    event_id: "evt-bot",
    event: {
      type: "message",
      bot_id: "B1",
      channel: "C1",
      ts: "1710000000.001",
      text: "echo",
    },
  };
  const botRaw = JSON.stringify(bot);
  assert.equal(
    await slackAdapter().normalizeWebhook(
      "connection-1",
      { rawBody: botRaw, payload: bot },
      signedSlackHeaders(botRaw),
    ),
    null,
  );

  const event = {
    type: "event_callback",
    event_id: "evt-1",
    event: {
      type: "message",
      user: "U1",
      channel: "C1",
      ts: "1710000000.001",
      thread_ts: "1710000000.000",
      text: "مرحبا بالعالم",
      files: [
        {
          mimetype: "image/png",
          name: "photo.png",
          url_private_download: "https://files.slack.test/photo",
        },
      ],
    },
  };
  const raw = JSON.stringify(event);
  const normalized = await slackAdapter().normalizeWebhook(
    "connection-1",
    { rawBody: raw, payload: event },
    signedSlackHeaders(raw),
  );
  assert.equal(normalized.provider, "slack");
  assert.equal(normalized.text, "مرحبا بالعالم");
  assert.equal(normalized.threadId, "1710000000.000");
  assert.equal(normalized.chatType, "CHANNEL");
  assert.equal(normalized.media.type, "image");

  const edited = {
    type: "event_callback",
    event_id: "evt-edit",
    event: {
      type: "message",
      subtype: "message_changed",
      channel: "C1",
      message: { user: "U1", ts: "1710000000.001", text: "edited" },
    },
  };
  const editedRaw = JSON.stringify(edited);
  assert.equal(
    (
      await slackAdapter().normalizeWebhook(
        "connection-1",
        { rawBody: editedRaw, payload: edited },
        signedSlackHeaders(editedRaw),
      )
    ).eventKind,
    "EDITED",
  );
  const reaction = {
    type: "event_callback",
    event_id: "evt-react",
    event: {
      type: "reaction_removed",
      user: "U1",
      reaction: "thumbsup",
      item: { channel: "D1", ts: "1710000000.001" },
      event_ts: "1710000000.002",
    },
  };
  const reactionRaw = JSON.stringify(reaction);
  const reactionResult = await slackAdapter().normalizeWebhook(
    "connection-1",
    { rawBody: reactionRaw, payload: reaction },
    signedSlackHeaders(reactionRaw),
  );
  assert.equal(reactionResult.eventKind, "REACTION");
  assert.deepEqual(reactionResult.reaction, {
    emoji: "thumbsup",
    removed: true,
  });
});

test("Slack outbound preserves thread and prepared file references without exposing tokens", async () => {
  const thread_ts = "1710000000.000";
  const ts = "1710000000.003";
  const text = "رد مع مرفق";
  const input = {
    connectionId: "c",
    groupId: "C1",
    text,
    replyToMessageId: thread_ts,
    media: {
      filename: "doc.pdf",
      mimeType: "application/pdf",
      bytes: new Uint8Array([1]),
      providerMediaId: "F1",
    },
    idempotencyKey: "i",
  };
  const files = [{ id: "F1", title: "doc.pdf" }];
  const shares = { public: { C1: [{ ts, thread_ts }] } };
  const calls = [];
  const adapter = slackAdapter(async (url, init) => {
    if (url.pathname === "/api/files.info") {
      calls.push([url.pathname, init.body.toString()]);
      return Response.json({ ok: true, file: { id: "F1", shares } });
    }
    calls.push([url.pathname, JSON.parse(init.body)]);
    return Response.json({ ok: true, files });
  });
  const result = await adapter.send(input);
  assert.equal(result.externalMessageId, ts);
  const body = { files, thread_ts, channel_id: "C1", initial_comment: text };
  assert.deepEqual(calls, [
    ["/api/files.completeUploadExternal", body],
    ["/api/files.info", "file=F1"],
  ]);
  const uncertain = [];
  const ambiguous = slackAdapter(async (url) => {
    uncertain.push(url.pathname);
    return Response.json({ ok: true, ts });
  });
  await assert.rejects(ambiguous.send(input), {
    retryable: false,
    outcomeKnown: false,
  });
  assert.deepEqual(uncertain, ["/api/files.completeUploadExternal"]);

  const token = "xoxb-secret-fixture";
  const failing = new SlackAdapter({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: token,
      signingSecret: slackSecret,
    }),
    resolveDns: publicDns,
    fetchImpl: async () => {
      throw new Error(`network URL contained ${token}`);
    },
  });
  await assert.rejects(
    () =>
      failing.send({
        connectionId: "c",
        groupId: "C1",
        text: "x",
        idempotencyKey: "i",
      }),
    (error) => !error.message.includes(token),
  );

  let attempts = 0;
  const noRetry = slackAdapter(async () => {
    attempts += 1;
    throw new Error("transport failed");
  });
  await assert.rejects(
    () =>
      noRetry.send({
        connectionId: "c",
        groupId: "C1",
        text: "exactly once attempt",
        idempotencyKey: "i",
      }),
    /network was unavailable/,
  );
  assert.equal(attempts, 1);
});

test("Telegram verifies secret headers, normalizes forum topics, media, edits, callbacks, and Arabic RTL", async () => {
  const secret = "telegram-webhook-secret";
  assert.equal(
    verifyTelegramWebhookSecret(
      new Headers({ "x-telegram-bot-api-secret-token": secret }),
      secret,
    ),
    true,
  );
  assert.throws(
    () =>
      verifyTelegramWebhookSecret(
        new Headers({ "x-telegram-bot-api-secret-token": "wrong" }),
        secret,
      ),
    /invalid/,
  );
  const adapter = new TelegramAdapter({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: "123:fixture-token",
      webhookSecretToken: secret,
    }),
    resolveDns: publicDns,
  });
  const update = {
    update_id: 7,
    message: {
      message_id: 9,
      date: 1_700_000_000,
      is_topic_message: true,
      message_thread_id: 42,
      chat: { id: -100123, type: "supergroup" },
      from: { id: 55, first_name: "ليلى" },
      text: "مرحبا",
      photo: [{ file_id: "small" }, { file_id: "large" }],
      reply_to_message: { message_id: 8 },
    },
  };
  const normalized = await adapter.normalizeWebhook(
    "connection-1",
    update,
    new Headers({ "x-telegram-bot-api-secret-token": secret }),
  );
  assert.equal(normalized.provider, "telegram");
  assert.equal(normalized.chatType, "FORUM");
  assert.equal(normalized.threadId, "42");
  assert.equal(normalized.quotedMessageId, "8");
  assert.equal(normalized.text, "مرحبا");
  assert.equal(normalized.media.type, "image");
  const edited = {
    update_id: 8,
    edited_message: { ...update.message, text: "تعديل" },
  };
  assert.equal(
    (
      await adapter.normalizeWebhook(
        "connection-1",
        edited,
        new Headers({ "x-telegram-bot-api-secret-token": secret }),
      )
    ).eventKind,
    "EDITED",
  );
  const callback = {
    update_id: 9,
    callback_query: {
      id: "cb1",
      from: { id: 55 },
      data: "choice-1",
      message: {
        message_id: 9,
        date: 1_700_000_000,
        chat: { id: -100123, type: "supergroup" },
      },
    },
  };
  assert.equal(
    (
      await adapter.normalizeWebhook(
        "connection-1",
        callback,
        new Headers({ "x-telegram-bot-api-secret-token": secret }),
      )
    ).eventKind,
    "CHOICE",
  );
});

test("Telegram outbound uses reply_parameters and inline keyboards, and redacts bot tokens", async () => {
  let request;
  const adapter = new TelegramAdapter({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: "123:fixture-token",
      webhookSecretToken: "secret",
    }),
    resolveDns: publicDns,
    fetchImpl: async (url, init) => {
      request = { url: String(url), body: JSON.parse(init.body) };
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 10 } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await adapter.send({
    connectionId: "c",
    groupId: "-100123",
    text: "reply",
    replyToMessageId: "9",
    choices: { options: [{ id: "a", label: "A" }] },
    idempotencyKey: "i",
  });
  assert.equal(result.externalMessageId, "10");
  assert.equal(request.body.reply_parameters.message_id, 9);
  assert.deepEqual(request.body.reply_markup.inline_keyboard[0][0], {
    text: "A",
    callback_data: "a",
  });

  const token = "123:secret-token";
  const failing = new TelegramAdapter({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: token,
      webhookSecretToken: "secret",
    }),
    resolveDns: publicDns,
    fetchImpl: async () => {
      throw new Error(`request ${token}`);
    },
  });
  await assert.rejects(
    () =>
      failing.send({
        connectionId: "c",
        groupId: "1",
        text: "x",
        idempotencyKey: "i",
      }),
    (error) => !error.message.includes(token),
  );
});

test("registry exposes exact Slack and Telegram contract capabilities", () => {
  assert.equal(SLACK_CHANNEL_CAPABILITIES.reactions, true);
  assert.equal(TELEGRAM_CHANNEL_CAPABILITIES.choices, "BUTTONS");
  const registry = new MessagingAdapterRegistry();
  const slack = registry.registerSlack({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: "xoxb-fixture",
      signingSecret: "secret",
    }),
    resolveDns: publicDns,
  });
  const telegram = registry.registerTelegram({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: "123:fixture",
      webhookSecretToken: "secret",
    }),
    resolveDns: publicDns,
  });
  assert.equal(slack.provider, "slack");
  assert.equal(telegram.provider, "telegram");
  assert.equal(slack.channelType, "SLACK");
  assert.equal(telegram.channelType, "TELEGRAM");
});

test("connection and tenant credential bindings fail closed", async () => {
  const slack = new SlackAdapter({
    connectionContextFor: (connectionId) =>
      connectionId === "c1"
        ? { tenantId: "tenant-a", connectionId }
        : { tenantId: "tenant-b", connectionId },
    credentialsFor: ({ connectionId }) =>
      connectionId === "c1"
        ? {
            tenantId: "tenant-a",
            connectionId: "c1",
            botToken: "token-a",
            signingSecret: "secret-a",
          }
        : {
            tenantId: "tenant-a",
            connectionId: "c1",
            botToken: "token-a",
            signingSecret: "secret-a",
          },
    resolveDns: publicDns,
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true, ts: "1710000000.010" }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(
    () =>
      slack.send({
        tenantId: "tenant-b",
        connectionId: "c2",
        groupId: "C1",
        text: "cross-connection",
        idempotencyKey: "i",
      }),
    /credentials do not belong to the connection/,
  );
  await assert.rejects(
    () =>
      slack.send({
        tenantId: "tenant-b",
        connectionId: "c1",
        groupId: "C1",
        text: "cross-tenant",
        idempotencyKey: "i",
      }),
    /tenant context does not match/,
  );

  const telegram = new TelegramAdapter({
    connectionContextFor: () => undefined,
    credentialsFor: () => undefined,
    resolveSecret: () => "unused",
  });
  await assert.rejects(
    () =>
      telegram.normalizeWebhook(
        "missing",
        {},
        new Headers({ "x-telegram-bot-api-secret-token": "unused" }),
      ),
    /connection context is unavailable/,
  );

  const telegramBound = new TelegramAdapter({
    connectionContextFor: (connectionId) =>
      connectionId === "c1"
        ? { tenantId: "tenant-a", connectionId }
        : { tenantId: "tenant-b", connectionId },
    credentialsFor: ({ connectionId }) =>
      connectionId === "c1"
        ? {
            tenantId: "tenant-a",
            connectionId: "c1",
            botToken: "token-a",
            webhookSecretToken: "secret-a",
          }
        : {
            tenantId: "tenant-a",
            connectionId: "c1",
            botToken: "token-a",
            webhookSecretToken: "secret-a",
          },
    resolveDns: publicDns,
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 11 } }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(
    () =>
      telegramBound.send({
        tenantId: "tenant-b",
        connectionId: "c2",
        groupId: "1",
        text: "cross-connection",
        idempotencyKey: "i",
      }),
    /credentials do not belong to the connection/,
  );
  await assert.rejects(
    () =>
      telegramBound.send({
        tenantId: "tenant-b",
        connectionId: "c1",
        groupId: "1",
        text: "cross-tenant",
        idempotencyKey: "i",
      }),
    /tenant context does not match/,
  );
});

test("provider API bases enforce canonical hosts and DNS private-address policy before secrets", async () => {
  assert.throws(
    () =>
      new SlackAdapter({
        connectionContextFor,
        credentialsFor: (context) => ({
          ...context,
          botToken: "token",
          signingSecret: "secret",
        }),
        baseUrl: "https://evil.example/api",
      }),
    /not an allowed provider endpoint/,
  );
  assert.throws(
    () =>
      new TelegramAdapter({
        connectionContextFor,
        credentialsFor: (context) => ({
          ...context,
          botToken: "token",
          webhookSecretToken: "secret",
        }),
        baseUrl: "https://127.0.0.1",
      }),
    /not an allowed provider endpoint/,
  );
  let resolved = false;
  const slack = new SlackAdapter({
    connectionContextFor,
    credentialsFor: (context) => ({
      ...context,
      botToken: "secret://tenant-a/token",
      signingSecret: "secret://tenant-a/signing",
    }),
    resolveSecret: () => {
      resolved = true;
      return "token";
    },
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  await assert.rejects(
    () =>
      slack.send({
        connectionId: "c1",
        groupId: "C1",
        text: "private",
        idempotencyKey: "i",
      }),
    /endpoint is not allowed/,
  );
  assert.equal(resolved, false);
});
