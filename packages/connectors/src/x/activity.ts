import { createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  CanonicalMessagingEventsSchema,
  type CanonicalMediaAttachment,
  type CanonicalMessage,
} from "../../../core/src/messaging-contract.js";
import { UTF8_FATAL_DECODER } from "../../../core/src/http-pool.js";
import { ProviderError } from "../types.js";

export const xId = z.string().regex(/^[1-9]\d{0,18}$/u);
export const signing = z.strictObject({
  kind: z.enum(["oauth2", "oauth1"]),
  secret: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => s.trim() === s),
});
type Signing = z.infer<typeof signing>;

function sign(value: string | Uint8Array, key: Signing) {
  return (
    "sha256=" + createHmac("sha256", key.secret).update(value).digest("base64")
  );
}

function authentic(value: string | Uint8Array, headers: Headers, key: Signing) {
  const header =
    key.kind === "oauth2"
      ? "x-twitter-webhooks-signature-oauth2"
      : "x-twitter-webhooks-signature";
  const actual = headers.get(header);
  return (
    !!actual &&
    /^sha256=[A-Za-z0-9+/]{43}=$/u.test(actual) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(sign(value, key)))
  );
}

// CRC and event delivery use the same key. Never sign arbitrary query data.
export function xCrcResponse(
  query: URLSearchParams,
  headers: Headers,
  key: Signing,
) {
  const [token, extraToken] = query.getAll("crc_token");
  const [nonce, extraNonce] = query.getAll("nonce");
  if (
    !signing.safeParse(key).success ||
    !token ||
    !/^[\w-]{48}$/u.test(token) ||
    !nonce ||
    extraToken !== undefined ||
    extraNonce !== undefined ||
    !authentic(`crc_token=${token}&nonce=${nonce}`, headers, key)
  )
    return null;
  return { response_token: sign(token, key) };
}

const mediaType = z.enum(["photo", "video", "animated_gif"]);
function attachment(
  providerMediaId: string,
  type: z.infer<typeof mediaType>,
): CanonicalMediaAttachment {
  return {
    type: type === "photo" ? "IMAGE" : "VIDEO",
    providerMediaId,
    metadata: { xType: type },
  };
}
const media = z
  .object({ id_str: xId, type: mediaType })
  .transform(({ id_str, type }) => attachment(id_str, type));
const timestamp = z
  .string()
  .regex(/^\d{1,13}$/u)
  .transform((v) => new Date(Number(v)).toISOString());
const dm = z.object({
  type: z.literal("message_create"),
  id: xId,
  created_timestamp: timestamp,
  message_create: z.object({
    sender_id: xId,
    target: z.object({ recipient_id: xId }),
    message_data: z.object({
      text: z.string().optional(),
      attachment: z.object({ type: z.literal("media"), media }).optional(),
    }),
  }),
});
const mediaList = z.array(media).max(4);
const entities = z.object({
  user_mentions: z.array(z.object({ id_str: xId })),
  media: mediaList.optional(),
});
const content = z.object({
  entities,
  extended_entities: z.object({ media: mediaList }).optional(),
});
const post = content.extend({
  id_str: xId,
  user: z.object({ id_str: xId, protected: z.boolean() }),
  text: z.string(),
  truncated: z.boolean().optional(),
  extended_tweet: content.extend({ full_text: z.string() }).optional(),
  timestamp_ms: timestamp.optional(),
  created_at: z.string().optional(),
  retweeted_status: z.unknown().optional(),
  in_reply_to_status_id_str: xId.nullish(),
});
const dmEvents = z.array(dm).min(1).max(1000);
const legacy = z.strictObject({
  for_user_id: xId,
  users: z.unknown().optional(),
  apps: z.unknown().optional(),
  direct_message_events: dmEvents.optional(),
  tweet_create_events: z.array(post).max(1000).optional(),
  user_has_blocked: z.union([z.literal("false"), z.literal(false)]).optional(),
  is_blocked_by: z.union([z.literal("false"), z.literal(false)]).optional(),
});

const eventType = z.enum([
  "dm.received",
  "post.mention.create",
  "post.reply.create",
]);
export const subscribedEventTypes = z
  .array(eventType)
  .min(1)
  .max(eventType.options.length)
  .refine((types) => new Set(types).size === types.length)
  .optional();
type Subscriptions = z.infer<typeof subscribedEventTypes>;
const instant = z.iso.datetime({ offset: true });
const xaa = z.strictObject({
  data: z.strictObject({
    // X uses signed decimal strings here, including negative delivery IDs.
    event_uuid: z.string().regex(/^-?\d{1,19}$/u),
    created_at: instant,
    filter: z.strictObject({ user_id: xId }),
    tag: z.string().optional(),
    event_type: eventType,
    payload: z.unknown(),
    includes: z.unknown().optional(),
  }),
});
const dmPayload = z.strictObject({
  direct_message_events: dmEvents,
  users: z.unknown().optional(),
});
const mentions = z.object({
  mentions: z
    .array(z.object({ id: xId }))
    .max(1000)
    .optional(),
});
const mediaKey = z.string().regex(/^[1-9]\d{0,2}_[1-9]\d{0,18}$/u);
const publicContext = z.object({
  id: xId,
  author_id: xId,
  in_reply_to_user_id: xId.optional(),
  in_reply_to_tweet_id: xId.optional(),
  // Reposts can fire mention events. Never attribute the original to the reposter.
  referenced_tweets: z
    .array(z.object({ type: z.literal("replied_to"), id: xId }))
    .max(1)
    .optional(),
  protected: z.literal(false).optional(),
  withheld: z.never().optional(),
  scopes: z.never().optional(),
  community_id: z.never().optional(),
  retweeted_status: z.never().optional(),
  is_blocked_by: z.never().optional(),
  user_has_blocked: z.never().optional(),
});
const xaaPost = publicContext.extend({
  created_at: instant,
  text: z.string(),
  entities: mentions.optional(),
  note_tweet: z
    .object({ text: z.string(), entities: mentions.optional() })
    .optional(),
  attachments: z
    .strictObject({ media_keys: z.array(mediaKey).min(1).max(4) })
    .optional(),
  direct_message_events: z.never().optional(),
  tweet_create_events: z.never().optional(),
  for_user_id: z.never().optional(),
});
const expansions = z.object({
  users: z
    .array(
      z.object({
        id: xId,
        protected: z.boolean().optional(),
        withheld: z.unknown().optional(),
      }),
    )
    .min(1)
    .max(1000),
  tweets: z.array(publicContext).max(1000).optional(),
  media: z
    .array(z.object({ media_key: mediaKey, type: mediaType }))
    .max(1000)
    .optional(),
});

function publicPost(data: z.infer<typeof xaa>["data"], account: string) {
  const p = xaaPost.parse(data.payload);
  if (p.author_id === account) return;
  const includes = expansions.parse(data.includes);
  const authors = includes.users.filter((u) => u.id === p.author_id);
  const mentioned = [p.entities, p.note_tweet?.entities].some((e) =>
    e?.mentions?.some(({ id }) => id === account),
  );
  const reference = p.referenced_tweets?.[0]?.id;
  const parent = p.in_reply_to_tweet_id ?? reference;
  if (
    authors.length !== 1 ||
    authors[0].protected !== false ||
    authors[0].withheld !== undefined ||
    (reference && reference !== parent) ||
    parent === p.id ||
    (p.in_reply_to_user_id && !parent) ||
    (data.event_type === "post.mention.create"
      ? !mentioned
      : !parent ||
        !p.in_reply_to_user_id ||
        (p.in_reply_to_user_id !== account && !mentioned))
  )
    throw new Error("Unverified public context");
  // Parent expansion is best effort. It must agree when supplied, even for
  // deeper replies where the account is addressed but did not write the parent.
  const expandedIds = new Set<string>();
  for (const tweet of includes.tweets ?? []) {
    if (
      expandedIds.has(tweet.id) ||
      (tweet.id === p.id &&
        (tweet.author_id !== p.author_id ||
          (tweet.in_reply_to_tweet_id &&
            tweet.in_reply_to_tweet_id !== parent) ||
          (tweet.in_reply_to_user_id &&
            tweet.in_reply_to_user_id !== p.in_reply_to_user_id) ||
          (tweet.referenced_tweets?.length &&
            tweet.referenced_tweets[0].id !== parent))) ||
      (tweet.id === parent &&
        p.in_reply_to_user_id &&
        tweet.author_id !== p.in_reply_to_user_id)
    )
      throw new Error("Conflicting post expansion");
    expandedIds.add(tweet.id);
  }
  const keys = p.attachments?.media_keys ?? [];
  if (new Set(keys).size !== keys.length) throw new Error("Duplicate media");
  const attachments = keys.map((key) => {
    const matches = includes.media?.filter((m) => m.media_key === key);
    if (matches?.length !== 1) throw new Error("Unverified media");
    return attachment(key, matches[0].type);
  });
  return {
    peer: p.author_id,
    externalId: p.id,
    sentAt: new Date(p.created_at).toISOString(),
    text: p.note_tweet?.text ?? p.text,
    attachments,
    parent,
  };
}

// JSON.parse keeps the last occurrence of a duplicate key, even if one spelling
// was escaped. Valid JSON has one structural colon per retained object member.
function parseDelivery(bytes: Uint8Array): unknown {
  const raw = UTF8_FATAL_DECODER.decode(bytes);
  let fields = 0;
  const parsed = JSON.parse(raw, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      fields += Object.keys(value).length;
    return value;
  });
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    if (quoted && raw[i] === "\\") i++;
    else if (raw[i] === '"') quoted = !quoted;
    else if (!quoted && raw[i] === ":") fields--;
  }
  if (fields) throw new Error("Duplicate field");
  return parsed;
}

function readBatch(
  raw: unknown,
  account: string,
  subscriptions: Subscriptions,
) {
  if (subscriptions) {
    const { data } = xaa.parse(raw);
    if (
      data.filter.user_id !== account ||
      !subscriptions.includes(data.event_type)
    )
      throw new Error("Unverified subscription");
    if (data.event_type === "dm.received")
      return {
        dms: dmPayload.parse(data.payload).direct_message_events,
        posts: [],
      };
    const post = publicPost(data, account);
    return { dms: [], posts: post ? [post] : [] };
  }
  const batch = legacy.parse(raw);
  if (
    batch.for_user_id !== account ||
    (!batch.direct_message_events && !batch.tweet_create_events?.length)
  )
    throw new Error("Invalid Account Activity");
  const posts = [];
  for (const event of batch.tweet_create_events ?? []) {
    if (
      event.user.id_str === account ||
      event.user.protected ||
      event.retweeted_status !== undefined
    )
      continue;
    if (event.truncated && !event.extended_tweet)
      throw new Error("Truncated post");
    const body = event.extended_tweet ?? event;
    if (
      !body.entities.user_mentions.some((mention) => mention.id_str === account)
    )
      continue;
    posts.push({
      peer: event.user.id_str,
      externalId: event.id_str,
      sentAt:
        event.timestamp_ms ?? new Date(event.created_at ?? "").toISOString(),
      text: event.extended_tweet?.full_text ?? event.text,
      attachments: body.extended_entities?.media ?? body.entities.media ?? [],
      parent: event.in_reply_to_status_id_str,
    });
  }
  return { dms: batch.direct_message_events ?? [], posts };
}

export function dmConversation(account: string, peer: string) {
  return `x:${account}:dm:${peer}`;
}

export function mentionConversation(
  account: string,
  peer: string,
  postId: string,
) {
  return `x:${account}:mention:${peer}:${postId}`;
}

export function activity(
  payload: unknown,
  headers: Headers,
  key: Signing,
  account: string,
  direct: boolean,
  simulation: boolean,
  subscriptions: Subscriptions,
) {
  const invalid = new ProviderError(
    "Invalid X activity",
    false,
    "X_INVALID_ACTIVITY",
  );
  if (
    !(payload instanceof Uint8Array) ||
    !payload.byteLength ||
    payload.byteLength > 2_000_000
  )
    throw invalid;
  // Snapshot before verification so parsing consumes exactly the signed bytes.
  const bytes = Buffer.from(payload);
  if (!authentic(bytes, headers, key)) throw invalid;
  try {
    const batch = readBatch(parseDelivery(bytes), account, subscriptions);
    const messages = new Map<string, CanonicalMessage>();
    function add(
      peer: string,
      externalId: string,
      sentAt: string,
      text: string | undefined,
      attachments: CanonicalMediaAttachment[],
      isPost: boolean,
      parentId?: string | null,
    ) {
      if (!text?.trim() && !attachments.length) throw invalid;
      const id = `x:${account}:${isPost ? "post" : "dm"}:${externalId}`;
      const message: CanonicalMessage = {
        provider: "x",
        id,
        externalId,
        sentAt,
        text,
        direction: "INBOUND",
        sender: { type: "EXTERNAL_ID", value: peer },
        recipients: [{ type: "EXTERNAL_ID", value: account }],
        type: isPost ? "COMMENT" : attachments.length ? "MEDIA" : "TEXT",
        conversationId: isPost
          ? mentionConversation(account, peer, externalId)
          : dmConversation(account, peer),
        ...(isPost && { commentId: externalId }),
        ...(parentId && { replyToExternalId: parentId }),
        ...(attachments.length && { mediaAttachments: attachments }),
        ...(simulation && { metadata: { simulation: true } }),
      };
      const previous = messages.get(id);
      if (previous && !isDeepStrictEqual(previous, message)) throw invalid;
      messages.set(id, message);
    }
    for (const event of batch.dms) {
      const { sender_id, target, message_data } = event.message_create;
      if (sender_id === account) continue;
      if (!direct || target.recipient_id !== account) throw invalid;
      add(
        sender_id,
        event.id,
        event.created_timestamp,
        message_data.text,
        message_data.attachment ? [message_data.attachment.media] : [],
        false,
      );
    }
    for (const post of batch.posts) {
      add(
        post.peer,
        post.externalId,
        post.sentAt,
        post.text,
        post.attachments,
        true,
        post.parent,
      );
    }
    return CanonicalMessagingEventsSchema.parse(
      Array.from(messages.values(), (message) => ({
        type: "MESSAGE",
        message,
      })),
    );
  } catch {
    throw invalid;
  }
}
