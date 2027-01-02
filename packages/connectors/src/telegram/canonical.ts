import { z } from "zod";
import { UTF8_FATAL_DECODER } from "../../../core/src/http-pool.js";
import {
  type CanonicalMediaAttachment,
  type CanonicalMessage,
  type CanonicalMessagingEvent,
  type CanonicalMetadata,
} from "../../../core/src/messaging-contract.js";
import { ProviderError } from "../types.js";

const positive = z.number().int().positive();
const updateSchema = z.looseObject({ update_id: positive });
const chat = z.object({
  id: z.number().int().refine(isChatId),
  type: z.enum(["private", "group", "supergroup"]),
});
const user = z.object({
  id: positive.max(2 ** 52 - 1),
  is_bot: z.boolean().optional(),
});
export const messageNumber = z.int32().positive();
export const messageRef = z.object({
  message_id: messageNumber,
  chat,
  is_topic_message: z.boolean().optional(),
  message_thread_id: messageNumber.optional(),
  reply_to_message: z.object({ message_id: messageNumber }).optional(),
});
const location = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
const callbackData = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value) <= 64);
const callback = z.object({
  id: z.string().trim().min(1).max(256),
  from: user,
  data: callbackData,
  message: messageRef,
});
export const fileId = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/u);
const file = z.object({
  file_id: fileId,
  file_name: z.string().trim().min(1).max(512).optional(),
  mime_type: z.string().trim().min(1).max(256).optional(),
});
const message = messageRef.extend({
  from: user.optional(),
  date: positive,
  edit_date: positive.optional(),
  text: z.string().max(65536).optional(),
  caption: z.string().max(65536).optional(),
  photo: z.array(file).nonempty().optional(),
  document: file.optional(),
  voice: file.optional(),
  audio: file.optional(),
  video: file.optional(),
  location: location.optional(),
});
const mediaTypes = {
  photo: "IMAGE",
  document: "DOCUMENT",
  voice: "AUDIO",
  audio: "AUDIO",
  video: "VIDEO",
} as const;

function attachment(
  value: z.infer<typeof message>,
): CanonicalMediaAttachment | undefined {
  for (const kind of Object.keys(mediaTypes) as (keyof typeof mediaTypes)[]) {
    const item = kind === "photo" ? value.photo?.at(-1) : value[kind];
    if (item)
      return {
        type: mediaTypes[kind],
        providerMediaId: item.file_id,
        ...(item.file_name ? { fileName: item.file_name } : {}),
        ...(item.mime_type ? { mimeType: item.mime_type } : {}),
        ...(kind === "voice" ? { metadata: { voice: true } } : {}),
      };
  }
}

function isChatId(value: number) {
  return (
    Number.isSafeInteger(value) && value !== 0 && Math.abs(value) < 2 ** 52
  );
}

// Ordinary replies also carry message_thread_id. Only topics are valid send targets.
export function topicId(ref: Record<string, unknown>) {
  return ref.is_topic_message === true ? ref.message_thread_id : undefined;
}

export function chatType(type: string | undefined, forum: boolean) {
  if (type === "private") return "DIRECT";
  if (forum) return "FORUM";
  if (type === "supergroup") return "SUPERGROUP";
  return "GROUP";
}

function invalidUpdate() {
  const code = "TELEGRAM_INVALID_WEBHOOK";
  return new ProviderError("Telegram update is invalid", false, code);
}

// If ingress retained the wire body, never mix it with separately decoded fields.
function parseUpdate(payload: unknown) {
  let raw = payload;
  if (payload && typeof payload === "object" && "rawBody" in payload) {
    raw = payload.rawBody;
    if (typeof raw !== "string" && !(raw instanceof Uint8Array))
      throw invalidUpdate();
  }
  if (raw instanceof Uint8Array || typeof raw === "string") {
    if (Buffer.byteLength(raw) > 2_000_000) throw invalidUpdate();
    raw = JSON.parse(
      typeof raw === "string" ? raw : UTF8_FATAL_DECODER.decode(raw),
    );
  }
  const update = updateSchema.parse(raw);
  const keys = Object.keys(update).filter((key) => key !== "update_id");
  if (keys.length !== 1) throw invalidUpdate();
  const [kind] = keys;
  const data = update[kind];
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw invalidUpdate();
  return { data, kind, id: String(update.update_id) };
}

export function telegramEvents(
  payload: unknown,
  now: () => number,
): CanonicalMessagingEvent[] {
  try {
    const { data, kind, id } = parseUpdate(payload);
    if (!["message", "edited_message", "callback_query"].includes(kind))
      return [];
    const isCallback = kind === "callback_query";
    const edited = kind === "edited_message";
    if (
      isCallback &&
      ("inline_message_id" in data || "game_short_name" in data)
    )
      return [];
    const query = isCallback ? callback.parse(data) : undefined;
    const content = isCallback ? undefined : message.parse(data);
    const ref = query?.message ?? content!;
    const from = query?.from ?? content?.from;
    if (!from || from.is_bot) return [];
    const media = content && attachment(content);
    const text = query?.data ?? content?.text ?? content?.caption;
    const point = content?.location;
    if (!query && !media && !point && !content?.text) return [];
    const contentType = media ? "MEDIA" : point ? "LOCATION" : "TEXT";
    const chatId = String(ref.chat.id);
    const thread = topicId(ref);
    const quote = query
      ? ref.message_id
      : content?.reply_to_message?.message_id;
    // CallbackQuery has no event timestamp. Its message.date belongs to the original prompt.
    const instant = content
      ? ((edited ? content.edit_date : undefined) ?? content.date) * 1000
      : now();
    return [
      {
        type: "MESSAGE",
        message: {
          id,
          conversationId: chatId,
          provider: "telegram",
          externalId: query ? `callback:${query.id}` : String(ref.message_id),
          direction: "INBOUND",
          sender: { type: "EXTERNAL_ID", value: String(from.id) },
          recipients: [{ type: "EXTERNAL_ID", value: chatId }],
          sentAt: new Date(instant).toISOString(),
          type: query ? "CHOICE" : contentType,
          ...(text !== undefined ? { text } : {}),
          ...(media ? { mediaAttachments: [media] } : {}),
          ...(thread ? { threadExternalId: String(thread) } : {}),
          ...(quote ? { replyToExternalId: String(quote) } : {}),
          ...(query
            ? { interactive: { id: query.data, callbackQueryId: query.id } }
            : {}),
          metadata: {
            eventId: id,
            eventKind: query ? "CHOICE" : edited ? "EDITED" : "MESSAGE",
            chatType: chatType(ref.chat.type, !!thread),
            ...(point ? { location: point } : {}),
          },
        },
      },
    ];
  } catch {
    throw invalidUpdate();
  }
}

export function invalidRequest() {
  const code = "TELEGRAM_INVALID_REQUEST";
  return new ProviderError("Invalid Telegram message", false, code);
}

const button = z.strictObject({
  id: callbackData,
  label: z.string().trim().min(1).max(256),
});
const keyboard = z.strictObject({ options: z.array(button).min(1).max(100) });

export function inlineKeyboard(interactive: CanonicalMetadata | undefined) {
  if (!interactive) return {};
  const parsed = keyboard.safeParse(interactive);
  if (!parsed.success) throw invalidRequest();
  const rows = [];
  for (let i = 0; i < parsed.data.options.length; i += 8) {
    rows.push(
      parsed.data.options
        .slice(i, i + 8)
        .map(({ label, id }) => ({ text: label, callback_data: id })),
    );
  }
  return { reply_markup: { inline_keyboard: rows } };
}

export function messageId(value: string) {
  const id = Number(value);
  if (!messageNumber.safeParse(id).success || String(id) !== value)
    throw invalidRequest();
  return id;
}

export function telegramRequest(input: CanonicalMessage): {
  method: string;
  body: Record<string, unknown>;
  upload?: "photo" | "document";
} {
  const [to] = input.recipients;
  const chatId = Number(to.value);
  const text = input.text ?? "";
  const eventKind = input.metadata?.eventKind;
  const edit = eventKind === "EDITED";
  if (
    (eventKind !== undefined &&
      !edit &&
      eventKind !== "MESSAGE" &&
      eventKind !== "CHOICE") ||
    input.provider !== "telegram" ||
    input.direction !== "OUTBOUND" ||
    input.recipients.length !== 1 ||
    to.type !== "EXTERNAL_ID" ||
    !isChatId(chatId) ||
    String(chatId) !== to.value ||
    input.commentId ||
    (input.type !== "MEDIA" && input.mediaAttachments?.length) ||
    (edit &&
      (input.type !== "TEXT" ||
        input.threadExternalId ||
        input.replyToExternalId))
  )
    throw invalidRequest();
  const base = {
    chat_id: to.value,
    ...(input.threadExternalId
      ? { message_thread_id: messageId(input.threadExternalId) }
      : {}),
    ...(input.replyToExternalId
      ? { reply_parameters: { message_id: messageId(input.replyToExternalId) } }
      : {}),
    ...inlineKeyboard(input.interactive),
  };
  switch (input.type) {
    case "MEDIA": {
      const [item] = input.mediaAttachments ?? [];
      if (
        input.mediaAttachments?.length !== 1 ||
        item.url ||
        [...text].length > 1024
      )
        throw invalidRequest();
      const kind = Object.entries(mediaTypes).find(
        ([key, type]) =>
          type === item.type &&
          (type !== "AUDIO" ||
            (key === "voice") === (item.metadata?.voice === true)),
      )?.[0];
      if (!kind) throw invalidRequest();
      const method = `send${kind[0].toUpperCase()}${kind.slice(1)}`;
      const body = { ...base, ...(text ? { caption: text } : {}) };
      if (item.providerMediaId === undefined) {
        if ((kind !== "photo" && kind !== "document") || item.metadata)
          throw invalidRequest();
        return { method, body, upload: kind };
      }
      if (!fileId.safeParse(item.providerMediaId).success)
        throw invalidRequest();
      return { method, body: { ...body, [kind]: item.providerMediaId } };
    }
    case "LOCATION": {
      const point = location.safeParse(input.metadata?.location);
      if (!point.success || text) throw invalidRequest();
      return { method: "sendLocation", body: { ...base, ...point.data } };
    }
    case "CHOICE":
    case "TEXT": {
      if (
        !text ||
        [...text].length > 4096 ||
        (input.type === "CHOICE" && !input.interactive)
      )
        throw invalidRequest();
      if (!edit) return { method: "sendMessage", body: { ...base, text } };
      const body = { ...base, message_id: messageId(input.externalId), text };
      return { method: "editMessageText", body };
    }
    default:
      throw invalidRequest();
  }
}
