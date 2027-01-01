import { createHash } from "node:crypto";
import { z } from "zod";
import type { MetaSocialBinding } from "./index.js";
import { account, fail, hash, mediaUrl, mid } from "./protocol.js";

const peer = z.object({ id: account });
const text = z.string().min(1);
const digits = z
  .string()
  .regex(/^\d{10,13}$/u)
  .transform(Number);
const time = z.int().positive().or(digits);
// Match canonical participant address digests. Receipts have no metadata slot,
// so carry the verified peer scope in their opaque ID, never a raw user ID.
export const receiptPeer = (id: string) =>
  createHash("sha256").update(id).digest("hex");
export function receiptScopeId(
  binding: MetaSocialBinding,
  peerHash: string,
  id: string,
  status: string,
  at: string,
) {
  return peerHash + "." + hash(binding, "sent", peerHash, id, status, at);
}

function receiptMillis(value: number) {
  if (value >= 1e9 && value < 1e10) return value * 1000;
  if (value >= 1e12 && value < 1e13) return value;
  return fail("RECEIPT");
}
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
const fallback = z.strictObject({ type: z.literal("fallback") });
const payload = z.object({ url: mediaUrl });
const attachment = z
  .object({ type: text, payload })
  .transform(({ type, payload }) => ({
    type: ["image", "video", "audio", "file"].includes(type)
      ? type.toUpperCase()
      : "OTHER",
    url: payload.url,
    metadata: { type },
  }));
const reference = z.object({ mid: mid.optional(), story: peer.optional() });
const message = z.looseObject({
  mid,
  is_deleted: z.boolean().optional(),
  is_unsupported: z.boolean().optional(),
  is_echo: z.boolean().optional(),
  is_self: z.boolean().optional(),
});
const content = z.object({
  text: text.optional(),
  quick_reply: z.object({ payload: text }).optional(),
  reply_to: reference.optional(),
  attachments: z.array(attachment.or(fallback)).min(1).max(16).optional(),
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
  function notice(eventType: string, peerId: string, mid: string) {
    const metadata = { provider, accountId, peerId, mid };
    const eventId = key(eventType, peerId, mid);
    events.push({ type: "EVENT", eventType, eventId, metadata });
  }
  function emit(
    peer: string,
    at: string,
    id: string,
    type: string,
    fields: object,
  ) {
    events.push({
      type: "MESSAGE",
      message: {
        id: key(type, id),
        conversationId: key("direct", peer),
        provider,
        externalId: id,
        direction: "INBOUND",
        sender: actor(peer),
        recipients: [actor(accountId)],
        sentAt: at,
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
        const event = messaging.parse(row);
        const { sender, recipient, timestamp, message } = event;
        const { reaction, postback, delivery, read } = event;
        const peerId = sender.id;
        if (peerId === accountId) continue;
        if (recipient.id !== accountId) fail("ACCOUNT");
        if (message?.is_echo || message?.is_self) continue;
        if (read || delivery) {
          if ((delivery && (ig || read)) || message || postback || reaction)
            fail("RECEIPT");
          const mark = delivery?.watermark ?? read?.watermark;
          const watermark =
            mark === undefined ? undefined : receiptMillis(mark);
          const occurred = receiptMillis(
            time.parse(timestamp ?? watermark ?? e.time),
          );
          if (watermark && watermark > occurred) fail("RECEIPT");
          const at = new Date(occurred).toISOString();
          const peerHash = receiptPeer(peerId);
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
                messageId: receiptScopeId(binding, peerHash, id, status, at),
              },
            });
          if (watermark)
            events.push({
              type: "EVENT",
              eventType: "MESSAGE_WATERMARK",
              eventId: key(status, peerId, watermark),
              metadata: { provider, accountId, peerId, status, watermark },
            });
          continue;
        }
        const at = instant(timestamp ?? e.time);
        if (reaction) {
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
        } else if (message) {
          const { mid, is_deleted, is_unsupported } = message;
          if (is_deleted || is_unsupported) {
            const kind = is_deleted ? "MESSAGE_DELETED" : "MESSAGE_UNSUPPORTED";
            notice(kind, peerId, mid);
            continue;
          }
          const m = content.parse(message);
          const files = m.attachments?.filter((file) => "url" in file);
          const missing = files?.length !== m.attachments?.length;
          const quick = m.quick_reply;
          const empty = !m.text?.trim() && !files?.length && !quick;
          if (ig && missing) fail("MEDIA");
          if (missing && empty) {
            notice("MESSAGE_UNSUPPORTED", peerId, mid);
            continue;
          }
          const story = m.reply_to?.story;
          if (empty) fail("EMPTY");
          const base = files?.length ? "MEDIA" : "TEXT";
          const type = story ? "STORY_REPLY" : quick ? "CHOICE" : base;
          emit(peerId, at, mid, type, {
            text: m.text,
            mediaAttachments: files?.length ? files : undefined,
            replyToExternalId: story?.id ?? m.reply_to?.mid,
            interactive: quick && { type: "QUICK_REPLY", ...quick },
          });
        }
      }
    }
  }
  return events;
}
