import {
  CanonicalMessagingEventSchema,
  type CanonicalMessagingEvent,
  type CanonicalMessage,
  type ParticipantAddress,
} from "../../../core/src/messaging-contract.js";
import { ProviderError } from "../types.js";
import type { CustomProviderDefinition } from "./schema.js";
import { mapInbound } from "./mapping.js";

export const CUSTOM_HTTP_PROVIDER = "custom_http";

function identifier(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value))
    return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new TypeError("Invalid mapped identifier");
}

export function inboundEvent(
  definition: CustomProviderDefinition,
  payload: unknown,
  localAddress: ParticipantAddress,
  receivedAt: string,
): CanonicalMessagingEvent {
  const fields = mapInbound(definition, payload);
  const { capabilities } = definition;
  const receipt = fields.receipt as Record<string, unknown> | undefined;
  const kind =
    fields.eventKind === undefined
      ? receipt
        ? "RECEIPT"
        : "MESSAGE"
      : fields.eventKind;
  if (kind === "RECEIPT" && capabilities.receipts && receipt) {
    const externalMessageId = identifier(receipt.externalMessageId);
    return CanonicalMessagingEventSchema.parse({
      type: "RECEIPT",
      receipt: {
        provider: CUSTOM_HTTP_PROVIDER,
        messageId:
          fields.messageId === undefined
            ? externalMessageId
            : identifier(fields.messageId),
        externalMessageId,
        status:
          typeof receipt.status === "string"
            ? receipt.status.toUpperCase()
            : undefined,
        receivedAt: receipt.timestamp ?? fields.timestamp ?? receivedAt,
      },
    });
  }

  const media = fields.media as Record<string, unknown> | undefined;
  if (
    kind !== "MESSAGE" ||
    receipt ||
    (fields.groupId !== undefined && !capabilities.groups) ||
    (fields.text !== undefined && !capabilities.receiveText) ||
    (media
      ? !capabilities.media || !media.url
      : typeof fields.text !== "string" || !fields.text.trim())
  )
    throw new TypeError("Invalid mapped message");
  const messageId = identifier(fields.messageId);
  const sender: ParticipantAddress =
    fields.participantId !== undefined
      ? { type: "EXTERNAL_ID", value: identifier(fields.participantId) }
      : { type: "PHONE", value: identifier(fields.participantPhone) };
  return CanonicalMessagingEventSchema.parse({
    type: "MESSAGE",
    message: {
      id: messageId,
      externalId: messageId,
      provider: CUSTOM_HTTP_PROVIDER,
      conversationId:
        fields.groupId === undefined
          ? sender.value
          : identifier(fields.groupId),
      direction: "INBOUND",
      sender,
      recipients: [localAddress],
      type: media ? "MEDIA" : "TEXT",
      ...(fields.text !== undefined && { text: fields.text }),
      ...(media && {
        mediaAttachments: [
          {
            ...media,
            type:
              typeof media.type === "string"
                ? media.type.toUpperCase()
                : "FILE",
          },
        ],
      }),
      ...(fields.quotedMessageId !== undefined && {
        replyToExternalId: identifier(fields.quotedMessageId),
      }),
      sentAt: fields.timestamp ?? receivedAt,
    },
  });
}

export function outboundFields(
  definition: CustomProviderDefinition,
  message: CanonicalMessage,
  localAddress: ParticipantAddress,
) {
  const { capabilities } = definition;
  const [recipient] = message.recipients;
  const media = message.mediaAttachments?.[0];
  if (
    message.provider !== CUSTOM_HTTP_PROVIDER ||
    message.direction !== "OUTBOUND" ||
    message.sender.type !== localAddress.type ||
    message.sender.value !== localAddress.value ||
    message.recipients.length !== 1 ||
    message.interactive ||
    message.threadExternalId ||
    message.commentId ||
    (message.text !== undefined && !capabilities.sendText) ||
    !(
      (message.type === "TEXT" && !media && message.text?.trim()) ||
      (message.type === "MEDIA" &&
        capabilities.media &&
        message.mediaAttachments?.length === 1 &&
        media?.url)
    )
  )
    throw new ProviderError(
      "Unsupported custom HTTP message",
      false,
      "CUSTOM_HTTP_INVALID_MESSAGE",
    );

  return {
    messageId: message.id,
    participantId: recipient.value,
    ...(recipient.type === "PHONE" && { participantPhone: recipient.value }),
    ...(capabilities.groups && { groupId: message.conversationId }),
    text: message.text,
    quotedMessageId: message.replyToExternalId,
    timestamp: message.sentAt,
    eventKind: "MESSAGE",
    ...(media && {
      media: {
        type: media.type,
        url: media.url,
        mimeType: media.mimeType,
        fileName: media.fileName,
      },
    }),
  };
}
