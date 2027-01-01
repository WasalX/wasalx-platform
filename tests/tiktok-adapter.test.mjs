import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { MediaService } from "../services/connector-worker/dist/packages/core/src/media.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  createTikTokAdapter,
  validateTikTokConfig,
  TIKTOK_CHANNEL_CAPABILITIES,
} from "../services/connector-worker/dist/packages/connectors/src/tiktok/index.js";

const now = 1701090882000;
const binding = {
  tenantId: "tenant",
  revisionId: "revision",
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
  image:
    request.kind === "IMAGE"
      ? {
          approved: true,
          scanState: "CLEAN",
          expiresAtMs: now + 60000,
          conversationType: "SINGLE",
          asset: { source: "UPLOADED", uploadedAtMs: now - 10 },
        }
      : undefined,
});
const capability = (allowed = true) =>
  Response.json({
    code: 0,
    data: {
      capability_infos: [
        { capability_type: "IMAGE_SEND", capability_result: allowed },
      ],
    },
  });
function setup(overrides = {}) {
  const calls = [];
  const adapter = new MessagingAdapterRegistry().registerCanonicalAdapter(
    createTikTokAdapter({
      account,
      now: () => now,
      reserveReply: async (request) => reservation(request),
      transport: async (url, init) => {
        if (init.method === "GET") {
          calls.push({ url, ...init });
          return capability();
        }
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
    { revisionId: undefined },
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
    if (input === image) {
      const check = calls.pop();
      assert.equal(check.method, "GET");
      assert.equal(
        new URL(check.url).searchParams.get("conversation_type"),
        "SINGLE",
      );
    }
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
    { revisionId: "other" },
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
    { image: undefined },
    {
      image: {
        ...reservation({ kind: "IMAGE" }).image,
        asset: { source: "UPLOADED", uploadedAtMs: now - 30 * 86400000 },
      },
    },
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

const local = media({ type: "IMAGE", metadata: { mediaObjectId: "stored" } });
const png = Buffer.from("89504e470d0a1a0a", "hex");
const mp4 = Buffer.from("0000ftyp0000");
const base = "https://business-api.tiktok.com/open_api/v1.3/business/message/";
function approved(req, bytes = png) {
  const grant = reservation(req);
  grant.image.conversationType = "STRANGER";
  grant.image.asset = {
    source: "LOCAL",
    mediaObjectId: "stored",
    mimeType: "image/png",
    bytes,
    byteSize: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return grant;
}

test("a single reservation gates IMAGE_SEND, multipart upload and the existing dispatch", async () => {
  const calls = [];
  const bytes = Buffer.from(png);
  const { adapter } = setup({
    reserveReply: async (req) => {
      calls.push(req);
      return approved(req, bytes);
    },
    transport: async (url, init) => {
      calls.push({ url, ...init });
      bytes.fill(0);
      if (init.method === "GET") return capability();
      if (init.body instanceof FormData)
        return Response.json({ code: 0, data: { media_id: "uploaded" } });
      return Response.json({
        code: 0,
        data: { message: { message_id: "sent" } },
      });
    },
  });
  const sent = await adapter.sendCanonicalMessage(local);
  assert.equal(sent.externalId, "sent");
  assert.equal(calls.length, 4);
  const [req, check, upload, send] = calls;
  assert.deepEqual(req, {
    ...binding,
    messageId: "local",
    conversationId: "room+1=",
    peerId: "peer",
    kind: "IMAGE",
    imageSource: "LOCAL",
    assetId: "stored",
  });
  assert.equal(
    check.url,
    base +
      "capabilities/get/?business_id=shop&conversation_id=room%2B1%3D&conversation_type=STRANGER&capability_types=%5B%22IMAGE_SEND%22%5D",
  );
  for (const call of [check, upload, send]) {
    assert.equal(call.headers["Access-Token"], account.accessToken);
    assert.equal(call.redirect, "error");
    assert.equal(call.signal, check.signal);
  }
  assert.equal(upload.method, "POST");
  assert.equal(upload.url, base + "media/upload/");
  assert.deepEqual(
    [...upload.body.keys()],
    ["business_id", "media_type", "file"],
  );
  assert.equal(upload.body.get("business_id"), "shop");
  assert.equal(upload.body.get("media_type"), "IMAGE");
  const file = upload.body.get("file");
  assert.equal(file.type, "image/png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.equal(send.url, base + "send/");
  assert.deepEqual(JSON.parse(send.body), {
    business_id: "shop",
    recipient: "room+1=",
    recipient_type: "CONVERSATION",
    message_type: "IMAGE",
    image: { media_id: "uploaded" },
  });
});

test("unapproved, stale, swapped or corrupted media never reaches the network", async () => {
  for (const change of [
    { approved: false },
    { scanState: "INFECTED" },
    { expiresAtMs: now },
    { conversationType: "GROUP" },
    ...[
      { mediaObjectId: "foreign" },
      { byteSize: 3_000_001 },
      { byteSize: 1 },
      { mimeType: "image/jpeg" },
      { mimeType: "image/gif" },
      { sha256: "0".repeat(64) },
    ].map((asset) => ({ asset })),
  ]) {
    const { adapter, calls } = setup({
      reserveReply: async (req) => {
        const grant = approved(req);
        if (change.asset) Object.assign(grant.image.asset, change.asset);
        else Object.assign(grant.image, change);
        return grant;
      },
    });
    await assert.rejects(adapter.sendCanonicalMessage(local), {
      code: "TIKTOK_REPLY_DENIED",
    });
    assert.equal(calls.length, 0);
  }
});

test("capability and upload failures or expiry stop the chain without retries or leaks", async () => {
  const expired = Response.json({ code: 0, data: { media_id: "id" } });
  for (const responses of [
    [capability(false)],
    [capability("true")],
    [
      Response.json({
        code: 0,
        data: {
          capability_infos: [
            { capability_type: "FOLLOW_WELCOME", capability_result: true },
          ],
        },
      }),
    ],
    [new Response("x".repeat(65537))],
    [capability(), Response.json({ code: 1, message: "private" })],
    [
      capability(),
      Response.json({ code: 0, data: { media_id: "https://example.invalid" } }),
    ],
    [capability(), new Response("private", { status: 307 })],
    [capability(), expired],
  ]) {
    let calls = 0,
      clock = now;
    const { adapter } = setup({
      now: () => clock,
      reserveReply: async (req) => ({
        ...approved(req),
        lastInboundAtMs: now - 172799999,
      }),
      transport: async () => {
        const response = responses[calls++];
        if (response === expired) clock++;
        return response;
      },
    });
    await assert.rejects(adapter.sendCanonicalMessage(local), {
      message: "TikTok reply not authorized",
      retryable: false,
    });
    assert.equal(calls, responses.length);
  }
});

const origin = "https://synthetic.tiktokcdn.com";
const signedUrl = origin + "/attachment?signature=private";
function incoming(type = "video") {
  return event({
    type,
    text: undefined,
    message_id: "raw+message==",
    [type]: { media_id: "opaque+id=" },
  });
}
function receiver({
  override,
  url = signedUrl,
  response,
  scan = "CLEAN",
  downloadOrigin = origin,
} = {}) {
  const calls = [],
    scans = [],
    stores = [],
    claims = [];
  const service = new MediaService(
    {
      scan: async (bytes, mime) => {
        scans.push({ bytes, mime });
        return { state: scan, engine: "synthetic" };
      },
    },
    { put: async (key) => stores.push(key) },
    {
      findByHash: async () => null,
      reserve: async (record) => ({ ...record, scanState: "STAGING" }),
      promote: async (record) => ({ ...record, id: "clean-object" }),
    },
  );
  const adapter = createTikTokAdapter({
    now: () => now,
    account,
    reserveReply: async () => null,
    inboundMedia: {
      service,
      downloadOrigin,
      claim: async (req) => {
        claims.push(req);
        return {
          ...req,
          userInitiated: true,
          peerRegionAllowed: true,
          conversationType: "SINGLE",
          retentionDays: 30,
          ...override,
        };
      },
    },
    transport: async (target, init) => {
      calls.push({ target, ...init });
      if (target.startsWith(base + "capabilities/")) return capability();
      if (target === base + "media/download/")
        return Response.json({ code: 0, data: { download_url: url } });
      return response;
    },
  });
  return {
    claims,
    calls,
    scans,
    stores,
    ingest: (raw = incoming(), headers = sign(raw)) =>
      adapter.ingestWebhookMedia(raw, headers),
  };
}
const rejected = {
  message: "TikTok media rejected",
  code: "TIKTOK_MEDIA_REJECTED",
  retryable: false,
};
test("only a verified, claimed inbound image or video reaches the tenant scanner and private store", async () => {
  for (const [type, bytes, mime] of [
    ["image", png, "image/png"],
    ["video", mp4, "video/mp4"],
  ]) {
    const { claims, calls, scans, stores, ingest } = receiver({
      response: new Response(bytes, { headers: { "Content-Type": mime } }),
    });
    assert.deepEqual(await ingest(incoming(type)), {
      mediaObjectId: "clean-object",
    });
    assert.deepEqual(claims, [
      {
        ...binding,
        kind: type.toUpperCase(),
        conversationId: "room+1=",
        messageId: "raw+message==",
        assetId: "opaque+id=",
        peerId: "peer",
      },
    ]);
    if (type === "image")
      assert.ok(calls.shift().target.startsWith(base + "capabilities/get/?"));
    assert.equal(calls.length, 2);
    const [lookup, get] = calls;
    assert.equal(lookup.method, "POST");
    assert.deepEqual(JSON.parse(lookup.body), {
      business_id: "shop",
      message_id: "raw+message==",
      conversation_id: "room+1=",
      media_id: "opaque+id=",
      media_type: type.toUpperCase(),
    });
    assert.equal(lookup.headers["Access-Token"], account.accessToken);
    assert.equal(get.target, signedUrl);
    assert.equal(get.method, "GET");
    assert.deepEqual(get.headers, { "x-user": account.accessToken });
    assert.equal(get.redirect, "error");
    assert.deepEqual(scans, [{ bytes: new Uint8Array(bytes), mime }]);
    assert.equal(stores.length, 1);
    assert.match(stores[0], /^tenant\/sha256\//);
  }
});

test("unverified, non-media and mismatched claims cannot initiate requests", async () => {
  const { ingest, calls, claims } = receiver();
  await assert.rejects(ingest(incoming(), sign(incoming("image"))), rejected);
  await assert.rejects(ingest(event()), rejected);
  await assert.rejects(
    ingest(
      event({
        type: "share_post",
        text: undefined,
        share_post: { video_id: "post" },
      }),
    ),
    rejected,
  );
  assert.deepEqual([calls.length, claims.length], [0, 0]);
  for (const override of [
    ...[
      ...Object.keys(binding),
      "messageId",
      "assetId",
      "conversationId",
      "peerId",
    ].map((key) => ({ [key]: "other" })),
    { kind: "IMAGE" },
    { userInitiated: false },
    { peerRegionAllowed: false },
    { retentionDays: 0 },
  ]) {
    const denied = receiver({ override });
    await assert.rejects(denied.ingest(), rejected);
    assert.equal(denied.calls.length, 0);
  }
});

test("the temporary URL and token stay confined to one reviewed HTTPS origin", async () => {
  for (const downloadOrigin of [
    "https://example.invalid",
    origin + "/path",
    "http://synthetic.tiktokcdn.com",
    origin + ".example.invalid",
  ]) {
    assert.throws(() => receiver({ downloadOrigin }), /authorization required/);
  }
  for (const url of [
    "http://synthetic.tiktokcdn.com/file",
    "blob:" + signedUrl,
    origin + ".example.invalid/file",
    "https://other.tiktokcdn.com/file",
    "https://user@synthetic.tiktokcdn.com/file",
    signedUrl + "#private",
    origin + ":444/file",
  ]) {
    const { calls, ingest } = receiver({ url });
    await assert.rejects(ingest(), rejected);
    assert.equal(calls.length, 1);
  }
});

test("redirects, oversized or mismatched bodies and unsafe scans never publish bytes", async () => {
  const headers = { "content-type": "video/mp4" };
  for (const response of [
    new Response(null, { status: 302 }),
    new Response(mp4, {
      headers: { ...headers, "content-length": "50000001" },
    }),
    new Response(mp4, { headers: { ...headers, "content-length": "42" } }),
    new Response(png, { headers }),
    new Response(mp4, { headers: { "content-type": "image/png" } }),
    new Response(null, { headers }),
  ]) {
    const { ingest, stores, scans } = receiver({ response });
    await assert.rejects(ingest(), rejected);
    assert.deepEqual([stores.length, scans.length], [0, 0]);
  }
  for (const scan of ["INFECTED", "ERROR"]) {
    const { ingest, stores, scans } = receiver({
      response: new Response(mp4, { headers }),
      scan,
    });
    await assert.rejects(ingest(), rejected);
    assert.deepEqual([stores.length, scans.length], [0, 1]);
  }
});

test("an expired capability request cannot start a late upload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers(),
    started = Promise.withResolvers();
  let calls = 0;
  const { adapter } = setup({
    reserveReply: async (req) => approved(req),
    transport: async (_, init) => {
      calls++;
      started.resolve(init.signal);
      return pending.promise;
    },
  });
  const send = adapter.sendCanonicalMessage(local);
  const signal = await started.promise;
  t.mock.timers.tick(15000);
  await assert.rejects(send, { code: "TIKTOK_REPLY_DENIED" });
  assert.equal(signal.aborted, true);
  pending.resolve(capability());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
});

test("JPEG at the provider limit uploads with the approved MIME type", async () => {
  const bytes = Buffer.alloc(3000000);
  bytes.set([255, 216, 255]);
  let file;
  const { adapter } = setup({
    reserveReply: async (req) => {
      const grant = approved(req, bytes);
      grant.image.asset.mimeType = "image/jpeg";
      return grant;
    },
    transport: async (_, init) => {
      if (init.method === "GET") return capability();
      if (init.body instanceof FormData) {
        file = init.body.get("file");
        return Response.json({ code: 0, data: { media_id: "uploaded" } });
      }
      return Response.json({
        code: 0,
        data: { message: { message_id: "accepted" } },
      });
    },
  });
  await adapter.sendCanonicalMessage(local);
  assert.equal(file.size, 3000000);
  assert.equal(file.type, "image/jpeg");
});
