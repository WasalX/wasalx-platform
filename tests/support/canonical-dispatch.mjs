import { MessagingAdapterRegistry } from "../../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { nativeSmsCapabilities } from "../../services/connector-worker/dist/packages/connectors/src/sms/dispatch.js";
export const capabilities = nativeSmsCapabilities();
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
