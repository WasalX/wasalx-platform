import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import * as api from "../services/connector-worker/dist/packages/connectors/src/index.js";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";

const { equal, deepEqual, rejects, throws, notEqual, ok } = assert;
const now = 1780000000000,
  day = 86400000;
const text = "مرحبًا 👋",
  url = "https://media.example/image";
const accountId = "123",
  peer = "456",
  commentId = "789";
const config = {
  tenantId: "tenant",
  connectionId: "conn",
  accountId,
  authMode: "INSTAGRAM_LOGIN",
  graphVersion: "v27.0",
  secretRef: "secret://tenant/connections/conn/meta",
};
const appSecret = "fixture",
  verifyToken = "verify",
  accessToken = "synthetic";
const policyError = { code: "META_POLICY" };
const dm = { lastInboundAtMs: now - day + 1 };
const commentCreatedAtMs = now - 7 * day + 1;
const eligible = { ...dm, commentCreatedAtMs, privateReplyAvailable: true };
const media = (file) => ({
  type: "MEDIA",
  text: undefined,
  mediaAttachments: [file],
});

function fixture(provider = "instagram", policy = dm, overrides = {}) {
  const calls = [],
    scopes = [];
  const settings = {
    ...config,
    resolveSecret: async () => ({ appSecret, verifyToken, accessToken }),
    now: () => now,
    async authorizeAndSend(scope, dispatch) {
      scopes.push(scope);
      return dispatch(policy);
    },
    async fetchImpl(path, init) {
      calls.push({ path, ...init, body: JSON.parse(init.body) });
      return Response.json(
        path.endsWith("/replies")
          ? { id: "100" }
          : { message_id: "sent", recipient_id: peer },
      );
    },
    ...overrides,
  };
  const factory =
    provider === "instagram"
      ? api.createInstagramAdapter(settings)
      : api.createMessengerAdapter({ ...settings, authMode: "PAGE_OAUTH" });
  const registry = new api.MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(factory);
  const adapter = registry.require(provider, provider.toUpperCase());
  function send(fields = {}) {
    return adapter.sendCanonicalMessage({
      id: "out",
      externalId: "pending",
      conversationId: "chat",
      provider,
      direction: "OUTBOUND",
      type: "TEXT",
      text,
      sentAt: new Date(now).toISOString(),
      sender: { type: "EXTERNAL_ID", value: accountId },
      recipients: [{ type: "EXTERNAL_ID", value: peer }],
      ...fields,
    });
  }
  function events(rows, extra = {}) {
    const messaging = rows.map((row) => ({
      sender: { id: peer },
      recipient: { id: accountId },
      timestamp: now,
      ...row,
    }));
    const object = provider === "instagram" ? provider : "page";
    const entry = [{ id: accountId, time: now, messaging, ...extra }];
    const bytes = Buffer.from(JSON.stringify({ object, entry }));
    return adapter.normalizeWebhookEvents(bytes, signed(bytes));
  }
  return { adapter, factory, events, send, calls, scopes };
}
const signatureHeader = "x-hub-signature-256";
function signed(bytes) {
  const hex = createHmac("sha256", appSecret).update(bytes).digest("hex");
  return new Headers({ [signatureHeader]: "sha256=" + hex });
}
test("validate connection rows before injecting credentials", () => {
  const page = { ...config, authMode: "PAGE_OAUTH" };
  const {
    INSTAGRAM_CHANNEL_CAPABILITIES: ig,
    MESSENGER_CHANNEL_CAPABILITIES: fb,
  } = api;
  deepEqual(api.validateInstagramConfig(config), config);
  deepEqual(api.validateMessengerConfig(page), page);
  throws(() => api.validateInstagramConfig(page));
  throws(() => api.validateMessengerConfig(config));
  throws(() => api.validateMessengerConfig({ ...page, accessToken: "raw" }));
  deepEqual(fixture().adapter.capabilities, ig);
  deepEqual(fixture("messenger").adapter.capabilities, fb);
});
test("exact signatures, subscription token and connection ownership", async () => {
  const { adapter, factory, events } = fixture();
  const raw = Buffer.from(JSON.stringify({ text }, null, 2));
  const signature = signed(raw);
  equal(await adapter.verifyWebhook(raw, signature), true);
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]);
  equal(await adapter.verifyWebhook(bom, signature), false);
  equal(await adapter.verifyWebhook(bom, signed(bom)), true);
  const invalid = Buffer.from([0xff]);
  equal(await adapter.verifyWebhook(invalid, signed(invalid)), false);
  const compact = JSON.stringify({ text });
  equal(await adapter.verifyWebhook(compact, signature), false);
  const hex = signature.get(signatureHeader).slice(7);
  const wrong = "sha256=" + "0".repeat(64);
  const long = "sha256=" + hex + "00";
  const error = { code: "META_SIGNATURE" };
  for (const value of ["", hex, "sha512=" + hex, long, wrong]) {
    const headers = new Headers({ [signatureHeader]: value });
    await rejects(adapter.normalizeWebhookEvents(raw, headers), error);
  }
  const query = new URLSearchParams(
    "hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42",
  );
  equal(await factory.verifyChallenge(query), "42");
  query.set("hub.verify_token", "wrong");
  equal(await factory.verifyChallenge(query), null);
  throws(() => fixture("instagram", dm, { tenantId: "other" }), {
    code: "META_CONFIG",
  });
  await rejects(events([], { id: "999" }));
  await rejects(
    events([{ recipient: { id: "999" }, message: { mid: "m", text } }]),
  );
  await rejects(events([{ message: { text } }]));
});

test("Instagram replay, story and media, reactions, reads and comment identity", async () => {
  const { events, adapter } = fixture();
  equal(adapter.capabilities.privateReplyFromCommentWindowSeconds, 604800);
  const reply_to = { story: { id: "42" } };
  const attachments = [{ type: "image", payload: { url } }];
  const rows = [
    { message: { mid: "m", text, reply_to, attachments } },
    { reaction: { mid: "m", action: "react", emoji: "❤️" } },
    { read: { mid: "m" } },
  ];
  const from = { id: peer };
  const value = { id: commentId, text, from, media: { id: "101" } };
  const batch = () => events(rows, { changes: [{ field: "comments", value }] });
  const first = await batch();
  deepEqual(await batch(), first);
  const [comment, story, reaction, read] = first;
  equal(comment.message.commentId, commentId);
  equal(comment.message.metadata.mediaId, "101");
  equal(comment.message.text, text);
  equal(story.message.type, "STORY_REPLY");
  equal(story.message.replyToExternalId, "42");
  equal(story.message.mediaAttachments[0].url, url);
  equal(reaction.message.metadata.reaction, "❤️");
  equal(read.receipt.externalMessageId, "m");
  equal(read.receipt.status, "READ");
});

test("Messenger postbacks, quick replies and cumulative receipts", async () => {
  const { events } = fixture("messenger");
  const [button, quick, receipt, delivery, read] = await events([
    { postback: { title: text, payload: "A" } },
    { message: { mid: "m", text, quick_reply: { payload: "B" } } },
    { delivery: { mids: ["sent"], watermark: now }, timestamp: undefined },
    { read: { watermark: now } },
  ]);
  equal(button.message.interactive.payload, "A");
  equal(quick.message.interactive.payload, "B");
  equal(receipt.receipt.status, "DELIVERED");
  equal(delivery.metadata.watermark, now);
  equal(read.metadata.status, "READ");
  notEqual(delivery.eventId, read.eventId);
});

test("Instagram Login and linked Page routes, private reply reservation", async () => {
  const linked = { authMode: "PAGE_OAUTH", pageId: "88" };
  const { send, calls, scopes } = fixture("instagram", eligible, linked);
  await send();
  await send({ commentId });
  await send({ commentId, type: "COMMENT" });
  const base = "https://graph.facebook.com/v27.0/";
  const paths = calls.map((c) => c.path);
  const messages = base + "88/messages";
  deepEqual(paths, [messages, messages, base + "789/replies"]);
  deepEqual(calls[1].body, {
    recipient: { comment_id: commentId },
    message: { text },
  });
  deepEqual(calls[2].body, { message: text });
  equal(scopes[1].operation, "PRIVATE_REPLY");
  equal(scopes[1].commentId, commentId);
  for (const policy of [
    { privateReplyAvailable: true, commentCreatedAtMs: now - 7 * day },
    { commentCreatedAtMs: now },
  ]) {
    const f = fixture("instagram", policy);
    await rejects(f.send({ commentId }), policyError);
  }
  const login = fixture("instagram", eligible);
  await login.send(media({ type: "IMAGE", url }));
  equal(login.calls[0].path, "https://graph.instagram.com/v27.0/123/messages");
  equal(login.calls[0].body.message.attachment.payload.url, url);
  await login.send({ commentId });
  equal(login.calls[1].path, login.calls[0].path);
  await login.send({
    type: "REACTION",
    text: undefined,
    replyToExternalId: "m",
    metadata: { action: "react", reaction: "❤️" },
  });
  equal(login.calls[2].body.payload.message_id, "m");
});

test("trusted window only, approved human tag only, no automatic resend", async () => {
  for (const provider of ["instagram", "messenger"]) {
    for (const lastInboundAtMs of [now - day, now + 1, undefined]) {
      const f = fixture(provider, { lastInboundAtMs });
      const forged = { metadata: { lastInboundAtMs: now } };
      await rejects(f.send(forged), policyError);
      equal(f.calls.length, 0);
    }
  }
  const metadata = { messageTag: "HUMAN_AGENT" };
  const approved = (lastInboundAtMs) =>
    fixture("messenger", { lastInboundAtMs, humanAgentApproved: true });
  const f = approved(now - day);
  await f.send({ metadata });
  equal(f.calls[0].body.messaging_type, "MESSAGE_TAG");
  equal(f.scopes[0].humanAgentRequested, true);
  await rejects(fixture("messenger").send({ metadata }));
  await rejects(f.send({ metadata: { messageTag: "ACCOUNT_UPDATE" } }));
  await rejects(approved(now - 7 * day).send({ metadata }));
  equal(f.calls.length, 1);
});

test("simulated Messenger buttons, quick replies and saved dispatch replay", async () => {
  const options = [{ title: text, payload: "A" }];
  const f = fixture("messenger");
  for (const kind of ["QUICK_REPLY", "BUTTON"])
    await f.send({ type: "CHOICE", interactive: { kind, options } });
  const [quick, button] = f.calls;
  equal(quick.path, "https://graph.facebook.com/v27.0/123/messages");
  equal(quick.body.messaging_type, "RESPONSE");
  equal(quick.body.message.quick_replies[0].title, text);
  const { buttons } = button.body.message.attachment.payload;
  equal(buttons[0].type, "postback");
  equal(quick.redirect, "error");
  ok(quick.signal && quick.dispatcher);
  equal(quick.headers.Authorization, "Bearer synthetic");
  let result;
  const replay = fixture("messenger", dm, {
    authorizeAndSend: async (scope, dispatch) => (result ??= dispatch(dm)),
  });
  equal((await replay.send()).externalId, "sent");
  await replay.send();
  equal(replay.calls.length, 1);
});

for (const status of [200, 421]) {
  for (const [provider, site] of [
    ["instagram", "instagram"],
    ["messenger", "facebook"],
  ]) {
    test(`native fetch dispatches ${provider} messages once on HTTP ${status}`, async (t) => {
      const { calls, reply } = mockPoolDispatcher(
        t,
        "meta-social",
        `https://graph.${site}.com`,
      );
      const path = `/${config.graphVersion}/${accountId}/messages`;
      reply(path, status, { message_id: "sent", recipient_id: peer });
      const sent = fixture(provider, dm, { fetchImpl: fetch }).send();
      if (status === 421)
        await rejects(sent, {
          code: "META_UNKNOWN_OUTCOME",
          retryable: false,
          outcomeKnown: false,
        });
      else equal((await sent).externalId, "sent");
      deepEqual(calls, [["POST", path]]);
    });
  }
}

test("a surfaced 421 leaves delivery uncertain while a 400 is definitive", async () => {
  for (const status of [400, 421]) {
    const fetchImpl = async () => new Response("private-token", { status });
    await rejects(fixture("instagram", dm, { fetchImpl }).send(), {
      code: status === 421 ? "META_UNKNOWN_OUTCOME" : "META_GRAPH",
      retryable: false,
      outcomeKnown: status === 400,
      message: "Meta social request failed",
    });
  }
});

test("redact transport, response and credential failures", async () => {
  const leak = async () => {
    throw new Error("private-token");
  };
  for (const overrides of [
    { resolveSecret: leak },
    { fetchImpl: leak },
    { fetchImpl: async () => new Response("private-token", { status: 500 }) },
  ]) {
    await rejects(
      fixture("instagram", dm, overrides).send(),
      (e) => e.retryable === false && !e.stack.includes("private-token"),
    );
  }
});

test("signed mixed batches preserve siblings and redact non-content events", async () => {
  const healthy = { message: { mid: "ok", text } };
  const deleted = { mid: "del", is_deleted: true };
  const fallback = { mid: "share", attachments: [{ type: "fallback" }] };
  for (const message of [
    deleted,
    { ...deleted, text: "removed" },
    { mid: "unknown", is_unsupported: true },
    { ...deleted, attachments: [{ type: "image" }] },
    fallback,
  ]) {
    const { events } = fixture(message === fallback ? "messenger" : undefined);
    const [good, event, ...rest] = await events([healthy, { message }]);
    equal(rest.length, 0);
    equal(good.message.text, text);
    equal(event.type, "EVENT");
    const reason = message.is_deleted ? "DELETED" : "UNSUPPORTED";
    equal(event.eventType, "MESSAGE_" + reason);
    equal(event.metadata.mid, message.mid);
    ok(!JSON.stringify(event).includes("removed"));
    await rejects(events([healthy, { message, recipient: { id: "999" } }]));
  }
});

test("Instagram text counts UTF-8 bytes before dispatch", async () => {
  const f = fixture("instagram", eligible);
  const text = "ع".repeat(500);
  const error = { code: "META_TEXT" };
  for (const fields of [{}, { commentId }]) {
    await f.send({ ...fields, text });
    await rejects(f.send({ ...fields, text: text + "ع" }), error);
    await rejects(f.send({ ...fields, text: text + "a" }), error);
  }
  equal(f.calls.length, 2);
  equal(f.scopes.length, 2);
  await f.send({ commentId, type: "COMMENT", text: text + "ع" });
  const page = fixture("messenger");
  await page.send({ text: "ع".repeat(2000) });
  await rejects(page.send({ text: "ع".repeat(2001) }), error);
  equal(page.calls.length, 1);
});

test("Instagram media limits and formats before dispatch", async () => {
  for (const [type, mimeType, max] of [
    ["DOCUMENT", "application/pdf", 25_000_000],
    ["IMAGE", "image/png", 8_000_000],
    ["AUDIO", "audio/aac", 25_000_000],
    ["VIDEO", "video/mp4", 25_000_000],
  ]) {
    const f = fixture();
    const send = (sizeBytes, mime = mimeType) =>
      f.send(media({ type, url, mimeType: mime, sizeBytes }));
    await send(max);
    await rejects(send(max + 1), { code: "META_MEDIA" });
    await rejects(send(1, "application/zip"), { code: "META_MEDIA" });
    await rejects(send(50_000_000, "application/zip"), { code: "META_MEDIA" });
    equal(f.calls.length, 1);
    equal(f.scopes.length, 1);
  }
});
