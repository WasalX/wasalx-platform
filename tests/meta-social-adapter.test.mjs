import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  validateInstagramConfig,
  validateMessengerConfig,
  INSTAGRAM_CHANNEL_CAPABILITIES,
  MESSENGER_CHANNEL_CAPABILITIES,
  createInstagramAdapter,
  createMessengerAdapter,
  MessagingAdapterRegistry,
} from "../services/connector-worker/dist/packages/connectors/src/index.js";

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
const runtime = {
  resolveSecret: async () => ({
    appSecret: "fixture",
    verifyToken: "verify",
    accessToken: "synthetic",
  }),
  now: () => now,
};
const dm = { lastInboundAtMs: now - day + 1 };
function fixture(provider = "instagram", policy = dm, overrides = {}) {
  const calls = [],
    scopes = [];
  const settings = {
    ...config,
    ...runtime,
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
      ? createInstagramAdapter(settings)
      : createMessengerAdapter({ ...settings, authMode: "PAGE_OAUTH" });
  const registry = new MessagingAdapterRegistry();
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
    const bytes = Buffer.from(
      JSON.stringify({
        object: provider === "instagram" ? provider : "page",
        entry: [{ id: accountId, time: now, messaging, ...extra }],
      }),
    );
    return adapter.normalizeWebhookEvents(bytes, signed(bytes));
  }
  return { adapter, factory, events, send, calls, scopes };
}
function signed(bytes) {
  return new Headers({
    "x-hub-signature-256":
      "sha256=" + createHmac("sha256", "fixture").update(bytes).digest("hex"),
  });
}
test("validate connection rows before injecting credentials", () => {
  const page = { ...config, authMode: "PAGE_OAUTH" };
  assert.deepEqual(validateInstagramConfig(config), config);
  assert.deepEqual(validateMessengerConfig(page), page);
  assert.throws(() => validateInstagramConfig(page));
  assert.throws(() => validateMessengerConfig(config));
  assert.throws(() => validateMessengerConfig({ ...page, accessToken: "raw" }));
  assert.deepEqual(
    fixture().adapter.capabilities,
    INSTAGRAM_CHANNEL_CAPABILITIES,
  );
  assert.deepEqual(
    fixture("messenger").adapter.capabilities,
    MESSENGER_CHANNEL_CAPABILITIES,
  );
});
test("exact signatures, subscription token and connection ownership", async () => {
  const { adapter, factory, events } = fixture();
  const raw = Buffer.from(JSON.stringify({ text }, null, 2));
  const signature = signed(raw);
  assert.equal(await adapter.verifyWebhook(raw, signature), true);
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]);
  assert.equal(await adapter.verifyWebhook(bom, signature), false);
  assert.equal(await adapter.verifyWebhook(bom, signed(bom)), true);
  const invalid = Buffer.from([0xff]);
  assert.equal(await adapter.verifyWebhook(invalid, signed(invalid)), false);
  const compact = JSON.stringify({ text });
  assert.equal(await adapter.verifyWebhook(compact, signature), false);
  const hex = signature.get("x-hub-signature-256").slice(7);
  for (const value of [
    "",
    hex,
    "sha512=" + hex,
    "sha256=" + hex + "00",
    "sha256=" + "0".repeat(64),
  ]) {
    const headers = new Headers({ "x-hub-signature-256": value });
    await assert.rejects(adapter.normalizeWebhookEvents(raw, headers), {
      code: "META_SIGNATURE",
    });
  }
  const query = new URLSearchParams(
    "hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42",
  );
  assert.equal(await factory.verifyChallenge(query), "42");
  query.set("hub.verify_token", "wrong");
  assert.equal(await factory.verifyChallenge(query), null);
  assert.throws(() => fixture("instagram", dm, { tenantId: "other" }), {
    code: "META_CONFIG",
  });
  await assert.rejects(events([], { id: "999" }));
  await assert.rejects(
    events([{ recipient: { id: "999" }, message: { mid: "m", text } }]),
  );
  await assert.rejects(events([{ message: { text } }]));
});

test("Instagram replay, story and media, reactions, reads and comment identity", async () => {
  const { events, adapter } = fixture();
  assert.equal(
    adapter.capabilities.privateReplyFromCommentWindowSeconds,
    604800,
  );
  const rows = [
    {
      message: {
        mid: "m",
        text,
        reply_to: { story: { id: "42" } },
        attachments: [{ type: "image", payload: { url } }],
      },
    },
    { reaction: { mid: "m", action: "react", emoji: "❤️" } },
    { read: { mid: "m" } },
  ];
  const from = { id: peer },
    media = { id: "101" };
  const value = { id: commentId, text, from, media };
  const batch = () => events(rows, { changes: [{ field: "comments", value }] });
  const first = await batch();
  assert.deepEqual(await batch(), first);
  const [comment, story, reaction, read] = first;
  assert.equal(comment.message.commentId, commentId);
  assert.equal(comment.message.metadata.mediaId, "101");
  assert.equal(comment.message.text, text);
  assert.equal(story.message.type, "STORY_REPLY");
  assert.equal(story.message.replyToExternalId, "42");
  assert.equal(story.message.mediaAttachments[0].url, url);
  assert.equal(reaction.message.metadata.reaction, "❤️");
  assert.equal(read.receipt.externalMessageId, "m");
  assert.equal(read.receipt.status, "READ");
});

test("Messenger postbacks, quick replies and cumulative receipts", async () => {
  const { events } = fixture("messenger");
  const [button, quick, receipt, delivery, read] = await events([
    { postback: { title: text, payload: "A" } },
    { message: { mid: "m", text, quick_reply: { payload: "B" } } },
    { delivery: { mids: ["sent"], watermark: now }, timestamp: undefined },
    { read: { watermark: now } },
  ]);
  assert.equal(button.message.interactive.payload, "A");
  assert.equal(quick.message.interactive.payload, "B");
  assert.equal(receipt.receipt.status, "DELIVERED");
  assert.equal(delivery.metadata.watermark, now);
  assert.equal(read.metadata.status, "READ");
  assert.notEqual(delivery.eventId, read.eventId);
});

test("Instagram Login and linked Page routes, private reply reservation", async () => {
  const commentCreatedAtMs = now - 7 * day + 1;
  const eligible = { ...dm, commentCreatedAtMs, privateReplyAvailable: true };
  const linked = { authMode: "PAGE_OAUTH", pageId: "88" };
  const { send, calls, scopes } = fixture("instagram", eligible, linked);
  await send();
  await send({ commentId });
  await send({ commentId, type: "COMMENT" });
  const base = "https://graph.facebook.com/v27.0/";
  assert.deepEqual(
    calls.map((c) => c.path),
    [base + "88/messages", base + "88/messages", base + "789/replies"],
  );
  assert.deepEqual(calls[1].body, {
    recipient: { comment_id: commentId },
    message: { text },
  });
  assert.deepEqual(calls[2].body, { message: text });
  assert.equal(scopes[1].operation, "PRIVATE_REPLY");
  assert.equal(scopes[1].commentId, commentId);
  for (const policy of [
    { privateReplyAvailable: true, commentCreatedAtMs: now - 7 * day },
    { commentCreatedAtMs: now },
  ]) {
    await assert.rejects(fixture("instagram", policy).send({ commentId }), {
      code: "META_POLICY",
    });
  }
  const login = fixture("instagram", eligible);
  await login.send({
    type: "MEDIA",
    text: undefined,
    mediaAttachments: [{ type: "IMAGE", url }],
  });
  assert.equal(
    login.calls[0].path,
    "https://graph.instagram.com/v27.0/123/messages",
  );
  assert.equal(login.calls[0].body.message.attachment.payload.url, url);
  await login.send({ commentId });
  assert.equal(login.calls[1].path, login.calls[0].path);
  await login.send({
    type: "REACTION",
    text: undefined,
    replyToExternalId: "m",
    metadata: { action: "react", reaction: "❤️" },
  });
  assert.equal(login.calls[2].body.payload.message_id, "m");
});

test("trusted window only, approved human tag only, no automatic resend", async () => {
  for (const provider of ["instagram", "messenger"]) {
    for (const lastInboundAtMs of [now - day, now + 1, undefined]) {
      const f = fixture(provider, { lastInboundAtMs });
      await assert.rejects(f.send({ metadata: { lastInboundAtMs: now } }), {
        code: "META_POLICY",
      });
      assert.equal(f.calls.length, 0);
    }
  }
  const metadata = { messageTag: "HUMAN_AGENT" };
  const approved = (lastInboundAtMs) =>
    fixture("messenger", { lastInboundAtMs, humanAgentApproved: true });
  const f = approved(now - day);
  await f.send({ metadata });
  assert.equal(f.calls[0].body.messaging_type, "MESSAGE_TAG");
  assert.equal(f.scopes[0].humanAgentRequested, true);
  await assert.rejects(fixture("messenger").send({ metadata }));
  await assert.rejects(f.send({ metadata: { messageTag: "ACCOUNT_UPDATE" } }));
  await assert.rejects(approved(now - 7 * day).send({ metadata }));
  assert.equal(f.calls.length, 1);
});

test("simulated Messenger buttons, quick replies and saved dispatch replay", async () => {
  const options = [{ title: text, payload: "A" }];
  const f = fixture("messenger");
  for (const kind of ["QUICK_REPLY", "BUTTON"])
    await f.send({ type: "CHOICE", interactive: { kind, options } });
  const [quick, button] = f.calls;
  assert.equal(quick.path, "https://graph.facebook.com/v27.0/123/messages");
  assert.equal(quick.body.messaging_type, "RESPONSE");
  assert.equal(quick.body.message.quick_replies[0].title, text);
  const { buttons } = button.body.message.attachment.payload;
  assert.equal(buttons[0].type, "postback");
  assert.equal(quick.redirect, "error");
  assert.ok(quick.signal && quick.dispatcher);
  assert.equal(quick.headers.Authorization, "Bearer synthetic");
  let result;
  const replay = fixture("messenger", dm, {
    authorizeAndSend: async (scope, dispatch) => (result ??= dispatch(dm)),
  });
  assert.equal((await replay.send()).externalId, "sent");
  await replay.send();
  assert.equal(replay.calls.length, 1);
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
    await assert.rejects(
      fixture("instagram", dm, overrides).send(),
      (e) => e.retryable === false && !e.stack.includes("private-token"),
    );
  }
});
