import type { PoolClient } from "pg";
import { z } from "zod";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
} from "../../../packages/core/src/messaging-contract.ts";
import type {
  DirectProviderMessage,
  ProviderMessage,
} from "../../../packages/connectors/src/types.js";

import {
  type Binding,
  persistLegacyProjection,
} from "../../../packages/core/src/canonical-message-persistence.ts";

export type NormalizedInsert = {
  id: string;
  mapping: Pick<Binding, "connectionId" | "revisionId"> | null;
};

// A scalar subquery rejects multiple working mappings. Keep this inside the
// INSERT so unmapped traffic and duplicates need no additional round trip.
export const mappedConnectionSql = `(SELECT jsonb_build_object(
    'connectionId',mc.id,'revisionId',mc.active_revision_id)
  FROM messaging_connections mc
  WHERE mc.tenant_id=normalized_messages.tenant_id
    AND mc.legacy_connection_id=normalized_messages.connection_id
    AND mc.state='WORKING')`;

// Provider identities are opaque. Trimming them can merge distinct messages,
// participants or chats, and breaks the exact join back to the legacy row.
const opaqueId = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u);
const chatId = opaqueId(512);
const address = CanonicalMessageSchema.shape.sender.extend({ value: chatId });
function mappedSchema(messageId: z.ZodString) {
  return CanonicalMessageSchema.extend({
    conversationId: chatId,
    externalId: messageId,
    replyToExternalId: messageId.optional(),
    sender: address,
    recipients: z.array(address).length(1),
  });
}
const mappedMessages = {
  waha: mappedSchema(opaqueId(1024)),
  meta: mappedSchema(chatId),
};

export function whatsAppMessage(
  source: ProviderMessage | DirectProviderMessage,
  text: string,
  normalizedId: string,
): CanonicalMessage {
  const direct = "input" in source;
  const chat = direct ? source.chatId : source.groupId;
  const participant = direct ? source.senderId : source.participantId;
  const self = { type: "EXTERNAL_ID", value: source.connectionId } as const;
  const remote = {
    type: /^\+[1-9]\d{5,14}$/u.test(participant) ? "PHONE" : "EXTERNAL_ID",
    value: participant,
  } as const;
  const types = {
    text: "TEXT",
    choice: "CHOICE",
    location: "LOCATION",
    reaction: "REACTION",
    unsupported: "UNSUPPORTED",
    flow_response: "FLOW",
  } as const;
  const parsed = mappedMessages[source.provider].safeParse({
    id: normalizedId,
    conversationId: chat,
    externalId: source.messageId,
    provider: source.provider,
    direction: source.fromMe ? "OUTBOUND" : "INBOUND",
    sender: source.fromMe ? self : remote,
    recipients: [
      direct && !source.fromMe ? self : { type: "EXTERNAL_ID", value: chat },
    ],
    type: source.media
      ? "MEDIA"
      : direct
        ? types[source.input.type]
        : source.eventKind === "REACTION" || source.eventKind === "CHOICE"
          ? source.eventKind
          : "TEXT",
    // Form submissions may contain tokens or arbitrary provider fields.
    text: direct && source.input.type === "flow_response" ? undefined : text,
    sentAt: source.timestamp,
    replyToExternalId: source.quotedMessageId,
  });
  if (!parsed.success) throw new Error("Invalid canonical WhatsApp message");
  return parsed.data;
}

export async function persistMappedWhatsAppMessage(
  client: PoolClient,
  event: Pick<Binding, "tenantId" | "connectionId" | "provider"> & {
    id: string;
  },
  row: NormalizedInsert,
  source: ProviderMessage | DirectProviderMessage,
  text: string,
) {
  if (!row.mapping) return;
  if (
    event.connectionId !== source.connectionId ||
    event.provider !== source.provider ||
    source.fromApi
  )
    throw new Error("Canonical legacy message binding mismatch");
  return persistLegacyProjection(
    client,
    {
      ...row.mapping,
      tenantId: event.tenantId,
      channelType: "WHATSAPP",
      provider: event.provider,
    },
    whatsAppMessage(source, text, row.id),
    {
      normalizedId: row.id,
      connectionId: event.connectionId,
      eventId: event.id,
      direct: "input" in source,
    },
  );
}
