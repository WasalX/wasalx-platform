import {
  CanonicalMessageSchema,
  CanonicalMessagingEventsSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
  type CanonicalMessagingEvent,
  ChannelCapabilitiesSchema,
  ChannelTypeSchema,
  channelCapabilitiesForProvider,
  type ChannelCapabilities,
  type ChannelCapabilitiesInput,
  type ChannelType,
  type MessagingAdapter,
} from "../../core/src/messaging-contract.js";
import { MetaGroupsAdapter, type MetaConfig } from "./meta.js";
import { WahaAdapter } from "./waha.js";
import {
  SlackAdapter,
  SLACK_CHANNEL_CAPABILITIES,
  type SlackConfig,
} from "./slack/index.js";
import {
  TelegramAdapter,
  TELEGRAM_CHANNEL_CAPABILITIES,
  type TelegramConfig,
} from "./telegram/index.js";
import type {
  AgentReplySignal,
  AgentReplySignalInput,
  DirectProviderIdentityChange,
  DirectProviderMessage,
  MessagingProviderAdapter,
  PreparedProviderMedia,
  ProviderGroup,
  ProviderIdentity,
  ProviderMessage,
  ProviderMessageMutation,
  ProviderReceipt,
  SendMessage,
} from "./types.js";

export type MessagingAdapterRegistration = {
  provider: string;
  channelType: ChannelType;
  capabilities: ChannelCapabilitiesInput;
  adapter: MessagingProviderAdapter;
};

export type CanonicalMessagingAdapterRegistration =
  | CanonicalMessagingAdapter
  | {
      provider: string;
      channelType: ChannelType;
      capabilities: ChannelCapabilitiesInput;
      adapter: CanonicalMessagingAdapter;
    };

export const WAHA_CHANNEL_CAPABILITIES: ChannelCapabilities = Object.freeze(
  channelCapabilitiesForProvider("waha"),
);
export const META_CHANNEL_CAPABILITIES: ChannelCapabilities = Object.freeze(
  channelCapabilitiesForProvider("meta"),
);
export { SLACK_CHANNEL_CAPABILITIES, TELEGRAM_CHANNEL_CAPABILITIES };

/** A validated metadata wrapper that forwards every provider operation unchanged. */
export class RegisteredMessagingAdapter implements MessagingAdapter {
  readonly provider: string;
  readonly channelType: ChannelType;
  readonly capabilities: ChannelCapabilities;
  readonly delegate: MessagingProviderAdapter;
  readonly canonicalDelegate?: CanonicalMessagingAdapter;

  constructor(
    registration:
      MessagingAdapterRegistration | CanonicalMessagingAdapterRegistration,
  ) {
    if (!registration || typeof registration !== "object") {
      throw new TypeError("Messaging adapter registration is required");
    }
    const implementation =
      "adapter" in registration ? registration.adapter : registration;
    const canonicalImplementation =
      implementation as Partial<CanonicalMessagingAdapter>;
    const legacyImplementation =
      implementation as Partial<MessagingProviderAdapter>;
    const provider = registration.provider.trim();
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(provider)) {
      throw new TypeError("Messaging adapter provider is invalid");
    }
    this.provider = provider;
    this.channelType = ChannelTypeSchema.parse(registration.channelType);
    this.capabilities = ChannelCapabilitiesSchema.parse(
      registration.capabilities,
    );
    const isCanonical =
      typeof canonicalImplementation.verifyWebhook === "function" &&
      typeof canonicalImplementation.normalizeWebhookEvents === "function" &&
      typeof canonicalImplementation.sendCanonicalMessage === "function";
    const isLegacy =
      typeof legacyImplementation.getState === "function" &&
      typeof legacyImplementation.send === "function";
    if (!isCanonical && !isLegacy) {
      throw new TypeError("Messaging adapter implementation is invalid");
    }
    this.delegate = implementation as MessagingProviderAdapter;
    if (isCanonical)
      this.canonicalDelegate = implementation as CanonicalMessagingAdapter;
  }

  getState(connectionId: string): Promise<unknown> {
    return this.delegate.getState(connectionId);
  }
  getIdentity(connectionId: string): Promise<ProviderIdentity> {
    return this.delegate.getIdentity(connectionId);
  }
  listGroups(
    connectionId: string,
    cursor?: string,
  ): Promise<{ groups: ProviderGroup[]; nextCursor?: string }> {
    return this.delegate.listGroups(connectionId, cursor);
  }
  normalizeWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<ProviderMessage | null> {
    return this.delegate.normalizeWebhook(connectionId, payload, headers);
  }
  normalizeDirectWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<DirectProviderMessage | null> {
    if (!this.delegate.normalizeDirectWebhook) return Promise.resolve(null);
    return this.delegate.normalizeDirectWebhook(connectionId, payload, headers);
  }
  normalizeIdentityChangeWebhook(
    connectionId: string,
    payload: unknown,
  ): Promise<DirectProviderIdentityChange | null> {
    if (!this.delegate.normalizeIdentityChangeWebhook)
      return Promise.resolve(null);
    return this.delegate.normalizeIdentityChangeWebhook(connectionId, payload);
  }
  normalizeMutationWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<ProviderMessageMutation | null> {
    if (!this.delegate.normalizeMutationWebhook) return Promise.resolve(null);
    return this.delegate.normalizeMutationWebhook(
      connectionId,
      payload,
      headers,
    );
  }
  normalizeReceipts(
    connectionId: string,
    payload: unknown,
    receivedAt?: string,
    connectionEngine?: "GOWS" | "NOWEB",
  ): Promise<ProviderReceipt[]> {
    if (!this.delegate.normalizeReceipts) return Promise.resolve([]);
    return this.delegate.normalizeReceipts(
      connectionId,
      payload,
      receivedAt,
      connectionEngine,
    );
  }
  prepareMedia(input: SendMessage): Promise<PreparedProviderMedia> {
    if (!this.delegate.prepareMedia)
      return Promise.reject(new Error("Media preparation is unsupported"));
    return this.delegate.prepareMedia(input);
  }
  agentReplySignals(input: AgentReplySignalInput): AgentReplySignal[] {
    return this.delegate.agentReplySignals?.(input) ?? [];
  }
  send(input: SendMessage) {
    if (!this.delegate?.send) {
      return Promise.reject(
        new Error("Canonical messaging adapters do not support legacy send"),
      );
    }
    return this.delegate.send(input);
  }

  verifyWebhook(payload: unknown, headers: Headers): Promise<boolean> {
    if (!this.canonicalDelegate)
      return Promise.reject(
        new Error("Canonical webhook verification is unsupported"),
      );
    return this.canonicalDelegate
      .verifyWebhook(payload, headers)
      .then((result) => {
        if (typeof result !== "boolean")
          throw new TypeError(
            "Canonical webhook verification must return a boolean",
          );
        return result;
      });
  }

  normalizeWebhookEvents(
    payload: unknown,
    headers: Headers,
  ): Promise<readonly CanonicalMessagingEvent[]> {
    if (!this.canonicalDelegate)
      return Promise.reject(
        new Error("Canonical webhook normalization is unsupported"),
      );
    return this.canonicalDelegate
      .normalizeWebhookEvents(payload, headers)
      .then((events) => CanonicalMessagingEventsSchema.parse(events));
  }

  sendCanonicalMessage(message: CanonicalMessage): Promise<CanonicalMessage> {
    if (!this.canonicalDelegate)
      return Promise.reject(
        new Error("Canonical message sending is unsupported"),
      );
    const validated = CanonicalMessageSchema.parse(message);
    return this.canonicalDelegate
      .sendCanonicalMessage(validated)
      .then((result) => {
        const ack = CanonicalMessageSchema.parse(result);
        if (
          ack.externalId !== result.externalId ||
          ack.replyToExternalId !== result.replyToExternalId
        )
          throw new TypeError("Invalid canonical acknowledgment identifiers");
        return ack;
      });
  }
}

export class MessagingAdapterRegistry {
  private readonly adapters = new Map<string, RegisteredMessagingAdapter>();

  constructor(initial: readonly MessagingAdapterRegistration[] = []) {
    for (const registration of initial) this.register(registration);
  }

  register(
    registration: MessagingAdapterRegistration,
  ): RegisteredMessagingAdapter {
    const adapter =
      registration instanceof RegisteredMessagingAdapter
        ? registration
        : new RegisteredMessagingAdapter(registration);
    if (this.adapters.has(adapter.provider)) {
      throw new Error(
        `Messaging adapter is already registered: ${adapter.provider}`,
      );
    }
    this.adapters.set(adapter.provider, adapter);
    return adapter;
  }

  registerCanonicalAdapter(
    registration: CanonicalMessagingAdapterRegistration,
  ): RegisteredMessagingAdapter {
    const adapter = new RegisteredMessagingAdapter(registration);
    if (!adapter.canonicalDelegate)
      throw new TypeError(
        "Canonical messaging adapter implementation is invalid",
      );
    return this.registerUnique(adapter);
  }

  private registerUnique(
    adapter: RegisteredMessagingAdapter,
  ): RegisteredMessagingAdapter {
    if (this.adapters.has(adapter.provider)) {
      throw new Error(
        `Messaging adapter is already registered: ${adapter.provider}`,
      );
    }
    this.adapters.set(adapter.provider, adapter);
    return adapter;
  }

  registerWaha(
    config: ConstructorParameters<typeof WahaAdapter>[0],
  ): RegisteredMessagingAdapter {
    return this.register({
      provider: "waha",
      channelType: "WHATSAPP",
      capabilities: WAHA_CHANNEL_CAPABILITIES,
      adapter: new WahaAdapter(config),
    });
  }

  registerMeta(config: MetaConfig): RegisteredMessagingAdapter {
    return this.register({
      provider: "meta",
      channelType: "WHATSAPP",
      capabilities: META_CHANNEL_CAPABILITIES,
      adapter: new MetaGroupsAdapter(config),
    });
  }

  registerSlack(config: SlackConfig): RegisteredMessagingAdapter {
    return this.register({
      provider: "slack",
      channelType: "SLACK",
      capabilities: SLACK_CHANNEL_CAPABILITIES,
      adapter: new SlackAdapter(config),
    });
  }

  registerTelegram(config: TelegramConfig): RegisteredMessagingAdapter {
    return this.register({
      provider: "telegram",
      channelType: "TELEGRAM",
      capabilities: TELEGRAM_CHANNEL_CAPABILITIES,
      adapter: new TelegramAdapter(config),
    });
  }

  get(
    provider: string,
    channelType?: ChannelType,
  ): RegisteredMessagingAdapter | undefined {
    const adapter = this.adapters.get(provider);
    if (!adapter || (channelType && adapter.channelType !== channelType))
      return undefined;
    return adapter;
  }

  getCanonical(provider: string): RegisteredMessagingAdapter | undefined {
    const adapter = this.get(provider);
    return adapter?.canonicalDelegate ? adapter : undefined;
  }

  lookup(
    provider: string,
    channelType?: ChannelType,
  ): RegisteredMessagingAdapter | undefined {
    return this.get(provider, channelType);
  }

  require(
    provider: string,
    channelType?: ChannelType,
  ): RegisteredMessagingAdapter {
    const adapter = this.get(provider, channelType);
    if (!adapter)
      throw new Error(
        `Messaging adapter is not registered: ${provider}${
          channelType ? `/${channelType}` : ""
        }`,
      );
    return adapter;
  }

  list(): readonly RegisteredMessagingAdapter[] {
    return [...this.adapters.values()];
  }
}

export function registerMessagingAdapter(
  registration: MessagingAdapterRegistration,
): RegisteredMessagingAdapter {
  return new RegisteredMessagingAdapter(registration);
}

export function registerCanonicalAdapter(
  registration: CanonicalMessagingAdapterRegistration,
): RegisteredMessagingAdapter {
  const adapter = new RegisteredMessagingAdapter(registration);
  if (!adapter.canonicalDelegate)
    throw new TypeError(
      "Canonical messaging adapter implementation is invalid",
    );
  return adapter;
}
