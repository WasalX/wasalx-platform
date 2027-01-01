import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  createTikTokAdapter,
  validateTikTokConfig,
  TIKTOK_CHANNEL_CAPABILITIES,
} from "../services/connector-worker/dist/packages/connectors/src/tiktok/index.js";

const now = 1701090882000;
const binding = {
  tenantId: "tenant",
  connectionId: "connection",
  appId: "app",
  businessId: "shop",
};
const account = {
  ...binding,
  signupRegion: "REST_OF_WORLD",
  ownerOver18: true,
  hasAdvancedAccess: true,
  businessMessagingApproved: true,
  privacyReviewPassed: true,
  expiresAtMs: now + 60000,
  accessToken: "synthetic-access",
  appSecret: "synthetic-signing",
  scope:
    "message.list.read,user.account.type,message.list.manage,message.list.send",
};
const address = (value) => ({ type: "EXTERNAL_ID", value });
const outgoing = {
  provider: "tiktok",
  id: "local",
  externalId: "pending",
  conversationId: "room+1=",
  direction: "OUTBOUND",
  sentAt: new Date(now).toISOString(),
  sender: address("shop"),
  recipients: [address("peer")],
  type: "TEXT",
  text: "Hello",
};
const reservation = (request) => ({
  ...request,
  userInitiated: true,
  peerRegionAllowed: true,
  lastInboundAtMs: now - 10000,
  slot: 10,
  imageSend: true,
  ownedAssetId: request.assetId,
});
function setup(overrides = {}) {
  const calls = [];
  const adapter = new MessagingAdapterRegistry().registerCanonicalAdapter(
    createTikTokAdapter({
      account,
      now: () => now,
      reserveReply: async (request) => reservation(request),
      transport: async (url, init) => {
        calls.push({ url, ...init, body: JSON.parse(init.body) });
        return Response.json({
          code: 0,
          data: { message: { message_id: "accepted" } },
        });
      },
      ...overrides,
    }),
  );
  return { adapter, calls };
}
function event(content = {}, outer = {}) {
  return JSON.stringify(
    {
      client_key: "app",
      user_openid: "shop",
      event: "im_receive_msg",
      create_time: now / 1000,
      content: JSON.stringify({
        message_id: "m1",
        timestamp: now - 1000,
        conversation_id: "room+1=",
        from_user: { id: "peer", role: "personal_account" },
        to_user: { id: "shop", role: "business_account" },
        unique_identifier: "peer",
        type: "text",
        text: { body: "مرحبا" },
        ...content,
      }),
      ...outer,
    },
    null,
    2,
  );
}
function sign(raw, t = now / 1000) {
  const mac = createHmac("sha256", account.appSecret)
    .update(String(t))
    .update(".")
    .update(raw)
    .digest("hex");
  return new Headers({ "tiktok-signature": `t=${t},s=${mac}` });
}

test("registered adapter authenticates exact bytes and maps the peer, account and millisecond instant", async () => {
  const { adapter } = setup();
  assert.deepEqual(adapter.capabilities, TIKTOK_CHANNEL_CAPABILITIES);
  assert.equal(adapter.provider, "tiktok");
  assert.equal(adapter.channelType, "TIKTOK");
  assert.equal(
    adapter.capabilities.regionalAvailability,
    "REGIONAL_RESTRICTED",
  );
  assert.equal(adapter.capabilities.userInitiatedOnly, true);
  const raw = Buffer.from(event());
  assert.equal(await adapter.verifyWebhook(raw, sign(raw)), true);
  assert.deepEqual(await adapter.normalizeWebhookEvents(raw, sign(raw)), [
    {
      type: "MESSAGE",
      message: {
        provider: "tiktok",
        direction: "INBOUND",
        id: "m1",
        externalId: "m1",
        conversationId: "room+1=",
        sender: address("peer"),
        recipients: [address("shop")],
        type: "TEXT",
        text: "مرحبا",
        sentAt: "2023-11-27T13:14:41.000Z",
      },
    },
  ]);
});

test("both entry points reject tampering, stale deliveries, wrong accounts, restricted and ambiguous events", async () => {
  const { adapter } = setup();
  const raw = event();
  const duplicate = sign(raw);
  duplicate.append("TikTok-Signature", duplicate.get("TikTok-Signature"));
  for (const [payload, headers = sign(payload)] of [
    [raw, new Headers()],
    [raw, duplicate],
    [JSON.parse(raw), sign(raw)],
    [raw + " ", sign(raw)],
    [raw, sign(raw, now / 1000 - 301)],
    [raw, sign(raw, now / 1000 + 301)],
    [event({}, { client_key: "another" })],
    [event({}, { user_openid: "another" })],
    [event({}, { event: "im_send_msg" })],
    [event({}, { event: "im_receive_msg_eu" })],
    [event({ to_user: { id: "another", role: "business_account" } })],
    [event({ unique_identifier: "another" })],
    [event({ auto_message_type: "AUTO_REPLY" })],
    [event({ image: { media_id: "x" } })],
    [event({}, { content: "{" })],
    [Buffer.from([255])],
  ]) {
    assert.equal(await adapter.verifyWebhook(payload, headers), false);
    await assert.rejects(adapter.normalizeWebhookEvents(payload, headers), {
      code: "TIKTOK_INVALID_WEBHOOK",
    });
  }
});

test("maps provider media IDs without URLs, Q&A cards and answer identifiers", async () => {
  const { adapter, calls } = setup();
  async function receive(type, value) {
    const raw = event({ text: undefined, type, ...value });
    return (await adapter.normalizeWebhookEvents(raw, sign(raw)))[0].message;
  }
  for (const type of ["image", "video"]) {
    const m = await receive(type, { [type]: { media_id: "media" } });
    assert.deepEqual(m.mediaAttachments, [
      { type: type.toUpperCase(), providerMediaId: "media" },
    ]);
  }
  const post = await receive("share_post", {
    share_post: { video_id: "item", embed_url: "https://example.invalid/" },
  });
  const metadata = { kind: "SHARE_POST" };
  assert.deepEqual(post.mediaAttachments, [
    { type: "OTHER", providerMediaId: "item", metadata },
  ]);
  await adapter.sendCanonicalMessage(card("QA_BUTTON_CARD", "Yes"));
  const id = calls[0].body.template.buttons[0].id;
  assert.equal(id, "option one");
  const template = {
    type: "qa_button_card",
    elements: [{ title: "OK?", buttons: [{ type: "REPLY", text: "Yes", id }] }],
  };
  assert.deepEqual(
    (await receive("template", { template })).interactive,
    template,
  );
  const answer = { reply_source_msg_id: "m2", reply_source_unique_id: id };
  const text = { body: "Yes" };
  const m = await receive("text", { text, reply_source_payload: answer });
  assert.equal(m.type, "CHOICE");
  assert.deepEqual(m.interactive, answer);
});

test("unapproved accounts and missing permissions fail closed, including extra US reviews", () => {
  assert.throws(
    () => validateTikTokConfig({ account }),
    /authorization required/,
  );
  for (const invalid of [
    { scope: "message.list.send" },
    { appSecret: "" },
    { appSecret: "secret://synthetic/app" },
    { accessToken: "secret://synthetic/access" },
    { ownerOver18: false },
    { hasAdvancedAccess: false },
    { businessMessagingApproved: false },
    { privacyReviewPassed: false },
    { signupRegion: "EEA" },
    { signupRegion: "UK" },
    { signupRegion: "CH" },
    { signupRegion: "UNKNOWN" },
    { signupRegion: "US", usReviewPassed: true },
    { signupRegion: "US", usdsAddendumSigned: true },
  ])
    assert.throws(
      () => setup({ account: { ...account, ...invalid } }),
      /authorization required/,
    );
  const us = {
    signupRegion: "US",
    usReviewPassed: true,
    usdsAddendumSigned: true,
  };
  setup({ account: { ...account, ...us } });
});

const media = (attachment) => ({
  ...outgoing,
  type: "MEDIA",
  text: undefined,
  mediaAttachments: [attachment],
});
const image = media({ type: "IMAGE", providerMediaId: "upload" });
const post = media({
  type: "OTHER",
  providerMediaId: "own",
  metadata: { kind: "SHARE_POST" },
});
const card = (type, title, id = "option one") => ({
  ...outgoing,
  type: "TEMPLATE",
  text: undefined,
  interactive: {
    type,
    title: "Choose",
    buttons: [{ type: "REPLY", title, id }],
  },
});

test("sends only the documented POST fields and reads the provider message ID", async () => {
  const { adapter, calls } = setup();
  const button = card("QA_BUTTON_CARD", "Yes"),
    link = card("QA_LINK_CARD", "a".repeat(40));
  for (const [input, expected] of [
    [outgoing, { message_type: "TEXT", text: { body: "Hello" } }],
    [image, { message_type: "IMAGE", image: { media_id: "upload" } }],
    [post, { message_type: "SHARE_POST", share_post: { item_id: "own" } }],
    [button, { message_type: "TEMPLATE", template: button.interactive }],
    [link, { message_type: "TEMPLATE", template: link.interactive }],
  ]) {
    const sent = await adapter.sendCanonicalMessage({
      ...input,
      metadata: { arbitrary: "discard" },
    });
    assert.equal(sent.externalId, "accepted");
    const call = calls.pop();
    assert.equal(
      call.url,
      "https://business-api.tiktok.com/open_api/v1.3/business/message/send/",
    );
    assert.equal(call.method, "POST");
    assert.equal(call.redirect, "error");
    assert.equal(call.headers["Access-Token"], account.accessToken);
    assert.ok(call.signal instanceof AbortSignal);
    assert.deepEqual(call.body, {
      business_id: "shop",
      recipient_type: "CONVERSATION",
      recipient: "room+1=",
      ...expected,
    });
  }
});

test("denies mismatched reservations, stale windows, missing media grants and spoofed eligibility", async () => {
  for (const denied of [
    { tenantId: "other" },
    { connectionId: "other" },
    { businessId: "other" },
    { appId: "other" },
    { peerId: "other" },
    { messageId: "other" },
    { conversationId: "other" },
    { kind: "SHARE_POST" },
    { slot: 11 },
    { slot: 0 },
    { userInitiated: false },
    { peerRegionAllowed: false },
    { lastInboundAtMs: now + 1 },
    { lastInboundAtMs: now - 172800000 },
    { imageSend: false },
    { ownedAssetId: "other" },
  ]) {
    const { adapter, calls } = setup({
      reserveReply: async (req) => ({ ...reservation(req), ...denied }),
    });
    await assert.rejects(
      adapter.sendCanonicalMessage({
        ...image,
        metadata: { userInitiated: true, imageSend: true },
      }),
      { code: "TIKTOK_REPLY_DENIED" },
    );
    assert.equal(calls.length, 0);
  }
});
test("reservation sees only the scoped target and asset, never secrets or message metadata", async () => {
  let observed;
  const { adapter, calls } = setup({
    reserveReply: async (req) => {
      observed = req;
      return { ...reservation(req), ownedAssetId: "foreign" };
    },
  });
  const spoofed = { ...post, metadata: { ownedAssetId: "own" } };
  await assert.rejects(adapter.sendCanonicalMessage(spoofed), {
    code: "TIKTOK_REPLY_DENIED",
  });
  assert.deepEqual(observed, {
    ...binding,
    conversationId: "room+1=",
    peerId: "peer",
    messageId: "local",
    kind: "SHARE_POST",
    assetId: "own",
  });
  assert.equal(calls.length, 0);
});

test("refuses unsupported content and destinations before reserving", async () => {
  let attempts = 0;
  const { adapter, calls } = setup({ reserveReply: async () => attempts++ });
  for (const input of [
    { ...outgoing, direction: "INBOUND" },
    { ...outgoing, sender: address("elsewhere") },
    { ...outgoing, recipients: [address("a"), address("b")] },
    { ...outgoing, text: "a".repeat(6001) },
    { ...image, text: "caption" },
    media({
      type: "IMAGE",
      providerMediaId: "1",
      url: "https://example.invalid",
    }),
    card("QA_BUTTON_CARD", "a".repeat(21)),
    card("QA_LINK_CARD", "Yes", "x".repeat(41)),
    card("QA_BUTTON_CARD", "Yes", "x\ny"),
    card("QA_BUTTON_CARD", "Yes", " "),
    card("other", "x"),
  ])
    await assert.rejects(adapter.sendCanonicalMessage(input), {
      code: "TIKTOK_REPLY_DENIED",
    });
  assert.equal(attempts, 0);
  assert.equal(calls.length, 0);
});
test("invalid, oversized and ambiguous responses are redacted and never retried", async () => {
  for (const response of [
    new Response("private", { status: 429 }),
    new Response("x".repeat(65537)),
    Response.json({ code: 0, data: {} }),
    Response.json({ code: 1, message: "private" }),
    null,
  ]) {
    let calls = 0;
    const { adapter } = setup({
      transport: async () => {
        calls++;
        if (!response) throw new Error("private");
        return response;
      },
    });
    await assert.rejects(adapter.sendCanonicalMessage(outgoing), {
      message: "TikTok delivery unconfirmed",
      retryable: false,
      outcomeKnown: false,
    });
    assert.equal(calls, 1);
  }
});

test("expiry and a stalled reservation cannot dispatch a late POST", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expired = setup({ now: () => account.expiresAtMs });
  assert.equal(
    await expired.adapter.verifyWebhook(event(), sign(event())),
    false,
  );
  await assert.rejects(expired.adapter.sendCanonicalMessage(outgoing), {
    code: "TIKTOK_REPLY_DENIED",
  });
  const pending = Promise.withResolvers();
  const { adapter, calls } = setup({ reserveReply: () => pending.promise });
  const send = adapter.sendCanonicalMessage(outgoing);
  t.mock.timers.tick(15000);
  await assert.rejects(send, { code: "TIKTOK_REPLY_DENIED" });
  pending.resolve(reservation({}));
  assert.equal(calls.length, 0);
});
test("an unresponsive transport is aborted and treated as uncertain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const { adapter } = setup({
    transport: (_, init) => {
      started.resolve(init.signal);
      return new Promise(() => {});
    },
  });
  const send = adapter.sendCanonicalMessage(outgoing);
  const signal = await started.promise;
  t.mock.timers.tick(15000);
  await assert.rejects(send, { code: "TIKTOK_OUTCOME_UNKNOWN" });
  assert.equal(signal.aborted, true);
});
