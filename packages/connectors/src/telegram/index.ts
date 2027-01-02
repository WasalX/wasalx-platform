import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import {
  fetchOnceWithPool,
  fetchWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import {
  CanonicalMessageSchema,
  type CanonicalMessagingAdapter,
  type CanonicalMessage,
  type CanonicalMessagingEvent,
  type ChannelCapabilities,
} from "../../../core/src/messaging-contract.js";
import { providerCapabilities } from "../../../core/src/messaging-providers.js";
import {
  ProviderError,
  type ConnectionState,
  type MessagingProviderAdapter,
  type ProviderGroup,
  type ProviderIdentity,
  type ProviderMessage,
  type SendMessage,
} from "../types.js";
import type { ConnectorSecretResolver } from "../slack/index.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import {
  assertPublicProviderEndpoint,
  canonicalProviderBaseUrl,
  type ResolveDns,
} from "../provider-endpoint-policy.js";
import { OutboundRequestError } from "../custom-http/ssrf.js";
import type {
  TelegramSetupDependencies,
  TelegramInstallation,
} from "./setup.js";
import {
  chatType as telegramChatType,
  fileId,
  inlineKeyboard,
  invalidRequest,
  messageId as validMessageId,
  telegramEvents,
  messageNumber,
  messageRef,
  topicId,
  telegramRequest,
} from "./canonical.js";
import {
  telegramUpload,
  type TelegramOutboundUpload,
} from "./outbound-media.js";

export type { TelegramOutboundUpload } from "./outbound-media.js";

const DEFAULT_BASE_URL = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_TOKEN_LENGTH = 4_096;
export { DEFAULT_BASE_URL as TELEGRAM_API_BASE };

export const TELEGRAM_CHANNEL_CAPABILITIES: ChannelCapabilities =
  providerCapabilities.telegram;

export type TelegramConfig = {
  /** Trusted scope for this registry instance. Omit only for legacy connections. */
  canonicalContext?: Readonly<ConnectorConnectionContext>;
  /** Server-only, for a single canonical byte upload under the dispatch lock. */
  outboundUpload?: TelegramOutboundUpload;
  now?: () => number;
  connectionContextFor?: (
    connectionId: string,
  ) =>
    | ConnectorConnectionContext
    | undefined
    | Promise<ConnectorConnectionContext | undefined>;
  credentialsFor?: (context: ConnectorConnectionContext) =>
    | Promise<
        | { botToken: string; webhookSecretToken: string }
        | ({
            botToken: string;
            webhookSecretToken: string;
          } & ConnectorConnectionContext)
        | undefined
      >
    | { botToken: string; webhookSecretToken: string }
    | ({
        botToken: string;
        webhookSecretToken: string;
      } & ConnectorConnectionContext)
    | undefined;
  resolveSecret?: ConnectorSecretResolver;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDns;
  identityFor?: (connectionId: string) => ProviderIdentity;
};

type TelegramCredentialBinding = ConnectorConnectionContext & {
  botToken: string;
  webhookSecretToken: string;
};

export const TelegramProviderConfigSchema = z
  .strictObject({
    tenantId: z.uuid(),
    connectionId: z.uuid(),
    botId: z.string().regex(/^[1-9][0-9]{0,15}$/u),
    secretReference: z.string().max(512),
  })
  .refine(({ tenantId, connectionId, secretReference }) => {
    const prefix = `secret://${tenantId}/connections/${connectionId}/telegram/`;
    return (
      secretReference.startsWith(prefix) &&
      z.uuidv4().safeParse(secretReference.slice(prefix.length)).success
    );
  });

const BOT_TOKEN = /^[1-9][0-9]{0,15}:[A-Za-z0-9_-]+$/u;
const credentialSchema = z.strictObject({
  accessToken: z.string().min(16).max(MAX_TOKEN_LENGTH).regex(BOT_TOKEN),
  hmacKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
});

type Transport = Pick<
  TelegramConfig,
  "resolveDns" | "fetchImpl" | "timeoutMs" | "now"
>;
type NativeDependencies = Transport &
  Pick<TelegramConfig, "outboundUpload"> &
  TelegramSetupDependencies["secrets"] & {
    /** Server-owned origin and current revision claim, used only by getState. */
    health?: Pick<TelegramSetupDependencies, "webhookOrigin" | "withBotClaim">;
  };

export function createTelegramAdapter(
  binding: unknown,
  deps: NativeDependencies,
): CanonicalMessagingAdapter {
  const { tenantId, connectionId, secretReference, botId } =
    TelegramProviderConfigSchema.parse(binding);
  const scope = { tenantId, connectionId };
  const secrets = {
    async resolveRoutingCredential(ref, owner) {
      const value = await deps.resolveRoutingCredential(ref, owner);
      const credential = credentialSchema.parse(value);
      if (!credential.accessToken.startsWith(botId + ":"))
        throw credentialContextError("Telegram bot mismatch");
      return credential;
    },
  } satisfies TelegramSetupDependencies["secrets"];
  const config: TelegramConfig = {
    ...deps,
    canonicalContext: scope,
    connectionContextFor: () => scope,
    credentialsFor: () => ({
      botToken: secretReference,
      webhookSecretToken: secretReference,
    }),
    resolveSecret: async (ref, purpose) => {
      const { accessToken, hmacKey } = await secrets.resolveRoutingCredential(
        ref,
        {
          kind: "exact",
          expectedReference: secretReference,
        },
      );
      return purpose === "bot token" ? accessToken : hmacKey;
    },
  };
  return new TelegramAdapter(
    config,
    deps.health && { botId, secretReference, health: deps.health, secrets },
  );
}

export function verifyTelegramWebhookSecret(
  headers: Headers,
  expectedSecret: string,
): true {
  const actual = headers.get("x-telegram-bot-api-secret-token");
  const allowed = /^[A-Za-z0-9_-]{1,256}$/u;
  if (
    !actual ||
    typeof expectedSecret !== "string" ||
    !allowed.test(actual) ||
    !allowed.test(expectedSecret)
  ) {
    throw invalidWebhook("Telegram webhook secret is invalid");
  }
  const actualBytes = Buffer.from(actual.padEnd(256, "\0"));
  const expectedBytes = Buffer.from(expectedSecret.padEnd(256, "\0"));
  if (!timingSafeEqual(actualBytes, expectedBytes)) {
    throw invalidWebhook("Telegram webhook secret is invalid");
  }
  return true;
}

export class TelegramAdapter
  implements MessagingProviderAdapter, CanonicalMessagingAdapter
{
  // Telegram is registered through the widened neutral registry provider name.
  readonly provider = "telegram" as unknown as "waha" | "meta";
  readonly channelType = "TELEGRAM" as const;
  readonly capabilities = TELEGRAM_CHANNEL_CAPABILITIES;
  private readonly config: TelegramConfig;
  private readonly scope?: Readonly<ConnectorConnectionContext>;
  private readonly baseUrl: URL;
  private readonly timeoutMs: number;

  constructor(
    config: TelegramConfig,
    private readonly native?: TelegramInstallation & {
      health: NonNullable<NativeDependencies["health"]>;
      secrets: TelegramSetupDependencies["secrets"];
    },
  ) {
    if (!config || typeof config !== "object")
      throw new Error("Telegram configuration is required");
    this.config = {
      ...config,
      outboundUpload: config.outboundUpload && { ...config.outboundUpload },
    };
    if (config.canonicalContext !== undefined) {
      const scope = config.canonicalContext;
      if (!scope || !validConnectionContext(scope, scope.connectionId))
        throw credentialContextError("Telegram canonical context is invalid");
      const { tenantId, connectionId } = scope;
      this.scope = Object.freeze({ tenantId, connectionId });
    }
    this.baseUrl = apiBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL);
    this.timeoutMs = boundedTimeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!config.connectionContextFor)
      throw new Error("Telegram connection context resolver is required");
    if (!config.credentialsFor)
      throw new Error("Telegram connection credentials resolver is required");
  }

  private canonicalScope() {
    if (!this.scope)
      throw credentialContextError("Telegram canonical context is required");
    return this.scope;
  }

  async verifyWebhook(payload: unknown, headers: Headers): Promise<boolean> {
    try {
      await this.normalizeWebhookEvents(payload, headers);
      return true;
    } catch (error) {
      if (
        error instanceof ProviderError &&
        error.code === "TELEGRAM_INVALID_WEBHOOK"
      )
        return false;
      throw error;
    }
  }

  async normalizeWebhookEvents(
    payload: unknown,
    headers: Headers,
  ): Promise<CanonicalMessagingEvent[]> {
    await this.authenticate(this.canonicalScope().connectionId, headers);
    return telegramEvents(payload, this.config.now ?? Date.now);
  }

  async sendCanonicalMessage(
    message: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    const scope = this.canonicalScope();
    const parsed = CanonicalMessageSchema.safeParse(message);
    if (!parsed.success) throw invalidRequest();
    const input = parsed.data;
    const meta = input.metadata;
    for (const key of ["tenantId", "connectionId"] as const)
      if (meta && key in meta && meta[key] !== scope[key])
        throw credentialContextError("Message must match the connection");
    const { method, body, upload } = telegramRequest(input);
    if (this.config.outboundUpload && !upload) throw invalidRequest();
    const binding = await this.resolveBinding(scope.connectionId);
    const payload = upload
      ? await telegramUpload(
          this.config.outboundUpload,
          scope,
          input,
          upload,
          body,
          this.timeoutMs,
        )
      : body;
    const externalId = await this.sendRequest(method, payload, binding);
    return { ...input, externalId };
  }

  async getState(connectionId: string): Promise<{ state: ConnectionState }> {
    const binding = await this.resolveBinding(connectionId);
    if (!this.native) return { state: "DEGRADED" };
    const { botId, secretReference, health, secrets } = this.native;
    if (
      binding.botToken !== secretReference ||
      binding.webhookSecretToken !== secretReference
    )
      throw credentialContextError("Telegram installation mismatch");
    try {
      // Setup's HTTP client extends this adapter. Load it only for explicit probes.
      const { telegramBotHealth } = await import("./setup.js");
      const { route } = await telegramBotHealth(
        {
          webhookOrigin: health.webhookOrigin,
          withBotClaim: (request, work) => health.withBotClaim(request, work),
          fetchImpl: this.config.fetchImpl,
          resolveDns: this.config.resolveDns,
          timeoutMs: this.timeoutMs,
          secrets,
        },
        this.canonicalScope(),
        { botId, secretReference },
      );
      return { state: route === "MATCH" ? "WORKING" : "ACTION_REQUIRED" };
    } catch {
      // No proof of health. Never surface credentials or upstream diagnostics.
      return { state: "DEGRADED" };
    }
  }

  async getIdentity(connectionId: string): Promise<ProviderIdentity> {
    const binding = await this.resolveBinding(connectionId);
    if (this.config.identityFor) return this.config.identityFor(connectionId);
    const result = await this.api<{
      id?: unknown;
      first_name?: unknown;
      username?: unknown;
    }>("getMe", {}, false, binding);
    const id = integerString(result.id);
    if (!id) throw invalidResponse("Telegram identity response is invalid");
    const displayName = [string(result.first_name), string(result.username)]
      .filter(Boolean)
      .join(" @");
    return {
      phone: id,
      ...(displayName ? { displayName } : {}),
      sessionId: id,
    };
  }

  async listGroups(connectionId: string): Promise<{ groups: ProviderGroup[] }> {
    await this.resolveBinding(connectionId);
    // Telegram Bot API does not expose a safe, complete group listing. Updates
    // discover chats and the adapter returns an explicit empty page.
    return { groups: [] };
  }

  private async authenticate(connectionId: string, headers: Headers) {
    const binding = await this.resolveBinding(connectionId);
    const secret = await this.resolveSecret(
      binding.webhookSecretToken,
      "webhook secret",
      binding,
    );
    verifyTelegramWebhookSecret(headers, secret);
  }

  async normalizeWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<ProviderMessage | null> {
    await this.authenticate(connectionId, headers);
    const update = record(payload);
    if (!update) return null;
    const callback = record(update.callback_query);
    if (callback) return this.normalizeCallback(connectionId, update, callback);
    const edited = record(update.edited_message);
    const message = edited ?? record(update.message);
    if (!message) return null;
    return this.normalizeMessage(
      connectionId,
      update,
      message,
      Boolean(edited),
    );
  }

  async send(
    input: SendMessage,
  ): Promise<{ externalMessageId: string; state: "SENT" }> {
    const binding = await this.resolveBinding(input.connectionId);
    if (input.tenantId !== undefined && input.tenantId !== binding.tenantId)
      throw credentialContextError(
        "Telegram tenant context does not match the connection",
      );
    const chatId = validChatId(input.groupId);
    if (!chatId || input.text.length > 65_536)
      throw new ProviderError(
        "Telegram message content is invalid",
        false,
        "TELEGRAM_INVALID_REQUEST",
      );
    if (input.template || input.flow || input.reaction)
      throw new ProviderError(
        "Telegram message content is unsupported",
        false,
        "TELEGRAM_UNSUPPORTED_MESSAGE",
      );
    const reply = input.replyToMessageId
      ? {
          reply_parameters: {
            message_id: validMessageId(input.replyToMessageId),
          },
        }
      : {};
    const markup = inlineKeyboard(
      input.choices ? { options: input.choices.options } : undefined,
    );
    const base = { chat_id: chatId, ...reply, ...markup };
    let method = "sendMessage";
    let body: Record<string, unknown> = { ...base, text: input.text };
    if (input.location) {
      method = "sendLocation";
      body = {
        ...base,
        latitude: input.location.latitude,
        longitude: input.location.longitude,
      };
    } else if (input.media) {
      if (!fileId.safeParse(input.media.providerMediaId).success)
        throw new ProviderError(
          "Telegram media must be prepared before sending",
          false,
          "TELEGRAM_MEDIA_UNPREPARED",
        );
      method = input.media.mimeType.toLowerCase().startsWith("image/")
        ? "sendPhoto"
        : "sendDocument";
      body = {
        ...base,
        [method === "sendPhoto" ? "photo" : "document"]:
          input.media.providerMediaId,
        ...(input.text ? { caption: input.text } : {}),
      };
    }
    return {
      externalMessageId: await this.sendRequest(method, body, binding),
      state: "SENT",
    };
  }

  private async sendRequest(
    method: string,
    body: Record<string, unknown> | FormData,
    binding: TelegramCredentialBinding,
  ) {
    const result = await this.api<{ message_id?: unknown }>(
      method,
      body,
      true,
      binding,
    );
    const id = result.message_id;
    if (!messageNumber.safeParse(id).success)
      throw invalidResponse("Invalid Telegram message ID", false);
    return String(id);
  }

  private normalizeMessage(
    connectionId: string,
    update: Record<string, unknown>,
    message: Record<string, unknown>,
    edited: boolean,
  ): ProviderMessage | null {
    const chat = record(message.chat);
    const sender = record(message.from);
    if (sender?.is_bot === true || !messageRef.safeParse(message).success)
      return null;
    const chatId = validChatId(chat?.id);
    const messageId = integerString(message.message_id);
    const senderId = integerString(sender?.id) ?? chatId;
    const timestamp = telegramTimestamp(message.date);
    if (!chatId || !messageId || !senderId || !timestamp) return null;
    const threadId = integerString(topicId(message));
    const chatType = telegramChatType(string(chat?.type), !!threadId);
    const media = telegramMedia(message);
    const text =
      string(message.text) ?? string(message.caption) ?? (media ? "" : "");
    const reply = record(message.reply_to_message);
    const quotedMessageId = integerString(reply?.message_id);
    const eventId = integerString(update.update_id) ?? messageId;
    const name = [string(sender?.first_name), string(sender?.last_name)]
      .filter(Boolean)
      .join(" ");
    return {
      provider: "telegram" as unknown as "waha",
      connectionId,
      eventId,
      messageId,
      groupId: chatId,
      participantId: senderId,
      ...(name ? { participantName: name } : {}),
      eventKind: edited ? "EDITED" : "MESSAGE",
      text: text.normalize("NFC").slice(0, 65_536),
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(threadId ? { threadId } : {}),
      fromApi: false,
      fromMe: false,
      timestamp,
      chatType,
      ...(media ? { media } : {}),
    };
  }

  private normalizeCallback(
    connectionId: string,
    update: Record<string, unknown>,
    callback: Record<string, unknown>,
  ): ProviderMessage | null {
    const message = record(callback.message);
    if (!message || !messageRef.safeParse(message).success) return null;
    const threadId = integerString(topicId(message));
    const chat = record(message?.chat);
    const sender = record(callback.from);
    if (sender?.is_bot === true) return null;
    const chatId = validChatId(chat?.id);
    const messageId = integerString(message.message_id);
    const senderId = integerString(sender?.id);
    const callbackId = string(callback.id);
    const data = string(callback.data);
    const timestamp =
      telegramTimestamp(message?.date) ?? new Date().toISOString();
    if (!chatId || !messageId || !senderId || !callbackId || !data) return null;
    return {
      provider: "telegram" as unknown as "waha",
      connectionId,
      eventId: integerString(update.update_id) ?? callbackId,
      messageId: `callback:${callbackId}`,
      groupId: chatId,
      participantId: senderId,
      eventKind: "CHOICE",
      text: data,
      choice: { id: data, label: data },
      quotedMessageId: messageId,
      ...(threadId ? { threadId } : {}),
      fromApi: false,
      fromMe: false,
      timestamp,
      chatType: telegramChatType(string(chat?.type), !!threadId),
    };
  }

  protected async api<T extends Record<string, unknown> | true>(
    method: string,
    body: Record<string, unknown> | FormData,
    mutation = false,
    binding: TelegramCredentialBinding,
  ): Promise<T> {
    const lock =
      body instanceof FormData ? this.config.outboundUpload?.signal : undefined;
    if (lock?.aborted) throw invalidRequest();
    await this.assertEndpoint();
    if (lock?.aborted) throw invalidRequest();
    const token = await this.resolveSecret(
      binding.botToken,
      "bot token",
      binding,
    );
    if (lock?.aborted) throw invalidRequest();
    if (!BOT_TOKEN.test(token))
      throw credentialContextError("Invalid Telegram bot token");
    const endpoint = new URL(`/bot${token}/${method}`, this.baseUrl);
    const controller = new AbortController();
    const signal = lock
      ? AbortSignal.any([controller.signal, lock])
      : controller.signal;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let parsed = false;
    try {
      const request = mutation ? fetchOnceWithPool : fetchWithPool;
      const response = await request(
        endpoint,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            ...(body instanceof FormData
              ? {}
              : { "content-type": "application/json" }),
          },
          body: body instanceof FormData ? body : JSON.stringify(body),
          redirect: "error",
          signal,
        },
        getSharedOutboundHttpPool("telegram-api"),
        this.config.fetchImpl,
      );
      const value = await readJson(response, signal);
      signal.throwIfAborted();
      parsed = true;
      // Conflicting success and failure evidence cannot confirm a mutation.
      if (
        mutation &&
        ((value?.ok === true && value.error_code !== undefined) ||
          (value?.ok === false && value.result !== undefined))
      )
        throw invalidResponse("Telegram response was inconsistent", false);
      if (!response.ok || value?.ok !== true)
        throw new ProviderError(
          "Telegram API request was rejected",
          !mutation && (response.status === 408 || response.status >= 500),
          "TELEGRAM_API_REJECTED",
          response.status,
          !mutation ||
            (value?.ok === false &&
              response.status >= 400 &&
              response.status < 500 &&
              response.status !== 408),
        );
      // Telegram returns a literal True for webhook mutations, never an object.
      if (method === "setWebhook" || method === "deleteWebhook") {
        if (value.result !== true)
          throw new ProviderError(
            "Telegram did not confirm the webhook change",
            false,
            "TELEGRAM_INVALID_RESPONSE",
            undefined,
            false,
          );
        return true as T;
      }
      const result = record(value.result);
      if (!result) throw invalidResponse("Telegram response was invalid");
      return result as T;
    } catch (error) {
      // Transport errors may contain the bot URL. Only rethrow our own API errors.
      if (parsed && error instanceof ProviderError) {
        if (mutation && error.code === "TELEGRAM_INVALID_RESPONSE")
          throw invalidResponse(error.message, false);
        throw error;
      }
      throw new ProviderError(
        "Telegram API request timed out or the network was unavailable",
        !mutation,
        "TELEGRAM_NETWORK",
        undefined,
        !mutation,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async assertEndpoint(): Promise<void> {
    try {
      await assertPublicProviderEndpoint(this.baseUrl, this.config.resolveDns);
    } catch (error) {
      const reason =
        error instanceof OutboundRequestError ? error.code : "DNS_FAILED";
      throw new ProviderError(
        "Telegram API endpoint is not allowed",
        false,
        `TELEGRAM_ENDPOINT_${reason}`,
      );
    }
  }

  private async resolveBinding(
    connectionId: string,
  ): Promise<TelegramCredentialBinding> {
    if (this.scope && this.scope.connectionId !== connectionId)
      throw credentialContextError("Connection outside bound scope");
    const resolved = await this.resolveSafely(() =>
      this.config.connectionContextFor!(connectionId),
    );
    if (
      !validConnectionContext(resolved, connectionId) ||
      (this.scope && this.scope.tenantId !== resolved.tenantId)
    )
      throw credentialContextError(
        "Telegram connection context is unavailable",
      );
    const context = { tenantId: resolved.tenantId, connectionId };
    const credentials = await this.resolveSafely(() =>
      this.config.credentialsFor!({ ...context }),
    );
    if (
      !credentials ||
      !credentials.botToken ||
      !credentials.webhookSecretToken
    )
      throw credentialContextError(
        "Telegram connection credentials are unavailable",
      );
    if (
      ("connectionId" in credentials &&
        credentials.connectionId !== context.connectionId) ||
      ("tenantId" in credentials && credentials.tenantId !== context.tenantId)
    )
      throw credentialContextError(
        "Telegram credentials do not belong to the connection",
      );
    return {
      ...context,
      botToken: credentials.botToken,
      webhookSecretToken: credentials.webhookSecretToken,
    };
  }

  private async resolveSafely<T>(resolve: () => T | Promise<T>): Promise<T> {
    try {
      return await resolve();
    } catch {
      throw credentialContextError("Telegram credential resolution failed");
    }
  }

  private async resolveSecret(
    value: string,
    purpose: string,
    context: ConnectorConnectionContext,
  ): Promise<string> {
    if (
      typeof value !== "string" ||
      value.length > MAX_TOKEN_LENGTH ||
      hasControlCharacters(value)
    )
      throw credentialContextError("Telegram credential is invalid");
    if (!value.startsWith("secret://")) return value;
    if (!this.config.resolveSecret)
      throw new ProviderError(
        `Telegram ${purpose} is unavailable`,
        false,
        "TELEGRAM_SECRET_UNAVAILABLE",
      );
    const { tenantId, connectionId } = context;
    const resolved = await this.resolveSafely(() =>
      this.config.resolveSecret!(value, purpose, { tenantId, connectionId }),
    );
    const token =
      typeof resolved === "string"
        ? resolved
        : (resolved?.token ?? resolved?.accessToken ?? resolved?.value);
    if (
      typeof token !== "string" ||
      !token ||
      token.length > MAX_TOKEN_LENGTH ||
      hasControlCharacters(token)
    )
      throw new ProviderError(
        `Telegram ${purpose} is unavailable`,
        false,
        "TELEGRAM_SECRET_INVALID",
      );
    return token;
  }
}

function telegramMedia(
  message: Record<string, unknown>,
): ProviderMessage["media"] | undefined {
  const photo = Array.isArray(message.photo) ? message.photo.at(-1) : undefined;
  const document = record(message.document);
  const voice = record(message.voice);
  const audio = record(message.audio);
  const video = record(message.video);
  const media = record(photo) ?? document ?? voice ?? audio ?? video;
  if (media && !fileId.safeParse(media.file_id).success)
    throw invalidWebhook("Telegram file ID is invalid");
  if (photo && record(photo))
    return {
      type: "image",
      ...(string(record(photo)?.file_id)
        ? { url: `telegram-file://${string(record(photo)?.file_id)}` }
        : {}),
      mimeType: "image/*",
    };
  if (document)
    return {
      type: "document",
      ...(string(document.file_id)
        ? { url: `telegram-file://${string(document.file_id)}` }
        : {}),
      ...(string(document.mime_type)
        ? { mimeType: string(document.mime_type) }
        : {}),
      ...(string(document.file_name)
        ? { fileName: string(document.file_name) }
        : {}),
    };
  if (voice)
    return {
      type: "audio",
      ...(string(voice.file_id)
        ? { url: `telegram-file://${string(voice.file_id)}` }
        : {}),
      ...(string(voice.mime_type) ? { mimeType: string(voice.mime_type) } : {}),
    };
  if (audio)
    return {
      type: "audio",
      ...(string(audio.file_id)
        ? { url: `telegram-file://${string(audio.file_id)}` }
        : {}),
      ...(string(audio.mime_type) ? { mimeType: string(audio.mime_type) } : {}),
    };
  if (video)
    return {
      type: "video",
      ...(string(video.file_id)
        ? { url: `telegram-file://${string(video.file_id)}` }
        : {}),
      ...(string(video.mime_type) ? { mimeType: string(video.mime_type) } : {}),
    };
  return undefined;
}

function validChatId(value: unknown): string | undefined {
  const result = integerString(value);
  return result && result.length <= 32 ? result : undefined;
}
function integerString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value))
    return String(value);
  if (typeof value === "string" && /^-?\d{1,32}$/u.test(value)) return value;
  return undefined;
}
function telegramTimestamp(value: unknown): string | undefined {
  const number =
    typeof value === "number" && Number.isSafeInteger(value)
      ? value
      : undefined;
  if (!number || number < 1) return undefined;
  const date = new Date(number * 1_000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 65_536
    ? value
    : undefined;
}
function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });
}
function invalidWebhook(message: string): ProviderError {
  return new ProviderError(message, false, "TELEGRAM_INVALID_WEBHOOK");
}
function invalidResponse(message: string, known = true): ProviderError {
  return new ProviderError(
    message,
    false,
    "TELEGRAM_INVALID_RESPONSE",
    undefined,
    known,
  );
}
function credentialContextError(message: string): ProviderError {
  return new ProviderError(
    message,
    false,
    "TELEGRAM_CREDENTIAL_CONTEXT_INVALID",
  );
}
function validConnectionContext(
  value: ConnectorConnectionContext | undefined,
  connectionId: string,
): value is ConnectorConnectionContext {
  return Boolean(
    value &&
    value.connectionId === connectionId &&
    boundedContextId(value.connectionId) &&
    boundedContextId(value.tenantId),
  );
}
function boundedContextId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/u.test(value)
    ? value
    : undefined;
}
function boundedTimeout(value: number): number {
  if (!Number.isInteger(value) || value < 1_000 || value > 60_000)
    throw new Error("Telegram request timeout is invalid");
  return value;
}
function apiBaseUrl(value: string): URL {
  return canonicalProviderBaseUrl(
    value,
    new URL(DEFAULT_BASE_URL).origin,
    "",
    "Telegram API base URL",
  );
}
async function readJson(
  response: Response,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const bytes = await readBoundedBytes(
    response,
    MAX_RESPONSE_BYTES,
    () =>
      new ProviderError(
        "Telegram response was oversized",
        false,
        "TELEGRAM_INVALID_RESPONSE",
      ),
    signal,
  );
  if (!bytes.byteLength) return undefined;
  try {
    const value = JSON.parse(UTF8_FATAL_DECODER.decode(bytes)) as unknown;
    return record(value);
  } catch {
    throw new ProviderError(
      "Telegram response was invalid",
      false,
      "TELEGRAM_INVALID_RESPONSE",
    );
  }
}
