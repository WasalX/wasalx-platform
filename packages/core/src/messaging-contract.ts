import { z } from "zod";

/** A configured channel name. Uppercase names keep persisted values stable while allowing new channels without a code change. */
export const ChannelTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/u, "Channel type must be an uppercase identifier");
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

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

export const ChannelCapabilitiesSchema = z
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
export type ChannelCapabilities = z.infer<typeof ChannelCapabilitiesSchema>;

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
  })
  .strict();
export type CanonicalConversation = z.infer<typeof CanonicalConversationSchema>;

export const CanonicalMessageSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    conversationId: z.string().trim().min(1).max(256),
    provider: z.string().trim().min(1).max(64),
    externalId: z.string().trim().min(1).max(512),
    direction: z.enum(["INBOUND", "OUTBOUND"]),
    sender: ParticipantAddressSchema,
    recipients: z.array(ParticipantAddressSchema).min(1).max(10_000),
    type: z.enum([
      "TEXT",
      "MEDIA",
      "LOCATION",
      "CHOICE",
      "TEMPLATE",
      "FLOW",
      "REACTION",
      "UNSUPPORTED",
    ]),
    text: z.string().max(65_536).optional(),
    sentAt: z.string().datetime({ offset: true }),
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
      };
    default:
      throw new Error(`Unsupported messaging provider: ${provider}`);
  }
}
