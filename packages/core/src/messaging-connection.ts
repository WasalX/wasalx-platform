import { z } from "zod";
import {
  ChannelCapabilitiesSchema,
  channelCapabilitiesForProvider,
} from "./messaging-contract.js";

// These adapters inherit their settings from a verified legacy connection.
// New transports need an explicit validator and a credential ownership policy.
const inheritedConfiguration = z.strictObject({});
const legacyProviders = z.enum(["waha", "meta"]);

export function messagingConnectionProvider(provider: string) {
  const key = legacyProviders.safeParse(provider);
  if (!key.success) return undefined;
  return {
    provider: key.data,
    channelType: "WHATSAPP",
    capabilities: ChannelCapabilitiesSchema.parse(
      channelCapabilitiesForProvider(key.data),
    ),
    parseConfiguration: (value: unknown) => inheritedConfiguration.parse(value),
  };
}

const id = z.uuid().toLowerCase();

export const MessagingConnectionOnboardingSchema = z.strictObject({
  provider: legacyProviders,
  legacyConnectionId: id,
  configuration: inheritedConfiguration,
});

export const MessagingConnectionActivationSchema = z.strictObject({
  connectionId: id,
  body: z.strictObject({
    revisionId: id,
    expectedVersion: z.number().int().positive(),
  }),
});
