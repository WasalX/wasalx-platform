import { z } from "zod";
import { messageRef } from "../../../packages/connectors/src/telegram/canonical.js";
import {
  dmConversation,
  mentionConversation,
  xId,
} from "../../../packages/connectors/src/x/activity.js";
import {
  hash,
  account,
} from "../../../packages/connectors/src/meta-social/protocol.js";
import { record } from "../../../packages/connectors/src/slack/canonical.js";
import {
  CanonicalMessagingEventsSchema,
  type CanonicalMessagingAdapter,
  type CanonicalMessage,
} from "../../../packages/core/src/messaging-contract.ts";
import type {
  AudienceBinding,
  AudienceSource,
} from "../../../packages/core/src/canonical-audience.ts";

export type AudienceVerifier = Pick<
  CanonicalMessagingAdapter,
  "normalizeWebhookEvents"
>;
type Route = AudienceBinding & { configuration: unknown };

function deny(): never {
  throw new Error("Unverified inbound audience");
}

const telegram = z.object({
  update_id: z.int().positive(),
  message: messageRef.extend({
    from: z.object({ id: z.int().positive() }),
    sender_chat: z.never().optional(),
    is_topic_message: z.literal(false).optional(),
  }),
});

function source(
  route: Route,
  m: CanonicalMessage,
  raw: Buffer,
): AudienceSource {
  const { provider, tenantId, connectionId } = route;
  const accountId = route.providerConnectionId;
  const { externalId, conversationId, type, id, commentId } = m;
  const peer = m.sender.value;
  const target = m.recipients[0].value;
  const comment = type === "COMMENT";
  if (
    provider !== m.provider ||
    m.direction !== "INBOUND" ||
    m.recipients.length !== 1 ||
    m.sender.type !== "EXTERNAL_ID" ||
    m.recipients[0].type !== "EXTERNAL_ID" ||
    (!comment &&
      (commentId || m.threadExternalId || !["TEXT", "MEDIA"].includes(type))) ||
    (comment && commentId !== externalId)
  )
    deny();

  if (provider === "x" || provider === "instagram") {
    if (target !== accountId || peer === target) deny();
    if (provider === "x") {
      if (
        m.metadata?.simulation ||
        ![peer, target, externalId].every(
          (value) => xId.safeParse(value).success,
        ) ||
        id !== `x:${target}:${comment ? "post" : "dm"}:${externalId}` ||
        conversationId !==
          (comment
            ? mentionConversation(target, peer, externalId)
            : dmConversation(target, peer))
      )
        deny();
      return comment ? "X_MENTION" : "X_DM";
    }
    const binding = { tenantId, connectionId, provider, accountId };
    if (
      !account.safeParse(peer).success ||
      !account.safeParse(accountId).success ||
      id !== hash(binding, type, externalId) ||
      conversationId !==
        (comment
          ? hash(binding, "comment", externalId)
          : hash(binding, "direct", peer))
    )
      deny();
    return comment ? "INSTAGRAM_COMMENT" : "INSTAGRAM_DM";
  }

  // The adapters authenticate these exact bytes, including the chat type.
  // Do not promote metadata.chatType or a channel prefix to a direct audience.
  if (comment || target !== conversationId || accountId === peer) deny();
  const body: unknown = JSON.parse(raw.toString("utf8"));
  const installation = record(record(route.configuration)?.installation);
  if (provider === "slack") {
    const envelope = record(body);
    const event = record(envelope?.event);
    if (
      !event ||
      !installation ||
      !envelope ||
      envelope.event_id !== id ||
      installation.botUserId !== accountId ||
      envelope.team_id !== installation.teamId ||
      envelope.api_app_id !== installation.appId ||
      event.type !== "message" ||
      event.ts !== externalId ||
      event.user !== peer ||
      event.channel !== target ||
      (event.subtype !== undefined &&
        event.subtype !== "file_share" &&
        event.subtype !== "me_message")
    )
      deny();
    if (
      event.channel_type === "im" &&
      /^D[A-Z0-9]+$/u.test(target) &&
      (envelope.is_ext_shared_channel === undefined ||
        envelope.is_ext_shared_channel === false)
    )
      return "SLACK_IM";
    if (
      ["channel", "group", "mpim"].some((t) => t === event.channel_type) &&
      /^[CG][A-Z0-9]+$/u.test(target)
    )
      return "SLACK_CHANNEL";
  }
  if (provider === "telegram") {
    const update = telegram.safeParse(body).data;
    if (
      !update ||
      installation?.botId !== accountId ||
      String(update.update_id) !== id
    )
      deny();
    const { chat, from, message_id } = update.message;
    if (
      String(chat.id) !== target ||
      String(from.id) !== peer ||
      String(message_id) !== externalId
    )
      deny();
    if (chat.type === "private" && peer === target) return "TELEGRAM_PRIVATE";
    if (chat.type !== "private" && chat.id < 0) return "TELEGRAM_GROUP";
  }
  return deny();
}

/** All four native normalizers authenticate before returning events. Keep
 * the verifier server-side and bound to this locked revision for one call. */
export async function normalizeAudience(
  route: Route,
  verifier: AudienceVerifier,
  raw: Buffer,
  headers: Headers,
) {
  const events = CanonicalMessagingEventsSchema.safeParse(
    await verifier.normalizeWebhookEvents(Buffer.from(raw), headers),
  ).data;
  if (!events?.length) deny();
  return events.map((event) => {
    if (event.type !== "MESSAGE") deny();
    const { message } = event;
    return { message, source: source(route, message, raw) };
  });
}
