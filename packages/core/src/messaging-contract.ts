import { z } from "zod";

/** A configured channel name. Uppercase names keep persisted values stable while allowing new channels without a code change. */
export const ChannelTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/u, "Channel type must be an uppercase identifier");
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

/** Public catalog identities only. Tenant-defined adapter keys are private. */
export const catalogChannels = Object.freeze({
  waha: "WHATSAPP",
  meta: "WHATSAPP",
  email: "EMAIL",
  telegram: "TELEGRAM",
  slack: "SLACK",
  instagram: "INSTAGRAM",
  messenger: "MESSENGER",
  x: "X",
  tiktok: "TIKTOK",
  webchat: "WEB_CHAT",
  sms: "SMS",
} as const);

const catalogProviders = Object.keys(
  catalogChannels,
) as (keyof typeof catalogChannels)[];
const catalogTotal = z
  .strictObject({
    provider: z.enum(catalogProviders),
    channel: z.string(),
    configured: z.int().positive(),
    active: z.int().nonnegative(),
  })
  .refine(
    (row) =>
      row.channel === catalogChannels[row.provider] &&
      row.active <= row.configured,
  );
export type ConnectionCatalogTotal = z.infer<typeof catalogTotal>;
export const ConnectionCatalogSchema = z
  .array(catalogTotal)
  .max(catalogProviders.length)
  .refine(
    (rows) => new Set(rows.map((row) => row.provider)).size === rows.length,
  );

export const ParticipantAddressTypeSchema = z.enum([
  "PHONE",
  "EMAIL",
  "USERNAME",
  "EXTERNAL_ID",
]);
export type ParticipantAddressType = z.infer<
  typeof ParticipantAddressTypeSchema
>;

export const ParticipantAddressSchema = z
  .object({
    type: ParticipantAddressTypeSchema,
    value: z.string().trim().min(1).max(1024),
  })
  .strict();
export type ParticipantAddress = z.infer<typeof ParticipantAddressSchema>;

export const ChannelRegionalAvailabilitySchema = z.enum([
  "GLOBAL",
  "REGIONAL_RESTRICTED",
]);
export type ChannelRegionalAvailability = z.infer<
  typeof ChannelRegionalAvailabilitySchema
>;

export const ChannelAuthModeSchema = z.enum([
  "LINKED_DEVICE",
  "OAUTH2",
  "INSTAGRAM_LOGIN",
  "PAGE_OAUTH",
  "BOT_TOKEN",
  "API_KEY",
  "WEBHOOK_TOKEN",
  "CUSTOM_HTTP",
  "IMAP_SMTP",
]);
export type ChannelAuthMode = z.infer<typeof ChannelAuthModeSchema>;

type CanonicalJsonValue =
  | string
  | number
  | boolean
  | null
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

function isBoundedCanonicalJsonValue(
  value: unknown,
  depth = 0,
  state: { nodes: number } = { nodes: 0 },
): value is CanonicalJsonValue {
  if (++state.nodes > 512 || depth > 6) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 4_096;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return (
      value.length <= 64 &&
      value.every((entry) =>
        isBoundedCanonicalJsonValue(entry, depth + 1, state),
      )
    );
  }
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= 64 &&
    entries.every(
      ([key, entry]) =>
        /^[A-Za-z0-9_.:-]{1,64}$/u.test(key) &&
        isBoundedCanonicalJsonValue(entry, depth + 1, state),
    )
  );
}

/** Bounded JSON is used for provider-specific values without allowing an unbounded payload. */
export const CanonicalBoundedJsonSchema = z.custom<CanonicalJsonValue>(
  (value) => isBoundedCanonicalJsonValue(value),
  "Value exceeds the canonical metadata bounds",
);
type CanonicalMetadataValue = {
  [key: string]: CanonicalJsonValue;
};
export const CanonicalMetadataSchema = z.custom<CanonicalMetadataValue>(
  (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isBoundedCanonicalJsonValue(value),
  "Metadata must be a bounded object",
);
export type CanonicalMetadata = z.infer<typeof CanonicalMetadataSchema>;

// The original persisted shape predates capability defaults. Keep it exact so
// historical snapshots can be compared without inventing unrecorded policy.
export const LegacyChannelCapabilitiesSchema = z
  .object({
    text: z.boolean(),
    media: z.boolean(),
    location: z.boolean(),
    choices: z.enum(["NONE", "BUTTONS", "NUMBERED_TEXT"]),
    templates: z.boolean(),
    flows: z.boolean(),
    reactions: z.boolean(),
    groups: z.boolean(),
    direct: z.boolean(),
    customerServiceWindowSeconds: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type LegacyChannelCapabilities = z.infer<
  typeof LegacyChannelCapabilitiesSchema
>;

export const ChannelCapabilitiesSchema = LegacyChannelCapabilitiesSchema.extend(
  {
    threads: z.boolean().default(false),
    storyReplies: z.boolean().default(false),
    publicComments: z.boolean().default(false),
    publicCommentReplies: z.boolean().default(false),
    privateReplyFromCommentWindowSeconds: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .default(null),
    readReceipts: z.boolean().default(false),
    deliveryReceipts: z.boolean().default(false),
    typingIndicators: z.boolean().default(false),
    edits: z.boolean().default(false),
    deletes: z.boolean().default(false),
    userInitiatedOnly: z.boolean().default(false),
    messageTags: z.boolean().default(false),
    regionalAvailability: ChannelRegionalAvailabilitySchema.default("GLOBAL"),
    authModes: z.array(ChannelAuthModeSchema).max(9).default([]),
  },
);
export type ChannelCapabilities = z.infer<typeof ChannelCapabilitiesSchema>;
export type ChannelCapabilitiesInput = z.input<
  typeof ChannelCapabilitiesSchema
>;

const CanonicalParticipantSchema = z
  .object({
    address: ParticipantAddressSchema,
    displayName: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

export const CanonicalConversationSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    channelType: ChannelTypeSchema,
    provider: z.string().trim().min(1).max(64),
    externalId: z.string().trim().min(1).max(512),
    participants: z.array(CanonicalParticipantSchema).min(1).max(10_000),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    kind: z
      .enum(["DIRECT", "GROUP", "CHANNEL", "THREAD", "PUBLIC_COMMENT"])
      .optional(),
    threadExternalId: z.string().trim().min(1).max(512).optional(),
    metadata: CanonicalMetadataSchema.optional(),
  })
  .strict();
export type CanonicalConversation = z.infer<typeof CanonicalConversationSchema>;

export const CanonicalMessageTypeSchema = z.enum([
  "TEXT",
  "MEDIA",
  "LOCATION",
  "CHOICE",
  "TEMPLATE",
  "FLOW",
  "REACTION",
  "COMMENT",
  "STORY_REPLY",
  "SYSTEM",
  "UNSUPPORTED",
]);
export type CanonicalMessageType = z.infer<typeof CanonicalMessageTypeSchema>;

export const CanonicalMediaAttachmentSchema = z
  .object({
    type: z.enum([
      "IMAGE",
      "VIDEO",
      "AUDIO",
      "DOCUMENT",
      "STICKER",
      "FILE",
      "OTHER",
    ]),
    url: z.string().trim().min(1).max(2_048).optional(),
    mimeType: z.string().trim().min(1).max(256).optional(),
    fileName: z.string().trim().min(1).max(512).optional(),
    sizeBytes: z.number().int().nonnegative().max(100_000_000).optional(),
    providerMediaId: z.string().trim().min(1).max(512).optional(),
    metadata: CanonicalMetadataSchema.optional(),
  })
  .strict();
export type CanonicalMediaAttachment = z.infer<
  typeof CanonicalMediaAttachmentSchema
>;

export const CanonicalMessageSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    conversationId: z.string().trim().min(1).max(256),
    provider: z.string().trim().min(1).max(64),
    externalId: z.string().trim().min(1).max(512),
    direction: z.enum(["INBOUND", "OUTBOUND"]),
    sender: ParticipantAddressSchema,
    recipients: z.array(ParticipantAddressSchema).min(1).max(10_000),
    type: CanonicalMessageTypeSchema,
    text: z.string().max(65_536).optional(),
    sentAt: z.string().datetime({ offset: true }),
    replyToExternalId: z.string().trim().min(1).max(512).optional(),
    threadExternalId: z.string().trim().min(1).max(512).optional(),
    commentId: z.string().trim().min(1).max(512).optional(),
    mediaAttachments: z
      .array(CanonicalMediaAttachmentSchema)
      .max(16)
      .optional(),
    interactive: CanonicalMetadataSchema.optional(),
    metadata: CanonicalMetadataSchema.optional(),
  })
  .strict();
export type CanonicalMessage = z.infer<typeof CanonicalMessageSchema>;

export const CanonicalReceiptSchema = z
  .object({
    messageId: z.string().trim().min(1).max(256),
    provider: z.string().trim().min(1).max(64),
    externalMessageId: z.string().trim().min(1).max(512),
    status: z.enum(["SENT", "DELIVERED", "READ", "FAILED"]),
    receivedAt: z.string().datetime({ offset: true }),
    errorCode: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type CanonicalReceipt = z.infer<typeof CanonicalReceiptSchema>;

export const CanonicalMessagingEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("MESSAGE"),
      message: CanonicalMessageSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("RECEIPT"),
      receipt: CanonicalReceiptSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("CONVERSATION"),
      conversation: CanonicalConversationSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("EVENT"),
      eventType: z.string().trim().min(1).max(128),
      eventId: z.string().trim().min(1).max(256),
      metadata: CanonicalMetadataSchema.optional(),
    })
    .strict(),
]);
export type CanonicalMessagingEvent = z.infer<
  typeof CanonicalMessagingEventSchema
>;
export const CanonicalWebhookEventSchema = CanonicalMessagingEventSchema;
export type CanonicalWebhookEvent = CanonicalMessagingEvent;
export const CanonicalEventSchema = CanonicalMessagingEventSchema;
export type CanonicalEvent = CanonicalMessagingEvent;
export const CanonicalMessagingEventsSchema = z
  .array(CanonicalMessagingEventSchema)
  .max(1_000);

export function parseChannelType(value: unknown): ChannelType {
  return ChannelTypeSchema.parse(value);
}
export function parseChannelCapabilities(value: unknown): ChannelCapabilities {
  return ChannelCapabilitiesSchema.parse(value);
}
export function parseParticipantAddress(value: unknown): ParticipantAddress {
  return ParticipantAddressSchema.parse(value);
}
export function parseCanonicalConversation(
  value: unknown,
): CanonicalConversation {
  return CanonicalConversationSchema.parse(value);
}
export function parseCanonicalMessage(value: unknown): CanonicalMessage {
  return CanonicalMessageSchema.parse(value);
}
export function parseCanonicalReceipt(value: unknown): CanonicalReceipt {
  return CanonicalReceiptSchema.parse(value);
}
export function parseCanonicalMessagingEvent(
  value: unknown,
): CanonicalMessagingEvent {
  return CanonicalMessagingEventSchema.parse(value);
}
export function parseCanonicalMessagingEvents(
  value: unknown,
): CanonicalMessagingEvent[] {
  return CanonicalMessagingEventsSchema.parse(value);
}

/** The neutral adapter contract adds channel identity and a validated capability snapshot. */
export interface MessagingAdapter {
  readonly provider: string;
  readonly channelType: ChannelType;
  readonly capabilities: ChannelCapabilities;
  getState(connectionId: string): Promise<unknown>;
  getIdentity(connectionId: string): Promise<unknown>;
  listGroups(connectionId: string, cursor?: string): Promise<unknown>;
  normalizeWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<unknown>;
  send(input: unknown): Promise<unknown>;
}

/** Provider-neutral webhook and outbound contract used by omnichannel adapters. */
export interface CanonicalMessagingAdapter {
  readonly provider: string;
  readonly channelType: ChannelType;
  readonly capabilities: ChannelCapabilities;
  verifyWebhook(payload: unknown, headers: Headers): Promise<boolean>;
  normalizeWebhookEvents(
    payload: unknown,
    headers: Headers,
  ): Promise<readonly CanonicalMessagingEvent[]>;
  sendCanonicalMessage(message: CanonicalMessage): Promise<CanonicalMessage>;
}

/** The single capability projection used by bot-flow validation and adapters. */
export function channelCapabilitiesForProvider(
  provider: string,
): ChannelCapabilities {
  switch (provider) {
    case "meta":
      return {
        text: true,
        media: true,
        location: true,
        choices: "BUTTONS",
        templates: true,
        flows: true,
        reactions: false,
        groups: true,
        direct: true,
        customerServiceWindowSeconds: 86_400,
        threads: false,
        storyReplies: false,
        publicComments: false,
        publicCommentReplies: false,
        privateReplyFromCommentWindowSeconds: null,
        readReceipts: true,
        deliveryReceipts: true,
        typingIndicators: true,
        edits: false,
        deletes: false,
        userInitiatedOnly: false,
        messageTags: false,
        regionalAvailability: "GLOBAL",
        authModes: ["PAGE_OAUTH", "OAUTH2"],
      };
    case "waha":
      return {
        text: true,
        media: true,
        location: true,
        choices: "NUMBERED_TEXT",
        templates: false,
        flows: false,
        reactions: true,
        groups: true,
        direct: true,
        customerServiceWindowSeconds: null,
        threads: false,
        storyReplies: false,
        publicComments: false,
        publicCommentReplies: false,
        privateReplyFromCommentWindowSeconds: null,
        readReceipts: true,
        deliveryReceipts: true,
        typingIndicators: true,
        edits: true,
        deletes: true,
        userInitiatedOnly: false,
        messageTags: false,
        regionalAvailability: "GLOBAL",
        authModes: ["API_KEY", "LINKED_DEVICE"],
      };
    default:
      throw new Error(`Unsupported messaging provider: ${provider}`);
  }
}
