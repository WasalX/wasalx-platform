import { z } from "zod";
import type { MetaSocialBinding } from "./index.js";
import { account, fail, hash, mediaUrl, mid } from "./protocol.js";

const peer = z.object({ id: account });
const text = z.string().min(1);
const time = z.union([
  z.int().positive(),
  z
    .string()
    .regex(/^\d{10,13}$/u)
    .transform(Number),
]);
function instant(value: unknown) {
  const n = time.parse(value);
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}
const change = z.object({ field: text, value: z.unknown() });
const entry = z.object({
  id: account,
  time: time.optional(),
  messaging: z.array(z.unknown()).optional(),
  changes: z.array(change).optional(),
  field: text.optional(),
  value: z.unknown().optional(),
});
const envelope = z.object({ object: text, entry: z.array(entry).min(1) });
const actor = (value: string) => ({ type: "EXTERNAL_ID", value });
const attachment = z
  .object({
    type: text,
    payload: z.object({ url: mediaUrl }),
  })
  .transform(({ type, payload }) => ({
    type: ["image", "video", "audio", "file"].includes(type)
      ? type.toUpperCase()
      : "OTHER",
    url: payload.url,
    metadata: { type },
  }));
const message = z.object({
  mid,
  text: text.optional(),
  is_echo: z.boolean().optional(),
  is_self: z.boolean().optional(),
  quick_reply: z.object({ payload: text }).optional(),
  reply_to: z
    .object({ mid: mid.optional(), story: peer.optional() })
    .optional(),
  attachments: z.array(attachment).min(1).max(16).optional(),
});
const messaging = z.object({
  sender: peer,
  recipient: peer,
  timestamp: time.optional(),
  message: message.optional(),
  reaction: z
    .object({
      mid,
      action: z.enum(["react", "unreact"]),
      reaction: text.optional(),
      emoji: text.optional(),
    })
    .optional(),
  postback: z
    .object({ mid: mid.optional(), title: text.optional(), payload: text })
    .optional(),
  delivery: z
    .object({ mids: z.array(mid).optional(), watermark: time })
    .optional(),
  read: z
    .object({ mid: mid.optional(), watermark: time.optional() })
    .optional(),
});
const comment = z.object({
  from: peer,
  media: peer,
  id: account.optional(),
  comment_id: account.optional(),
  parent_id: account.optional(),
  text: z.string().optional(),
});

export function normalize(binding: MetaSocialBinding, raw: unknown) {
  const { provider, accountId } = binding;
  const ig = provider === "instagram";
  if (Array.isArray(raw) && !raw.length) fail("EMPTY");
  const events: unknown[] = [];
  const key = (...parts: unknown[]) => hash(binding, ...parts);
  function emit(
    senderId: string,
    sentAt: string,
    externalId: string,
    type: string,
    fields: object,
  ) {
    events.push({
      type: "MESSAGE",
      message: {
        id: key(type, externalId),
        conversationId: key("direct", senderId),
        provider,
        externalId,
        direction: "INBOUND",
        sender: actor(senderId),
        recipients: [actor(accountId)],
        sentAt,
        type,
        ...fields,
      },
    });
  }
  for (const item of Array.isArray(raw) ? raw : [raw]) {
    const body = envelope.parse(item);
    if (body.object !== (ig ? "instagram" : "page")) fail("ACCOUNT");
    for (const e of body.entry) {
      if (e.id !== accountId || !(e.messaging || e.changes || e.field))
        fail("ACCOUNT");
      for (const { field, value } of e.field ? [e] : (e.changes ?? [])) {
        if (!ig || field !== "comments") continue;
        const c = comment.parse(value);
        if (c.from.id === accountId) continue;
        const id = account.parse(c.id ?? c.comment_id);
        if (c.comment_id && c.comment_id !== id) fail("COMMENT");
        emit(c.from.id, instant(e.time), id, "COMMENT", {
          commentId: id,
          threadExternalId: c.media.id,
          replyToExternalId: c.parent_id,
          text: c.text,
          metadata: { mediaId: c.media.id },
          conversationId: key("comment", id),
        });
      }
      for (const row of e.messaging ?? []) {
        const {
          sender,
          recipient,
          timestamp,
          message: m,
          reaction,
          postback,
          delivery,
          read,
        } = messaging.parse(row);
        const peerId = sender.id;
        if (m?.is_echo || m?.is_self || peerId === accountId) continue;
        if (recipient.id !== accountId) fail("ACCOUNT");
        const watermark = delivery?.watermark ?? read?.watermark;
        const at = instant(timestamp ?? watermark ?? e.time);
        if (read || delivery) {
          const status = read ? "READ" : "DELIVERED";
          const ids = read?.mid ? [read.mid] : (delivery?.mids ?? []);
          if (ids.length > 1000) fail("RECEIPT");
          if (!ids.length && !watermark) fail("RECEIPT");
          for (const id of ids)
            events.push({
              type: "RECEIPT",
              receipt: {
                provider,
                status,
                receivedAt: at,
                externalMessageId: id,
                messageId: key("sent", id),
              },
            });
          if (watermark)
            events.push({
              type: "EVENT",
              eventType: "MESSAGE_WATERMARK",
              eventId: key(status, peerId, watermark),
              metadata: { provider, accountId, peerId, status, watermark },
            });
        } else if (reaction) {
          const { mid, action, emoji, reaction: name } = reaction;
          const value = emoji ?? name ?? "";
          if (action === "react" && !value) fail("REACTION");
          emit(peerId, at, key(peerId, mid, at, action, value), "REACTION", {
            replyToExternalId: mid,
            metadata: { action, reaction: value },
          });
        } else if (postback) {
          const { title, payload, mid } = postback;
          emit(peerId, at, mid ?? key(peerId, at, payload), "CHOICE", {
            text: title,
            interactive: { type: "POSTBACK", payload },
          });
        } else if (m) {
          const story = m.reply_to?.story;
          const quick = m.quick_reply;
          if (!m.text?.trim() && !m.attachments && !quick) fail("EMPTY");
          const type = story
            ? "STORY_REPLY"
            : quick
              ? "CHOICE"
              : m.attachments
                ? "MEDIA"
                : "TEXT";
          emit(peerId, at, m.mid, type, {
            text: m.text,
            mediaAttachments: m.attachments,
            replyToExternalId: story?.id ?? m.reply_to?.mid,
            interactive: quick && {
              type: "QUICK_REPLY",
              payload: quick.payload,
            },
          });
        }
      }
    }
  }
  return events;
}
