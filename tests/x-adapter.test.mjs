import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  createXAdapter,
  validateXConfig,
  xChannelCapabilities,
  xCrcResponse,
} from "../services/connector-worker/dist/packages/connectors/src/x/index.js";

const signing = { kind: "oauth2", secret: "synthetic signing fixture" };
const binding = {
  tenantId: "tenant-a",
  connectionId: "channel-a",
  accountId: "10",
};
const simulation = { mode: "simulation" };
const scopes = [
  "tweet.read",
  "users.read",
  "dm.read",
  "dm.write",
  "tweet.write",
  "media",
];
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
  const x = createXAdapter(
    { ...binding, signing, access, ...options },
    transport,
  );
  return new MessagingAdapterRegistry().registerCanonicalAdapter(x);
}
function sign(bytes) {
  return (
    "sha256=" +
    createHmac("sha256", signing.secret).update(bytes).digest("base64")
  );
}
function signed(bytes, suffix = "-OAuth2") {
  return new Headers({
    ["X-Twitter-Webhooks-Signature" + suffix]: sign(bytes),
  });
}
function webhook(data) {
  const bytes = Buffer.from(
    JSON.stringify({ for_user_id: "10", ...data }, null, 2),
  );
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
  const access = { ...approved, scopes: ["users.read", "tweet.read"] };
  const input = { ...binding, signing, access };
  const caps = xChannelCapabilities(input);
  assert.deepEqual(caps, adapter(access).capabilities);
  assert.deepEqual(
    [caps.direct, caps.media, caps.publicCommentReplies],
    [false, false, false],
  );
  assert.equal(validateXConfig(input).accountId, "10");
  assert.throws(() => validateXConfig({ ...input, signing: undefined }), {
    code: "X_ACCESS_DENIED",
  });
  assert.throws(
    () => xChannelCapabilities({ ...input, access: { ...access, scopes: [] } }),
    { code: "X_ACCESS_DENIED" },
  );
});

test("CRC requires a signed, unambiguous query and strictly formatted token", () => {
  const token = "a-_1".repeat(12);
  const query = new URLSearchParams({ crc_token: token, nonce: "123" });
  const headers = signed(query.toString());
  assert.deepEqual(xCrcResponse(query, headers, signing), {
    response_token: sign(token),
  });
  assert.equal(xCrcResponse(query, new Headers(), signing), null);
  query.set("nonce", "456");
  assert.equal(xCrcResponse(query, headers, signing), null);
  query.append("nonce", "123");
  assert.equal(xCrcResponse(query, headers, signing), null);
  query.set("nonce", "123");
  query.set("crc_token", "{}");
  assert.equal(xCrcResponse(query, signed(query.toString()), signing), null);
});

test("raw bytes, configured signature version, subscription and target must match", async () => {
  const x = adapter();
  const [bytes, headers] = webhook({ direct_message_events: [dm] });
  assert.equal(await x.verifyWebhook(bytes, headers), true);
  const legacy = adapter(simulation, undefined, {
    signing: { ...signing, kind: "oauth1" },
  });
  assert.equal(await legacy.verifyWebhook(bytes, signed(bytes, "")), true);
  const invalid = Buffer.from([255]);
  const downgrade = signed(bytes, "");
  downgrade.set("X-Twitter-Webhooks-Signature-OAuth2", sign("different"));
  const wrong = {
    ...dm,
    message_create: { ...dm.message_create, target: { recipient_id: "23" } },
  };
  for (const args of [
    [bytes, downgrade],
    webhook({
      data: { event_type: "chat.received" },
      direct_message_events: [dm],
    }),
    [JSON.parse(bytes), headers],
    [bytes, signed(bytes, "")],
    [bytes, new Headers()],
    [Buffer.concat([bytes, Buffer.from(" ")]), headers],
    [invalid, signed(invalid)],
    webhook({ for_user_id: "11", direct_message_events: [dm] }),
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
  const args = webhook({
    direct_message_events: [
      dm,
      dm,
      { ...dm, message_create: { ...dm.message_create, sender_id: "10" } },
    ],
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
  assert.deepEqual(
    [b.id, b.type, b.conversationId, b.text, b.commentId, b.replyToExternalId],
    [
      "x:10:post:87",
      "COMMENT",
      "x:10:mention:22:87",
      "full mention",
      "87",
      "71",
    ],
  );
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
const success = (data) =>
  Response.json(
    { data },
    { status: 201, headers: { "x-rate-limit-remaining": "7" } },
  );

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
  assert.deepEqual(result.metadata.rate, { "x-rate-limit-remaining": 7 });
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

test("unverified grants and mismatched destinations cannot invoke transport", async () => {
  let calls = 0;
  const send = async () => {
    calls++;
    return success(dmData);
  };
  for (const bad of [
    { subscriptionVerified: false },
    { meteredApproved: false },
    { scopes: [] },
  ])
    assert.throws(() => adapter({ ...approved, ...bad }, send), {
      code: "X_ACCESS_DENIED",
    });
  const without = (scope) => scopes.filter((s) => s !== scope);
  const readOnly = adapter({ ...approved, scopes: without("dm.read") }, send);
  assert.equal(readOnly.capabilities.direct, false);
  assert.equal(
    await readOnly.verifyWebhook(...webhook({ direct_message_events: [dm] })),
    false,
  );
  for (const [access, message] of [
    [simulation, reply],
    [{ ...approved, target: undefined }, reply],
    [{ ...approved, scopes: without("dm.write") }, reply],
    [{ ...approved, target: mention, scopes: without("tweet.write") }, comment],
    [
      {
        ...approved,
        target: { ...direct, mediaId: "31" },
        scopes: without("media"),
      },
      image,
    ],
    [{ ...approved, target: { ...direct, mediaId: "32" } }, image],
    [approved, comment],
    [approved, { ...reply, replyToExternalId: "87" }],
    [approved, { ...reply, conversationId: comment.conversationId }],
    [approved, { ...reply, recipients: [address("22"), address("33")] }],
    [approved, { ...reply, metadata: { target: mention } }],
    [{ ...approved, target: mention }, reply],
    [
      { ...approved, target: mention },
      { ...comment, replyToExternalId: "88" },
    ],
    [approved, { ...reply, recipients: [address("33")] }],
    [approved, { ...reply, sender: address("11") }],
    [approved, { ...reply, commentId: "87" }],
  ])
    await assert.rejects(adapter(access, send).sendCanonicalMessage(message), {
      code: "X_ACCESS_DENIED",
    });
  assert.equal(calls, 0);
});

test("rate and credit failures expose no response data and ambiguous outcomes never retry", async () => {
  for (const [status, code] of [
    [429, "X_RATE_LIMIT"],
    [402, "X_CREDITS_REQUIRED"],
    [403, "X_ACCESS_DENIED"],
  ]) {
    const x = adapter(
      approved,
      async () =>
        new Response("private", {
          status,
          headers: {
            "retry-after": "30",
            "x-rate-limit-reset": "private",
            "x-rate-limit-remaining": "0",
          },
        }),
    );
    await assert.rejects(x.sendCanonicalMessage(reply), {
      code,
      status,
      retryable: status === 429,
      rate: { "retry-after": 30, "x-rate-limit-remaining": 0 },
      message: "X send failed",
    });
  }
  const capped = adapter(
    approved,
    async () => new Response(null, { status: 429 }),
  );
  await assert.rejects(capped.sendCanonicalMessage(reply), {
    retryable: false,
  });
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
