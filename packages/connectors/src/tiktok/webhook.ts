import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { UTF8_FATAL_DECODER } from "../../../core/src/http-pool.js";
import { CanonicalMessageSchema } from "../../../core/src/messaging-contract.js";
import { parseSignedJson } from "../signed-json.js";

export const identifier = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\p{Cc}\p{Surrogate}]+$/u);
export const mediaId = identifier.refine((id) => !id.includes("://"));
export const buttonId = z
  .string()
  .max(40)
  .regex(/^[^\p{Cc}]+$/u)
  .refine((value) => value.trim() !== "")
  .optional();
export const localId = identifier.max(256);
export const instant = z.int().positive().max(8_640_000_000_000_000);
const envelope = z.object({
  client_key: identifier,
  user_openid: identifier,
  event: z.literal("im_receive_msg"),
  create_time: z.int().positive(),
  content: z.string(),
});
const signedEnvelope = envelope.strict();
const inbound = z
  .object({
    from_user: z.object({
      role: z.enum(["personal_account", "business_account"]),
      id: identifier,
    }),
    to_user: z.object({ role: z.literal("business_account"), id: identifier }),
    unique_identifier: identifier,
    message_id: localId,
    conversation_id: localId,
    timestamp: instant,
    auto_message_type: z.never().optional(),
    scene_type: z.literal(0).optional(),
    referenced_message_info: z
      .object({ referenced_message_id: identifier })
      .optional(),
    type: z.enum(["text", "image", "video", "share_post", "template"]),
    text: z.object({ body: z.string().min(1).max(65536) }).optional(),
    image: z.object({ media_id: mediaId }).optional(),
    video: z.object({ media_id: mediaId }).optional(),
    share_post: z.object({ video_id: identifier }).optional(),
    template: z
      .object({
        type: z.enum(["qa_button_card", "qa_link_card"]),
        elements: z.tuple([
          z.object({
            title: z.string().min(1).max(40),
            buttons: z
              .array(
                z.object({
                  text: z.string().min(1).max(40),
                  type: z.literal("REPLY"),
                  id: buttonId,
                }),
              )
              .min(1)
              .max(3),
          }),
        ]),
      })
      .optional(),
    reply_source_payload: z
      .object({
        reply_source_msg_id: identifier,
        reply_source_unique_id: buttonId,
      })
      .optional(),
  })
  .refine(
    (m) =>
      [m.text, m.image, m.video, m.share_post, m.template].filter(Boolean)
        .length === 1 &&
      m[m.type] !== undefined &&
      (m.type === "text" ||
        !(m.reply_source_payload || m.referenced_message_info)),
  );

function content(m: z.infer<typeof inbound>) {
  switch (m.type) {
    case "text":
      return m.reply_source_payload
        ? {
            type: "CHOICE",
            text: m.text!.body,
            interactive: m.reply_source_payload,
          }
        : { type: "TEXT", text: m.text!.body };
    case "template":
      return { type: "TEMPLATE", interactive: m.template };
    case "share_post":
      return {
        type: "MEDIA",
        mediaAttachments: [
          {
            type: "OTHER",
            providerMediaId: m.share_post!.video_id,
            metadata: { kind: "SHARE_POST" },
          },
        ],
      };
    case "image":
    case "video":
      return {
        type: "MEDIA",
        mediaAttachments: [
          { type: m.type.toUpperCase(), providerMediaId: m[m.type]!.media_id },
        ],
      };
  }
}

// This narrower shape is only for reply evidence. Supported inbox messages
// with unknown tags, replies, cards or additional context still normalize.
const personalText = inbound
  .safeExtend({
    from_user: inbound.shape.from_user
      .strict()
      .extend({ role: z.literal("personal_account") }),
    to_user: inbound.shape.to_user.strict(),
    type: z.literal("text"),
    text: z.strictObject({
      body: inbound.shape.text
        .unwrap()
        .shape.body.regex(/\S/u)
        .refine((value) => !/\p{Surrogate}/u.test(value)),
    }),
    message_tag: z.strictObject({ source: z.enum(["APP", "WEB"]) }),
    scene_type: z.literal(0),
    reply_source_payload: z.never().optional(),
    referenced_message_info: z.never().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    is_follower: z.boolean().optional(),
  })
  .strict();

export function readWebhook(
  raw: unknown,
  headers: Headers,
  account: {
    appId: string;
    businessId: string;
    appSecret: string;
    maxSkewSeconds: number;
  },
  now: number,
) {
  const parts = /^t=([1-9]\d{0,11}),s=([a-f0-9]{64})$/u.exec(
    headers.get("TikTok-Signature") ?? "",
  );
  if (
    !parts ||
    Math.abs(Math.floor(now / 1000) - Number(parts[1])) > account.maxSkewSeconds
  )
    return null;
  if (
    !(typeof raw === "string" || raw instanceof Uint8Array) ||
    raw.length > 2_000_000
  )
    return null;
  // Snapshot mutable input once. Never authenticate a reserialized object.
  const bytes = Buffer.from(raw);
  if (bytes.length > 2_000_000) return null;
  const mac = createHmac("sha256", account.appSecret)
    .update(parts[1] + ".")
    .update(bytes)
    .digest();
  if (!timingSafeEqual(mac, Buffer.from(parts[2], "hex"))) return null;
  const outer = parseSignedJson(UTF8_FATAL_DECODER.decode(bytes));
  const body = envelope.parse(outer);
  if (
    body.client_key !== account.appId ||
    body.user_openid !== account.businessId
  )
    return null;
  const payload = parseSignedJson(body.content);
  const m = inbound.parse(payload);
  const peer = m.from_user.id;
  if (
    m.to_user.id !== account.businessId ||
    peer === account.businessId ||
    (m.from_user.role === "personal_account" && m.unique_identifier !== peer) ||
    m.timestamp > now + account.maxSkewSeconds * 1000
  )
    return null;
  const message = CanonicalMessageSchema.parse({
    id: m.message_id,
    externalId: m.message_id,
    conversationId: m.conversation_id,
    provider: "tiktok",
    direction: "INBOUND",
    sentAt: new Date(m.timestamp).toISOString(),
    sender: { type: "EXTERNAL_ID", value: peer },
    recipients: [{ type: "EXTERNAL_ID", value: account.businessId }],
    ...(m.referenced_message_info && {
      replyToExternalId: m.referenced_message_info.referenced_message_id,
    }),
    ...content(m),
  });
  const action =
    raw instanceof Uint8Array &&
    signedEnvelope.safeParse(outer).success &&
    m.timestamp <= now &&
    Math.floor(m.timestamp / 1000) <= body.create_time &&
    body.create_time <= Math.floor(now / 1000) &&
    Math.floor(now / 1000) - body.create_time <= account.maxSkewSeconds
      ? personalText.safeParse(payload).data
      : undefined;
  return { message, source: action?.message_tag.source };
}
