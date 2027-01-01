import { MessagingAdapterRegistry } from "../../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { smsCapabilities } from "../../services/connector-worker/dist/packages/connectors/src/sms/dispatch.js";
import { customHttpPresets } from "../../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
export const capabilities = smsCapabilities(customHttpPresets.twilioSms);
export function registry(sendCanonicalMessage, overrides) {
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter({
    provider: "custom",
    channelType: "SMS",
    capabilities,
    verifyWebhook: async () => false,
    normalizeWebhookEvents: async () => [],
    sendCanonicalMessage,
    ...overrides,
  });
  return registry;
}
