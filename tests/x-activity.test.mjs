import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { createXAdapter } from "../services/connector-worker/dist/packages/connectors/src/x/index.js";

const signing = { kind: "oauth2", secret: "fixture only" };
const binding = {
  tenantId: "org",
  connectionId: "inbox",
  accountId: "10",
  signing,
};
const dm = "dm.received";
const mention = "post.mention.create";
const reply = "post.reply.create";
const all = [dm, mention, reply];
const approved = {
  mode: "approved",
  meteredApproved: true,
  subscriptionVerified: true,
  scopes: ["tweet.read", "users.read", "dm.read", "tweet.write", "dm.write"],
  subscribedEventTypes: all,
};
const legacy = { ...approved, subscribedEventTypes: undefined };
function registry(access = approved, transport) {
  const adapter = createXAdapter({ ...binding, access }, transport);
  return new MessagingAdapterRegistry().registerCanonicalAdapter(adapter);
}
function signed(bytes) {
  const mac = createHmac("sha256", signing.secret)
    .update(bytes)
    .digest("base64");
  return [
    bytes,
    new Headers({ "X-Twitter-Webhooks-Signature-OAuth2": "sha256=" + mac }),
  ];
}
function delivery(envelope) {
  return signed(Buffer.from(JSON.stringify(envelope, null, 2)));
}
function event(data) {
  return delivery({ data });
}
async function denied(x, args) {
  assert.equal(await x.verifyWebhook(...args), false);
  await assert.rejects(x.normalizeWebhookEvents(...args), {
    code: "X_INVALID_ACTIVITY",
    message: "Invalid X activity",
    retryable: false,
  });
}
const inbound = {
  type: "message_create",
  id: "87",
  created_timestamp: "1704067200000",
  message_create: {
    sender_id: "22",
    target: { recipient_id: "10" },
    message_data: {
      text: "مرحبا",
      attachment: {
        type: "media",
        media: {
          id_str: "31",
          type: "photo",
          media_url_https: "private URL",
        },
      },
    },
  },
};
const activity = {
  event_uuid: "-6850472171600526495",
  created_at: "2026-10-07T19:17:36.304Z",
  filter: { user_id: "10" },
  tag: "private tag",
};
const received = {
  ...activity,
  event_type: dm,
  payload: {
    direct_message_events: [inbound],
    users: { 22: { data: { name: "private" } } },
  },
};
const author = { id: "22", protected: false, name: "private" };
const users = [{ id: "10", protected: false }, author];
const entities = { mentions: [{ id: "10" }] };
const post = {
  id: "87",
  author_id: "22",
  text: "public question",
  entities,
  created_at: "2024-01-01T00:00:00.000Z",
};
const mentioned = {
  ...activity,
  event_type: mention,
  payload: post,
  includes: { users },
};
const response = {
  ...post,
  conversation_id: "65",
  in_reply_to_tweet_id: "71",
  in_reply_to_user_id: "10",
  referenced_tweets: [{ type: "replied_to", id: "71" }],
};
const replied = { ...mentioned, event_type: reply, payload: response };
const accountBatch = { for_user_id: "10", direct_message_events: [inbound] };

test("XAA uses legacy canonical identities across redelivery, migration and overlapping subscriptions", async () => {
  const x = registry();
  const echo = structuredClone(inbound);
  echo.message_create.sender_id = "10";
  const payload = {
    ...received.payload,
    direct_message_events: [echo, inbound, inbound],
  };
  const batch = await x.normalizeWebhookEvents(
    ...event({ ...received, payload }),
  );
  assert.equal(batch.length, 1);
  assert.deepEqual(
    batch,
    await registry(legacy).normalizeWebhookEvents(...delivery(accountBatch)),
  );
  assert.deepEqual(
    batch,
    await x.normalizeWebhookEvents(...event({ ...received, event_uuid: "99" })),
  );
  const [{ message }] = batch;
  assert.equal(message.id, "x:10:dm:87");
  assert.equal(message.conversationId, "x:10:dm:22");
  assert.equal(message.text, "مرحبا");
  assert.equal(message.mediaAttachments[0].providerMediaId, "31");
  assert.doesNotMatch(JSON.stringify(batch), /private/);

  const old = await registry(legacy).normalizeWebhookEvents(
    ...delivery({
      for_user_id: "10",
      tweet_create_events: [
        {
          id_str: "87",
          user: { id_str: "22", protected: false },
          timestamp_ms: "1704067200000",
          in_reply_to_status_id_str: "71",
          text: post.text,
          entities: { user_mentions: [{ id_str: "10" }] },
        },
      ],
    }),
  );
  for (const data of [replied, { ...replied, event_type: mention }]) {
    assert.equal(await x.verifyWebhook(...event(data)), true);
    assert.deepEqual(await x.normalizeWebhookEvents(...event(data)), old);
  }
  const [{ message: comment }] = old;
  assert.equal(comment.id, "x:10:post:87");
  assert.equal(comment.type, "COMMENT");
  assert.equal(comment.commentId, "87");
  assert.equal(comment.replyToExternalId, "71");
  assert.equal(comment.conversationId, "x:10:mention:22:87");
  assert.equal(comment.sentAt, post.created_at);
  assert.deepEqual(
    await x.normalizeWebhookEvents(
      ...event({
        ...mentioned,
        payload: { ...post, author_id: "10" },
      }),
    ),
    [],
  );
});

test("direct and deeper replies preserve the immediate parent even without a parent expansion", async () => {
  const x = registry({
    ...approved,
    scopes: ["tweet.read", "users.read"],
    subscribedEventTypes: [reply],
  });
  for (const data of [
    { ...replied, payload: { ...response, entities: undefined } },
    {
      ...replied,
      payload: { ...response, in_reply_to_user_id: "33" },
      includes: { users, tweets: [{ id: "71", author_id: "33" }] },
    },
  ]) {
    const [{ message }] = await x.normalizeWebhookEvents(...event(data));
    assert.equal(message.replyToExternalId, "71");
    assert.equal(message.sender.value, "22");
    assert.equal(message.recipients[0].value, "10");
  }
});

const image = { media_key: "3_31", type: "photo", url: "private" };
const gif = { media_key: "16_32", type: "animated_gif", variants: ["private"] };
test("long mentions use the full text and only referenced media expansions in attachment order", async () => {
  const payload = {
    ...post,
    text: "short",
    entities: undefined,
    note_tweet: { text: "full mention", entities },
    attachments: { media_keys: ["3_31", "16_32"] },
  };
  const includes = {
    users,
    media: [gif, { media_key: "13_35", type: "video" }, image],
  };
  const [{ message }] = await registry().normalizeWebhookEvents(
    ...event({ ...mentioned, payload, includes }),
  );
  assert.equal(message.text, "full mention");
  assert.equal(message.type, "COMMENT");
  assert.equal(message.replyToExternalId, undefined);
  assert.deepEqual(message.mediaAttachments, [
    { type: "IMAGE", providerMediaId: "3_31", metadata: { xType: "photo" } },
    {
      type: "VIDEO",
      providerMediaId: "16_32",
      metadata: { xType: "animated_gif" },
    },
  ]);
  assert.doesNotMatch(JSON.stringify(message), /private/);
});

test("trusted subscriptions constrain both envelope and event type independently of payload and tag", async () => {
  for (const data of [received, mentioned, replied]) {
    const allowed = registry({
      ...approved,
      subscribedEventTypes: [data.event_type],
    });
    assert.equal(await allowed.verifyWebhook(...event(data)), true);
    await denied(allowed, delivery(accountBatch));
    await denied(registry(legacy), event(data));
    await denied(
      registry({
        ...approved,
        subscribedEventTypes: all.filter((v) => v !== data.event_type),
      }),
      event(data),
    );
    for (const filter of [
      {},
      { user_id: 10 },
      { user_id: "11" },
      { user_id: "10", keyword: "x" },
    ])
      await denied(allowed, event({ ...data, filter, tag: "10" }));
    await denied(allowed, delivery({ ...accountBatch, data }));
    await denied(allowed, event({ ...data, for_user_id: "10" }));
    await denied(
      allowed,
      event({ ...data, payload: { ...data.payload, ...accountBatch } }),
    );
  }
  for (const changes of [
    { meteredApproved: false },
    { subscriptionVerified: false },
    ...["tweet.read", "users.read", "dm.read"].map((s) => ({
      scopes: approved.scopes.filter((v) => v !== s),
    })),
    ...[[], [mention, mention], ["chat.received"], ["post.create"]].map(
      (subscribedEventTypes) => ({ subscribedEventTypes }),
    ),
  ])
    assert.throws(() => registry({ ...approved, ...changes }), {
      code: "X_ACCESS_DENIED",
    });
});

test("public-only and simulation bindings never authorize a DM transition or invoke transport", async (t) => {
  const transport = t.mock.fn();
  const target = {
    peerId: "22",
    route: { kind: "mention-to-dm", postId: "87" },
  };
  const pub = registry(
    { ...approved, subscribedEventTypes: [mention], target },
    transport,
  );
  const sim = registry(
    { mode: "simulation", subscribedEventTypes: [dm] },
    transport,
  );
  assert.equal(pub.capabilities.direct, false);
  assert.equal(pub.capabilities.publicComments, true);
  assert.equal(sim.capabilities.publicComments, false);
  assert.equal(sim.capabilities.publicCommentReplies, false);
  const [{ message }] = await sim.normalizeWebhookEvents(...event(received));
  assert.deepEqual(message.metadata, { simulation: true });
  await denied(sim, event(mentioned));
  await denied(pub, event(received));
  for (const x of [pub, sim]) {
    await assert.rejects(
      x.sendCanonicalMessage({
        ...message,
        metadata: undefined,
        mediaAttachments: undefined,
        direction: "OUTBOUND",
        sender: message.recipients[0],
        recipients: [message.sender],
        type: "TEXT",
        replyToExternalId: "87",
      }),
      { code: "X_ACCESS_DENIED" },
    );
  }
  assert.equal(transport.mock.callCount(), 0);
});

test("XAA authenticates one immutable byte snapshot before decoding", async () => {
  const x = registry();
  const text = 'مثال: "quoted" \\ : payload';
  const [{ message: postMessage }] = await x.normalizeWebhookEvents(
    ...event({ ...mentioned, payload: { ...post, text } }),
  );
  assert.equal(postMessage.text, text);
  const [bytes, headers] = event(received);
  const reserialized = Buffer.from(JSON.stringify({ data: received }));
  const conflicting = Buffer.from(
    bytes.toString().replace('"user_id":', '"user\\u005fid": "11", "user_id":'),
  );
  const huge = Buffer.concat([
    bytes,
    Buffer.alloc(2_000_001 - bytes.length, 32),
  ]);
  for (const args of [
    [reserialized, headers],
    [bytes, new Headers()],
    [JSON.parse(bytes), headers],
    signed(conflicting),
    signed(Buffer.from([255])),
    signed(huge),
  ])
    await denied(x, args);
  const mutating = {
    get(name) {
      bytes.fill(0);
      return headers.get(name);
    },
  };
  const [{ message }] = await x.normalizeWebhookEvents(bytes, mutating);
  assert.equal(message.text, "مرحبا");
});

test("malformed, encrypted, outbound, mixed and conflicting DM batches fail atomically", async () => {
  const x = registry();
  for (const event_type of [
    "chat.received",
    "dm.sent",
    "dm.read",
    "post.create",
    "post.repost.create",
  ])
    await denied(x, event({ ...received, event_type }));
  for (const patch of [
    { event_uuid: undefined },
    { created_at: "bad" },
    { payload: post },
    { payload: { ...received.payload, tweet_create_events: [] } },
    { payload: { direct_message_events: [] } },
    { payload: { direct_message_events: Array(1001).fill(inbound) } },
  ])
    await denied(x, event({ ...received, ...patch }));
  for (const change of [
    { sender_id: "23" },
    { target: { recipient_id: "11" } },
    { message_data: { text: "different" } },
    { message_data: { text: " " } },
  ]) {
    const altered = {
      ...inbound,
      message_create: { ...inbound.message_create, ...change },
    };
    await denied(
      x,
      event({
        ...received,
        payload: { direct_message_events: [inbound, altered] },
      }),
    );
  }
});

test("reject private, missing, ambiguous or unrelated post evidence", async () => {
  const x = registry();
  for (const includes of [
    undefined,
    {},
    { users: [{ id: "22" }] },
    { users: [users[0]] },
    { users: [{ ...author, protected: true }] },
    { users: [{ ...author, withheld: {} }] },
    { users: [...users, { ...author, protected: true }] },
    { users, tweets: [{ id: "87", author_id: "23" }] },
    {
      users,
      tweets: [
        { ...post, referenced_tweets: [{ type: "retweeted", id: "13" }] },
      ],
    },
  ])
    await denied(x, event({ ...mentioned, includes }));
  for (const change of [
    { entities: undefined },
    { entities: { mentions: [{ id: "11" }] } },
    { withheld: {} },
    { community_id: "90" },
    { scopes: {} },
    { protected: true },
    { referenced_tweets: [{ type: "retweeted", id: "95" }] },
    { direct_message_events: [inbound] },
    { text: "x".repeat(65537) },
  ])
    await denied(x, event({ ...mentioned, payload: { ...post, ...change } }));
  for (const change of [
    { in_reply_to_tweet_id: undefined, referenced_tweets: undefined },
    { in_reply_to_tweet_id: "65" },
    { in_reply_to_user_id: undefined },
    { in_reply_to_user_id: "23", entities: undefined },
    {
      referenced_tweets: [
        ...response.referenced_tweets,
        ...response.referenced_tweets,
      ],
    },
    { in_reply_to_tweet_id: post.id, referenced_tweets: undefined },
  ])
    await denied(x, event({ ...replied, payload: { ...response, ...change } }));
  await denied(
    x,
    event({
      ...replied,
      includes: { users, tweets: [{ id: "71", author_id: "23" }] },
    }),
  );
});

test("reject unresolved, duplicate, oversized and unsupported attachments", async () => {
  const x = registry();
  const key = image.media_key;
  for (const [media_keys, media] of [
    [[key], undefined],
    [[key], [gif]],
    [[key], [image, image]],
    [[key, key], [image]],
    [[key], [{ ...image, type: "unknown" }]],
    [Array(5).fill(key), [image]],
    [["31"], [image]],
  ])
    await denied(
      x,
      event({
        ...mentioned,
        payload: { ...post, attachments: { media_keys } },
        includes: { users, media },
      }),
    );
});
