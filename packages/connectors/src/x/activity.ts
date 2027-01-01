import { createHmac, timingSafeEqual } from "node:crypto";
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

const media = z
  .object({
    id_str: xId,
    type: z.enum(["photo", "video", "animated_gif"]),
  })
  .transform(({ id_str, type }): CanonicalMediaAttachment => ({
    type: type === "photo" ? "IMAGE" : "VIDEO",
    providerMediaId: id_str,
    metadata: { xType: type },
  }));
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
const envelope = z.object({
  data: z.never().optional(), // Reject mixed X Activity and Account Activity envelopes.
  for_user_id: xId,
  direct_message_events: z.array(dm).max(1000).optional(),
  tweet_create_events: z.array(post).max(1000).optional(),
  user_has_blocked: z.union([z.literal("false"), z.literal(false)]).optional(),
  is_blocked_by: z.union([z.literal("false"), z.literal(false)]).optional(),
});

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
    const batch = envelope.parse(JSON.parse(UTF8_FATAL_DECODER.decode(bytes)));
    if (batch.for_user_id !== account) throw invalid;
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
      messages.set(id, {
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
      });
    }
    for (const event of batch.direct_message_events ?? []) {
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
    for (const event of batch.tweet_create_events ?? []) {
      if (
        event.user.id_str === account ||
        event.user.protected ||
        event.retweeted_status !== undefined
      )
        continue;
      if (event.truncated && !event.extended_tweet) throw invalid;
      const body = event.extended_tweet ?? event;
      if (
        !body.entities.user_mentions.some(
          (mention) => mention.id_str === account,
        )
      )
        continue;
      add(
        event.user.id_str,
        event.id_str,
        event.timestamp_ms ?? new Date(event.created_at ?? "").toISOString(),
        event.extended_tweet?.full_text ?? event.text,
        body.extended_entities?.media ?? body.entities.media ?? [],
        true,
        event.in_reply_to_status_id_str,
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
