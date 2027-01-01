import { createHash } from "node:crypto";
import {
  CanonicalMessageSchema,
  ChannelCapabilitiesSchema,
  ParticipantAddressSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
  type CanonicalMessagingEvent,
  type ParticipantAddress,
} from "../../../core/src/messaging-contract.js";
import { SMS_PROVIDER_IDS } from "../../../core/src/sms.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import { unifonicEndpoint } from "../sms/unifonic.js";
import { ProviderError } from "../types.js";
import {
  CUSTOM_HTTP_PROVIDER,
  inboundEvent,
  outboundFields,
} from "./canonical.js";
import type { MessagingAdapterRegistry } from "../messaging-adapter-registry.js";
import {
  type QuarantineReason,
  customHttpPresets,
  verifyInboundJsonWebhook,
  customHttpSignature,
  MappingError,
  parseCustomProviderDefinition,
  secretReference,
  type CustomProviderDefinition,
  executeCustomOutbound,
  OutboundRequestError,
  renderOutboundBody,
} from "./index.js";

export type CustomHttpScope = Readonly<
  ConnectorConnectionContext & { revisionId: string }
>;
export type CustomHttpAdapterConfig = {
  /** Return only an active, immutable revision from the authenticated connection. */
  resolveActive(scope: CustomHttpScope): Promise<
    | (CustomHttpScope & {
        definition: unknown;
        webhookSecretRef: string;
        localAddress: ParticipantAddress;
      })
    | undefined
  >;
  /** Enforce current revision and reference ownership on every secret read. */
  resolveSecret(
    scope: CustomHttpScope,
    reference: string,
  ): Promise<
    (CustomHttpScope & { reference: string; value: string }) | undefined
  >;
  /** Atomically persist the event with a unique tenant/connection/key, across revision changes. */
  acceptOnce(
    scope: CustomHttpScope,
    key: string,
    event: CanonicalMessagingEvent,
  ): Promise<"accepted" | "duplicate">;
  quarantine(
    scope: CustomHttpScope,
    reason: QuarantineReason | "INVALID_MAPPING",
  ): Promise<void>;
  now?: () => number;
  transport?: Parameters<typeof executeCustomOutbound>[4];
};

function destinationHost(url: string) {
  return new URL(url).hostname.replace(/\.$/u, "");
}

const nativeSmsIds = new Set<string>(Object.values(SMS_PROVIDER_IDS));
const nativeSmsHosts = new Set([
  ...Object.values(customHttpPresets)
    .filter(({ channelKind }) => channelKind === "SMS")
    .map(({ outbound }) => destinationHost(outbound.url)),
  destinationHost(unifonicEndpoint),
]);

function matches(scope: CustomHttpScope, binding: CustomHttpScope) {
  return (
    binding.tenantId === scope.tenantId &&
    binding.connectionId === scope.connectionId &&
    binding.revisionId === scope.revisionId
  );
}

function unavailable() {
  return new ProviderError(
    "Custom HTTP connection is unavailable",
    false,
    "CUSTOM_HTTP_UNAVAILABLE",
  );
}

function unknownOutcome(status?: number) {
  return new ProviderError(
    "Custom HTTP delivery outcome is unknown",
    false,
    "OUTCOME_UNKNOWN",
    status,
    false,
  );
}

// A custom body can discard mapped fields. Only advertise media when changing
// /media/url changes the serialized body. Ignore unrelated required inputs.
function carriesMedia(definition: CustomProviderDefinition) {
  const outbound = definition.mappings.outbound.filter(
    (rule) => rule.source === "/media/url",
  );
  const config = { ...definition, mappings: { inbound: [], outbound } };
  const body = (url: string) =>
    JSON.stringify(renderOutboundBody(config, { media: { url } }));
  return body("a") !== body("b");
}

/** Register with registry.registerCanonicalAdapter in a connection-scoped registry. */
export class CustomHttpMessagingAdapter implements CanonicalMessagingAdapter {
  readonly provider = CUSTOM_HTTP_PROVIDER;
  readonly channelType;
  readonly capabilities;

  private constructor(
    private readonly scope: CustomHttpScope,
    private readonly config: CustomHttpAdapterConfig,
    private readonly definition: CustomProviderDefinition,
    private readonly local: ParticipantAddress,
    private readonly webhookSecretRef: string,
  ) {
    // Only native SMS dispatch binds the sender and checks the actual recipient
    // against STOP. Neither signing nor relabeling a preset supplies that proof.
    const { auth, outbound } = definition;
    if (
      definition.channelKind === "SMS" ||
      nativeSmsIds.has(definition.identity.id) ||
      nativeSmsHosts.has(destinationHost(outbound.url)) ||
      (auth.scheme === "OAUTH2_CLIENT_CREDENTIALS" &&
        auth.tokenUrl &&
        nativeSmsHosts.has(destinationHost(auth.tokenUrl)))
    )
      throw unavailable();

    // Starter definitions can be unsigned. Only a fully bound revision can
    // publish capabilities to the registry.
    const { signatureHeader, timestampHeader, hmacAlgorithm } =
      definition.inbound;
    if (
      !signatureHeader ||
      !timestampHeader ||
      !hmacAlgorithm ||
      signatureHeader.toLowerCase() === timestampHeader.toLowerCase() ||
      Object.values(definition.auth).includes(webhookSecretRef) ||
      typeof config.resolveSecret !== "function" ||
      typeof config.acceptOnce !== "function" ||
      typeof config.quarantine !== "function"
    )
      throw unavailable();
    this.channelType = definition.channelKind;
    const { sendText, media, groups, receipts } = definition.capabilities;
    this.capabilities = Object.freeze(
      ChannelCapabilitiesSchema.parse({
        text: sendText,
        media: media && carriesMedia(definition),
        groups,
        direct: true,
        readReceipts: receipts,
        deliveryReceipts: receipts,
        location: false,
        choices: "NONE",
        templates: false,
        flows: false,
        reactions: false,
        customerServiceWindowSeconds: null,
        authModes: ["CUSTOM_HTTP"],
      }),
    );
  }

  static async register(
    registry: MessagingAdapterRegistry,
    scope: CustomHttpScope,
    config: CustomHttpAdapterConfig,
  ) {
    return registry.registerCanonicalAdapter(await this.create(scope, config));
  }

  static async create(
    { tenantId, connectionId, revisionId }: CustomHttpScope,
    config: CustomHttpAdapterConfig,
  ) {
    const scope = Object.freeze({ tenantId, connectionId, revisionId });
    for (const id of Object.values(scope))
      if (typeof id !== "string" || !id || id.trim() !== id)
        throw unavailable();
    try {
      const binding = await config.resolveActive(scope);
      if (!binding || !matches(scope, binding)) throw unavailable();
      return new CustomHttpMessagingAdapter(
        scope,
        config,
        parseCustomProviderDefinition(structuredClone(binding.definition)),
        ParticipantAddressSchema.parse(binding.localAddress),
        secretReference.parse(binding.webhookSecretRef),
      );
    } catch {
      throw unavailable();
    }
  }

  private readonly secret = async (reference: string) => {
    try {
      const result = await this.config.resolveSecret(this.scope, reference);
      if (
        !result ||
        !matches(this.scope, result) ||
        result.reference !== reference ||
        typeof result.value !== "string" ||
        !result.value.trim() ||
        /[\r\n]/u.test(result.value)
      )
        throw unavailable();
      return result.value;
    } catch {
      throw unavailable();
    }
  };

  private async quarantine(reason: QuarantineReason | "INVALID_MAPPING") {
    try {
      await this.config.quarantine(this.scope, reason);
    } catch {
      throw unavailable();
    }
  }

  private async verify(payload: unknown, headers: Headers) {
    const now = (this.config.now ?? Date.now)();
    const result = await verifyInboundJsonWebhook(
      this.definition,
      this.webhookSecretRef,
      payload,
      headers,
      this.secret,
      now,
    );
    if (!result.accepted) {
      await this.quarantine(result.reason);
      return undefined;
    }
    return { ...result, receivedAt: new Date(now).toISOString() };
  }

  async verifyWebhook(payload: unknown, headers: Headers) {
    return Boolean(await this.verify(payload, headers));
  }

  async normalizeWebhookEvents(
    payload: unknown,
    headers: Headers,
  ): Promise<readonly CanonicalMessagingEvent[]> {
    // Reverify on every call. The contract permits direct normalization and mutable byte arrays.
    const verified = await this.verify(payload, headers);
    if (!verified) return [];
    let event: CanonicalMessagingEvent;
    try {
      event = inboundEvent(
        this.definition,
        verified.payload,
        this.local,
        verified.receivedAt,
      );
    } catch {
      await this.quarantine("INVALID_MAPPING");
      return [];
    }
    const key = createHash("sha256").update(verified.dedupeKey).digest("hex");
    let result;
    try {
      result = await this.config.acceptOnce(this.scope, key, event);
    } catch {
      throw unavailable();
    }
    if (result === "duplicate") return [];
    if (result !== "accepted") throw unavailable();
    return [event];
  }

  private outboundTransport(): CustomHttpAdapterConfig["transport"] {
    const { transport, now = Date.now } = this.config;
    const { auth, outbound } = this.definition;
    const { algorithm, secret, signatureHeader, timestampHeader } = auth;
    const authHeaders =
      auth.scheme === "HMAC"
        ? [signatureHeader, timestampHeader]
        : [auth.scheme === "API_KEY_HEADER" ? auth.header : "Authorization"];
    const names = [
      ...authHeaders,
      outbound.idempotencyHeader,
      ...Object.keys(outbound.headers),
    ]
      .filter((name): name is string => !!name)
      .map((name) => name.toLowerCase());
    if (new Set(names).size !== names.length) throw unavailable();
    if (auth.scheme !== "HMAC") return transport;
    if (!algorithm || !secret || !signatureHeader) throw unavailable();

    // Sign the final serialized bytes after the executor has pinned the destination.
    return {
      ...transport,
      fetch: async (url, init) => {
        if (typeof init?.body !== "string")
          throw new OutboundRequestError("AUTH_FAILED", "Missing request body");
        const headers = new Headers(init.headers);
        const timestamp = timestampHeader
          ? String(Math.floor(now() / 1000))
          : undefined;
        if (timestampHeader && timestamp)
          headers.set(timestampHeader, timestamp);
        try {
          const signature = customHttpSignature(
            algorithm,
            await this.secret(secret),
            init.body,
            timestamp,
          );
          headers.set(signatureHeader, signature.toString("hex"));
        } catch {
          throw new OutboundRequestError("AUTH_FAILED", "Signing unavailable");
        }
        return (transport?.fetch ?? fetch)(url, { ...init, headers });
      },
    };
  }

  async sendCanonicalMessage(
    input: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    const message = CanonicalMessageSchema.parse(input);
    const fields = outboundFields(this.capabilities, message, this.local);
    const { tenantId, connectionId } = this.scope;
    // Retries across revision rotations must reuse the same key.
    const key = createHash("sha256")
      .update(JSON.stringify([tenantId, connectionId, message.id]))
      .digest("hex");
    let result;
    try {
      result = await executeCustomOutbound(
        this.definition,
        fields,
        key,
        this.secret,
        this.outboundTransport(),
      );
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (error instanceof MappingError)
        throw new ProviderError(
          "Invalid custom HTTP mapping",
          false,
          "CUSTOM_HTTP_MAPPING",
        );
      if (
        error instanceof OutboundRequestError &&
        error.code !== "OUTCOME_UNKNOWN"
      )
        throw new ProviderError(
          "Custom HTTP request failed",
          error.code === "DNS_FAILED",
          error.code,
        );
      throw unknownOutcome();
    }
    const { status, state } = result;
    if (state === "OUTCOME_UNKNOWN") throw unknownOutcome(status);
    if (state !== "SENT")
      throw new ProviderError(
        "Custom HTTP request was rejected",
        status === 429,
        "CUSTOM_HTTP_REJECTED",
        status,
      );
    return message;
  }
}
