import type {
  CanonicalMediaAttachment,
  CanonicalMessage,
  CanonicalMessagingEvent,
} from "../../../core/src/messaging-contract.js";
import { ProviderError } from "../types.js";
import type { ConnectorConnectionContext } from "./index.js";

export type SlackInstallation = ConnectorConnectionContext & {
  teamId: string;
  appId: string;
  botUserId: string;
};

type Fields = Record<string, unknown>;

export function record(value: unknown): Fields | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

export function slackId(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

export const userId = /^[UW][A-Z0-9]{1,63}$/u;
const channelId = /^[CDG][A-Z0-9]{1,63}$/u;
export const fileId = /^F[A-Z0-9]{1,63}$/u;
const reactionName = /^[a-zA-Z0-9_+-]{1,100}(?:::skin-tone-[2-6])?$/u;

export function isTimestamp(value: unknown): value is string {
  return slackId(value, /^[1-9]\d{0,10}\.\d{1,6}$/u);
}

export function invalidWebhook(message: string): ProviderError {
  return new ProviderError(message, false, "SLACK_INVALID_WEBHOOK");
}

export function checkEnvelope(body: Fields, installation: SlackInstallation) {
  const challenge = body.type === "url_verification";
  if (
    (!challenge && body.type !== "event_callback") ||
    ((!challenge || body.team_id !== undefined) &&
      body.team_id !== installation.teamId) ||
    ((!challenge || body.api_app_id !== undefined) &&
      body.api_app_id !== installation.appId) ||
    (body.context_team_id !== undefined &&
      body.context_team_id !== installation.teamId) ||
    (!challenge &&
      (!record(body.event) ||
        !slackId(body.event_id, /^[A-Za-z0-9_-]{1,256}$/u)))
  )
    throw invalidWebhook("Slack webhook does not match the installation");
}

function attachment(value: unknown): CanonicalMediaAttachment {
  const file = record(value);
  if (!file || !slackId(file.id, fileId))
    throw invalidWebhook("Invalid Slack file ID");
  const mimeType = slackId(file.mimetype, /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/u)
    ? file.mimetype
    : undefined;
  const kind = mimeType?.split("/")[0]?.toUpperCase();
  return {
    type:
      kind === "IMAGE" || kind === "AUDIO" || kind === "VIDEO" ? kind : "FILE",
    providerMediaId: file.id,
    ...(mimeType ? { mimeType } : {}),
    ...(slackId(file.name, /^[^/\\\p{Cc}]{1,512}$/u) && file.name.trim()
      ? { fileName: file.name }
      : {}),
  };
}

// Only the signed outer envelope identifies the installation. A Connect author
// may legitimately belong to a different team.
export function slackEvents(
  body: Fields,
  installation: SlackInstallation,
): CanonicalMessagingEvent[] {
  const event = record(body.event)!;
  const eventId = body.event_id as string;
  const reaction =
    event.type === "reaction_added" || event.type === "reaction_removed";
  if (!reaction && event.type !== "message") return [];
  const subtype = event.subtype;
  if (
    subtype !== undefined &&
    (typeof subtype !== "string" ||
      ![
        "message_changed",
        "message_deleted",
        "file_share",
        "thread_broadcast",
        "me_message",
      ].includes(subtype))
  )
    return [];
  const edited = subtype === "message_changed";
  const deleted = subtype === "message_deleted";
  const source = edited
    ? record(event.message)
    : deleted
      ? record(event.previous_message)
      : event;
  const user = source?.user ?? event.user;
  if (
    event.app_id === installation.appId ||
    source?.bot_id ||
    event.bot_id ||
    source?.subtype === "bot_message" ||
    source?.app_id === installation.appId ||
    user === installation.botUserId
  )
    return [];
  const target = reaction ? record(event.item) : event;
  if (reaction && target?.type !== "message") return [];
  const channel = target?.channel;
  const ts = reaction ? target?.ts : deleted ? event.deleted_ts : source?.ts;
  const thread = source?.thread_ts ?? event.thread_ts;
  if (
    !slackId(channel, channelId) ||
    !isTimestamp(ts) ||
    (thread !== undefined && !isTimestamp(thread))
  )
    throw invalidWebhook("Invalid Slack message target");
  const metadata = {
    teamId: installation.teamId,
    channelId: channel,
    chatType: channel.startsWith("D")
      ? "DIRECT"
      : event.channel_type === "mpim"
        ? "GROUP"
        : "CHANNEL",
    isExternalShared: body.is_ext_shared_channel === true,
    eventId,
  };
  // Slack can omit the original author (and the entire previous message).
  if (deleted)
    return [
      {
        type: "EVENT",
        eventType: "message_deleted",
        eventId,
        metadata: {
          ...metadata,
          externalId: ts,
          ...(thread ? { threadExternalId: thread } : {}),
        },
      },
    ];
  const sent = reaction ? event.event_ts : ts;
  const text = reaction ? event.reaction : source?.text;
  if (
    !slackId(user, userId) ||
    !isTimestamp(sent) ||
    (reaction && !slackId(text, reactionName)) ||
    (text !== undefined && (typeof text !== "string" || text.length > 65536))
  )
    throw invalidWebhook("Invalid Slack message");
  const files = source?.files ?? [];
  if (!Array.isArray(files) || files.length > 16)
    throw invalidWebhook("Invalid Slack attachments");
  const reply = reaction ? ts : thread === ts ? undefined : thread;
  return [
    {
      type: "MESSAGE",
      message: {
        id: eventId,
        provider: "slack",
        conversationId: channel,
        externalId: reaction ? eventId : ts,
        direction: "INBOUND",
        sender: { type: "EXTERNAL_ID", value: user },
        recipients: [{ type: "EXTERNAL_ID", value: channel }],
        sentAt: new Date(Number(sent) * 1000).toISOString(),
        type: reaction ? "REACTION" : files.length ? "MEDIA" : "TEXT",
        ...(text !== undefined ? { text } : {}),
        ...(files.length ? { mediaAttachments: files.map(attachment) } : {}),
        ...(thread ? { threadExternalId: thread } : {}),
        ...(reply ? { replyToExternalId: reply } : {}),
        metadata: {
          ...metadata,
          eventKind: reaction ? "REACTION" : edited ? "EDITED" : "MESSAGE",
          ...(reaction ? { removed: event.type === "reaction_removed" } : {}),
        },
      },
    },
  ];
}

export function invalidSend(): never {
  throw new ProviderError(
    "Slack message is invalid or unsupported",
    false,
    "SLACK_INVALID_REQUEST",
  );
}

export function matchesBinding(
  binding: ConnectorConnectionContext,
  evidence?: Fields,
) {
  return Object.entries(binding).every(
    ([key, value]) =>
      !evidence || !(key in evidence) || evidence[key] === value,
  );
}

export function validateSend(
  message: CanonicalMessage,
  installation: SlackInstallation,
) {
  const {
    conversationId,
    sender,
    recipients,
    type,
    metadata,
    threadExternalId,
    replyToExternalId,
    mediaAttachments,
    text,
  } = message;
  if (
    message.provider !== "slack" ||
    message.direction !== "OUTBOUND" ||
    sender.type !== "EXTERNAL_ID" ||
    sender.value !== installation.botUserId ||
    !slackId(conversationId, channelId) ||
    recipients.length !== 1 ||
    recipients[0].type !== "EXTERNAL_ID" ||
    recipients[0].value !== conversationId ||
    !matchesBinding(installation, metadata) ||
    (metadata?.channelId !== undefined &&
      metadata.channelId !== conversationId) ||
    message.commentId ||
    message.interactive ||
    (threadExternalId && !isTimestamp(threadExternalId)) ||
    (replyToExternalId && !isTimestamp(replyToExternalId)) ||
    (type !== "MEDIA" && mediaAttachments?.length) ||
    (text && text.length > 40000)
  )
    invalidSend();
  if (type === "TEXT" && text?.trim()) return;
  if (
    type === "MEDIA" &&
    mediaAttachments?.length === 1 &&
    !mediaAttachments[0].url &&
    slackId(mediaAttachments[0].providerMediaId, fileId)
  )
    return;
  if (
    type === "REACTION" &&
    replyToExternalId &&
    slackId(text, reactionName) &&
    (metadata?.removed === undefined || typeof metadata.removed === "boolean")
  )
    return;
  invalidSend();
}
