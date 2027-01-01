import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  messagingProviderDescriptor,
  xApprovedCapabilities,
  xSubscription,
} from "../packages/core/dist/messaging-providers.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  createXAdapter,
  validateXConfig,
  xChannelCapabilities,
  xCrcResponse,
} from "../services/connector-worker/dist/packages/connectors/src/x/index.js";

const signing = { kind: "oauth2", secret: "synthetic signing fixture" };
const binding = { tenantId: "org", connectionId: "chan", accountId: "10" };
const simulation = { mode: "simulation" };
const baseScopes = ["tweet.read", "users.read"];
const scopes = [...baseScopes, "dm.read", "dm.write", "tweet.write", "media"];
const denied = { code: "X_ACCESS_DENIED" };
const direct = { peerId: "22", route: { kind: "dm" } };
const mention = { peerId: "22", route: { kind: "mention", postId: "87" } };
const approved = {
  mode: "approved",
  meteredApproved: true,
  subscriptionVerified: true,
  scopes,
  target: direct,
};

function adapter(access = simulation, transport, options) {
  const input = { ...binding, signing, access, ...options };
  const x = createXAdapter(input, transport);
  return new MessagingAdapterRegistry().registerCanonicalAdapter(x);
}
function sign(bytes) {
  const hmac = createHmac("sha256", signing.secret);
  return "sha256=" + hmac.update(bytes).digest("base64");
}
const signature = "X-Twitter-Webhooks-Signature";
function signed(bytes, suffix = "-OAuth2") {
  return new Headers({ [signature + suffix]: sign(bytes) });
}
function webhook(data) {
  const body = JSON.stringify({ for_user_id: "10", ...data }, null, 2);
  const bytes = Buffer.from(body);
  return [bytes, signed(bytes)];
}
const media = { id_str: "31", type: "photo", media_url_https: "private URL" };
const dm = {
  type: "message_create",
  id: "87",
  created_timestamp: "1704067200000",
  message_create: {
    target: { recipient_id: "10" },
    sender_id: "22",
    message_data: { text: "مرحبا", attachment: { type: "media", media } },
  },
};
const post = {
  id_str: "87",
  user: { id_str: "22", protected: false },
  text: "short",
  truncated: true,
  created_at: "Mon Jan 01 00:00:00 +0000 2024",
  in_reply_to_status_id_str: "71",
  entities: { user_mentions: [] },
  extended_tweet: {
    full_text: "full mention",
    entities: { user_mentions: [{ id_str: "10" }] },
    extended_entities: { media: [{ ...media, type: "animated_gif" }] },
  },
};

test("runtime exports preserve access checks and project only granted capabilities", () => {
  const access = { ...approved, scopes: baseScopes };
  const input = { ...binding, signing, access };
  const caps = xChannelCapabilities(input);
  assert.deepEqual(caps, adapter(access).capabilities);
  assert.equal(caps.direct, false);
  assert.equal(caps.media, false);
  assert.equal(caps.publicCommentReplies, false);
  assert.equal(validateXConfig(input).accountId, "10");
  const unsigned = { ...input, signing: undefined };
  assert.throws(() => validateXConfig(unsigned), denied);
  const noScopes = { ...input, access: { ...access, scopes: [] } };
  assert.throws(() => xChannelCapabilities(noScopes), denied);
});

const dmEvent = "dm.received";
const mentionEvent = "post.mention.create";
const replyEvent = "post.reply.create";
const evidence = {
  meteredApproved: true,
  subscriptionVerified: true,
  subscription: { model: "XAA", events: [replyEvent, dmEvent] },
  scopes,
};

test("approved snapshots match the registered adapter and delegate without granting setup access", () => {
  const { capabilities: setup } = messagingProviderDescriptor({
    provider: "x",
  });
  const posts = { publicComments: true, publicCommentReplies: true };
  const full = { direct: true, media: true, ...posts };
  for (const [granted, events, flags] of [
    [baseScopes, undefined, { publicComments: true }],
    [scopes, undefined, full],
    [[...baseScopes, "dm.read"], [dmEvent], { direct: true }],
    [scopes, [dmEvent], { direct: true, media: true }],
    [scopes, [mentionEvent], { media: true, ...posts }],
    [baseScopes, [replyEvent], { publicComments: true }],
    [scopes, evidence.subscription.events, full],
  ]) {
    const subscription = events ? { model: "XAA", events } : { model: "AAA" };
    const snapshot = xApprovedCapabilities({
      ...evidence,
      scopes: granted,
      subscription,
    });
    const registered = adapter({
      ...approved,
      scopes: granted,
      subscribedEventTypes: events,
    });
    assert.deepEqual(snapshot, { ...setup, text: true, ...flags });
    assert.deepEqual(snapshot, registered.capabilities);
    assert.deepEqual(snapshot, registered.canonicalDelegate.capabilities);
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.authModes));
  }
  assert.equal(Object.values(setup).includes(true), false);
  assert.deepEqual(xSubscription.parse(evidence.subscription).events, [
    dmEvent,
    replyEvent,
  ]);
  assert.deepEqual(evidence.subscription.events, [replyEvent, dmEvent]);
});

test("approved revisions require explicit, scoped subscriptions and current approvals", () => {
  for (const subscription of [
    undefined,
    {},
    { model: "unknown" },
    { model: "AAA", events: [dmEvent] },
    { model: "XAA" },
    ...[
      [],
      [dmEvent, dmEvent],
      [mentionEvent, "post.create"],
      ["chat.received"],
    ].map((events) => ({ model: "XAA", events })),
  ]) {
    assert.throws(() => xApprovedCapabilities({ ...evidence, subscription }), {
      name: "ZodError",
    });
  }
  for (const change of [
    { meteredApproved: false },
    { subscriptionVerified: false },
    { mode: "simulation" },
    { accountId: "11" },
    { approvalId: "other" },
    { scopes: baseScopes },
    { scopes: ["users.read", "dm.read"] },
    { scopes: [...scopes, "media"] },
    { scopes: [...scopes, "media.write"] },
    { scopes: [...baseScopes, "dm.write"] },
  ]) {
    assert.throws(() => xApprovedCapabilities({ ...evidence, ...change }), {
      name: "ZodError",
    });
  }
});

test("CRC requires a signed, unambiguous query and strictly formatted token", () => {
  const token = "a-_1".repeat(12);
  const query = new URLSearchParams({ crc_token: token, nonce: "123" });
  const headers = signed(query.toString());
  const crc = (h) => xCrcResponse(query, h, signing);
  assert.deepEqual(crc(headers), { response_token: sign(token) });
  assert.equal(crc(new Headers()), null);
  query.set("nonce", "456");
  assert.equal(crc(headers), null);
  query.append("nonce", "123");
  assert.equal(crc(headers), null);
  query.set("nonce", "123");
  query.set("crc_token", "{}");
  assert.equal(crc(signed(query.toString())), null);
});

test("raw bytes, configured signature version, subscription and target must match", async () => {
  const x = adapter();
  const events = { direct_message_events: [dm] };
  const [bytes, headers] = webhook(events);
  assert.equal(await x.verifyWebhook(bytes, headers), true);
  const legacy = adapter(simulation, undefined, {
    signing: { ...signing, kind: "oauth1" },
  });
  assert.equal(await legacy.verifyWebhook(bytes, signed(bytes, "")), true);
  const invalid = Buffer.from([255]);
  const downgrade = signed(bytes, "");
  downgrade.set("X-Twitter-Webhooks-Signature-OAuth2", sign("different"));
  const wrong = structuredClone(dm);
  wrong.message_create.target.recipient_id = "23";
  for (const args of [
    [bytes, downgrade],
    webhook({ ...events, data: { event_type: "chat.received" } }),
    [JSON.parse(bytes), headers],
    [bytes, signed(bytes, "")],
    [bytes, new Headers()],
    [Buffer.concat([bytes, Buffer.from(" ")]), headers],
    [invalid, signed(invalid)],
    webhook({ ...events, for_user_id: "11" }),
    webhook({ direct_message_events: [dm, wrong] }),
    webhook({ direct_message_events: [{ ...dm, id: 9007199254740992 }] }),
  ]) {
    assert.equal(await x.verifyWebhook(...args), false);
    await assert.rejects(x.normalizeWebhookEvents(...args), {
      code: "X_INVALID_ACTIVITY",
    });
  }
});

test("registry separates public and DM replays, drops echoes and strips raw profile and media URLs", async () => {
  const x = adapter();
  assert.equal(x.provider, "x");
  assert.equal(x.channelType, "X");
  const echo = structuredClone(dm);
  echo.message_create.sender_id = "10";
  const args = webhook({
    direct_message_events: [dm, dm, echo],
    tweet_create_events: [
      post,
      { ...post, user: { ...post.user, protected: true }, id_str: "88" },
      { ...post, retweeted_status: {}, id_str: "89" },
      { ...post, truncated: false, extended_tweet: undefined, id_str: "90" },
    ],
    users: { 22: { name: "private profile" } },
  });
  const events = await x.normalizeWebhookEvents(...args);
  assert.deepEqual(await x.normalizeWebhookEvents(...args), events);
  assert.equal(events.length, 2);
  const [{ message: a }, { message: b }] = events;
  assert.deepEqual(
    [a.id, a.type, a.conversationId, a.text, a.sentAt],
    ["x:10:dm:87", "MEDIA", "x:10:dm:22", "مرحبا", "2024-01-01T00:00:00.000Z"],
  );
  assert.equal(a.metadata.simulation, true);
  assert.equal(a.mediaAttachments[0].providerMediaId, "31");
  assert.equal(b.id, "x:10:post:87");
  assert.equal(b.type, "COMMENT");
  assert.equal(b.conversationId, "x:10:mention:22:87");
  assert.equal(b.text, "full mention");
  assert.equal(b.commentId, "87");
  assert.equal(b.replyToExternalId, "71");
  assert.equal(b.mediaAttachments[0].metadata.xType, "animated_gif");
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

const address = (value) => ({ type: "EXTERNAL_ID", value });
const reply = {
  provider: "x",
  direction: "OUTBOUND",
  id: "outbox-id",
  externalId: "local",
  sender: address("10"),
  recipients: [address("22")],
  sentAt: "2024-01-01T00:00:00Z",
  type: "TEXT",
  text: "reply",
  conversationId: "x:10:dm:22",
};
const comment = {
  ...reply,
  type: "COMMENT",
  conversationId: "x:10:mention:22:87",
  commentId: "87",
  replyToExternalId: "87",
};
const attachment = { type: "IMAGE", providerMediaId: "31" };
const image = { ...reply, type: "MEDIA", mediaAttachments: [attachment] };
const dmData = { dm_event_id: "91", dm_conversation_id: "10-22" };
const remaining = "x-rate-limit-remaining";
const created = { status: 201, headers: { [remaining]: "7" } };
const success = (data) => Response.json({ data }, created);

test("approved sends use only the bound route and return provider ids and safe rate data", async () => {
  const requests = [];
  const send = async (request) => {
    requests.push(request);
    return success(request.path === "/2/tweets" ? { id: "93" } : dmData);
  };
  const deliver = (target, message) =>
    adapter({ ...approved, target }, send).sendCanonicalMessage(message);
  const result = await deliver({ ...direct, mediaId: "31" }, image);
  assert.equal(result.externalId, "91");
  assert.deepEqual(result.metadata.rate, { [remaining]: 7 });
  const { signal, ...request } = requests[0];
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(request, {
    ...binding,
    method: "POST",
    path: "/2/dm_conversations/with/22/messages",
    body: { text: "reply", attachments: [{ media_id: "31" }] },
  });
  assert.equal((await deliver(mention, comment)).externalId, "93");
  assert.equal(requests[1].path, "/2/tweets");
  assert.deepEqual(requests[1].body, {
    text: "reply",
    reply: { in_reply_to_tweet_id: "87" },
  });
  await deliver(
    { ...mention, route: { kind: "mention-to-dm", postId: "87" } },
    { ...reply, replyToExternalId: "87" },
  );
  assert.equal(requests[2].path, requests[0].path);
  assert.deepEqual(requests[2].body, { text: "reply" });
});

test("unverified grants and mismatched destinations cannot invoke transport", async (t) => {
  const send = t.mock.fn(async () => success(dmData));
  for (const bad of [
    { subscriptionVerified: false },
    { meteredApproved: false },
    { scopes: [] },
  ])
    assert.throws(() => adapter({ ...approved, ...bad }, send), denied);
  const without = (scope, target = direct) => ({
    ...approved,
    target,
    scopes: scopes.filter((s) => s !== scope),
  });
  assert.throws(() => adapter(without("dm.read"), send), denied);
  const readOnly = adapter({ ...approved, scopes: baseScopes }, send);
  assert.equal(readOnly.capabilities.direct, false);
  const events = webhook({ direct_message_events: [dm] });
  assert.equal(await readOnly.verifyWebhook(...events), false);
  const publicReply = { ...approved, target: mention };
  for (const [access, msg] of [
    [simulation, reply],
    [{ ...approved, target: undefined }, reply],
    [without("dm.write"), reply],
    [without("tweet.write", mention), comment],
    [without("media", { ...direct, mediaId: "31" }), image],
    [{ ...approved, target: { ...direct, mediaId: "32" } }, image],
    [approved, comment],
    [approved, { ...reply, replyToExternalId: "87" }],
    [approved, { ...reply, conversationId: comment.conversationId }],
    [approved, { ...reply, recipients: [address("22"), address("33")] }],
    [approved, { ...reply, metadata: { target: mention } }],
    [publicReply, reply],
    [publicReply, { ...comment, replyToExternalId: "88" }],
    [approved, { ...reply, recipients: [address("33")] }],
    [approved, { ...reply, sender: address("11") }],
    [approved, { ...reply, commentId: "87" }],
  ]) {
    const x = adapter(access, send);
    await assert.rejects(x.sendCanonicalMessage(msg), denied);
  }
  assert.equal(send.mock.callCount(), 0);
});

test("only timed endpoint throttles can retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const reset = "x-rate-limit-reset";
  const endpoint = {
    type: "about:blank",
    status: 429,
    limit_scope: "app",
    limit_window: "15m",
    remaining: 0,
    detail: "private",
  };
  const type = "https://api.x.com/2/problems/usage-capped";
  const capped = { type, used: 10, cap: 10 };
  const exhausted = { [remaining]: 0 };
  const timed = { ...exhausted, [reset]: 1_700_000_030 };
  const delay = { ...exhausted, "retry-after": 30 };
  const daily = { ...endpoint, limit_window: "24h" };
  const failure = { status: 429, code: "X_RATE_LIMIT" };
  for (const [name, body, rate, retryable] of [
    ["account limit", endpoint, { ...timed, [remaining]: 5 }, false],
    ["monthly cap", capped, timed, false],
    ["missing quota", endpoint, { "retry-after": 30 }, false],
    ["missing window", endpoint, exhausted, false],
    ["expired reset", endpoint, { ...exhausted, [reset]: 1 }, false],
    ["no diagnostics", null, {}, false],
    ["oversized", { ...endpoint, detail: "a".repeat(65537) }, timed, false],
    ["unrelated reset", daily, timed, false],
    ["conflicting delay", { ...daily, retry_after: 60 }, delay, false],
    ["endpoint reset", endpoint, timed, true],
    ["endpoint delay", daily, delay, true],
  ])
    await t.test(name, async () => {
      const x = adapter(approved, async () =>
        Response.json(body, { status: 429, headers: rate }),
      );
      const error = { ...failure, retryable, rate, message: "X send failed" };
      await assert.rejects(x.sendCanonicalMessage(reply), error);
    });
});

test("rate and credit failures expose no response data and ambiguous outcomes never retry", async () => {
  const rate = { "retry-after": 30, [remaining]: 0 };
  const headers = { ...rate, "x-rate-limit-reset": "private" };
  for (const [status, code] of [
    [429, "X_RATE_LIMIT"],
    [402, "X_CREDITS_REQUIRED"],
    [403, "X_ACCESS_DENIED"],
  ]) {
    const send = async () => new Response("private", { status, headers });
    const result = adapter(approved, send).sendCanonicalMessage(reply);
    const error = { code, status, retryable: false, rate };
    await assert.rejects(result, { ...error, message: "X send failed" });
  }
  for (const send of [
    () => {
      throw new Error("private");
    },
    async () => success({ ...dmData, dm_conversation_id: "10-33" }),
    async () => success({ dm_event_id: "private" }),
    async () => new Response("a".repeat(65537), { status: 201 }),
  ])
    await assert.rejects(adapter(approved, send).sendCanonicalMessage(reply), {
      code: "X_UNKNOWN_OUTCOME",
      message: "X delivery outcome unknown",
      retryable: false,
      outcomeKnown: false,
    });
});

test("deadline aborts a stalled transport even when it ignores the signal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const x = adapter(
    approved,
    (request) => {
      signal = request.signal;
      return new Promise(() => {});
    },
    { timeoutMs: 50 },
  );
  const result = x.sendCanonicalMessage(reply);
  t.mock.timers.tick(50);
  await assert.rejects(result, { code: "X_UNKNOWN_OUTCOME" });
  assert.equal(signal.aborted, true);
});
