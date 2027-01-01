import { createHmac, timingSafeEqual } from "node:crypto";
import {
  cancelResponseBody,
  fetchWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import {
  ChannelCapabilitiesSchema,
  type ChannelCapabilities,
} from "../../../core/src/messaging-contract.js";
import {
  ProviderError,
  type ConnectionState,
  type MessagingProviderAdapter,
  type ProviderGroup,
  type ProviderIdentity,
  type ProviderMessage,
  type SendMessage,
} from "../types.js";
import { prepareSlackMedia, validateSlackMedia } from "./media.js";
import {
  assertPublicProviderEndpoint,
  canonicalProviderBaseUrl,
  type ResolveDns,
} from "../provider-endpoint-policy.js";
import { OutboundRequestError } from "../custom-http/ssrf.js";

const DEFAULT_BASE_URL = "https://slack.com/api";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_RETRIES = 2;
const SLACK_SIGNATURE = /^v0=([0-9a-f]{64})$/u;

export const SLACK_CHANNEL_CAPABILITIES: ChannelCapabilities = Object.freeze(
  ChannelCapabilitiesSchema.parse({
    text: true,
    media: true,
    location: false,
    choices: "BUTTONS",
    templates: false,
    flows: false,
    reactions: true,
    groups: true,
    direct: true,
    customerServiceWindowSeconds: null,
  }),
);

export type ConnectorSecretResolver = (
  reference: string,
  purpose?: string,
  context?: ConnectorConnectionContext,
) =>
  | Promise<string | { token?: string; accessToken?: string; value?: string }>
  | string
  | { token?: string; accessToken?: string; value?: string };

export type ConnectorConnectionContext = {
  tenantId: string;
  connectionId: string;
};

export type SlackCredentialBinding = ConnectorConnectionContext & {
  botToken: string;
  signingSecret: string;
};

export type SlackCredentialResolver = (
  context: ConnectorConnectionContext,
) =>
  | Promise<
      | SlackCredentialBinding
      | { botToken: string; signingSecret: string }
      | undefined
    >
  | SlackCredentialBinding
  | { botToken: string; signingSecret: string }
  | undefined;

export type SlackConfig = {
  connectionContextFor?: (
    connectionId: string,
  ) =>
    | ConnectorConnectionContext
    | undefined
    | Promise<ConnectorConnectionContext | undefined>;
  credentialsFor?: SlackCredentialResolver;
  resolveSecret?: ConnectorSecretResolver;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  resolveDns?: ResolveDns;
  botUserIdFor?: (connectionId: string) => string | undefined;
  identityFor?: (connectionId: string) => ProviderIdentity;
  oauth?: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    scopes?: readonly string[];
  };
};

/** Slack URL verification is deliberately side-effect free and returns no token-bearing data. */
export function slackUrlVerificationChallenge(payload: unknown): string | null {
  const body = record(payload);
  const challenge = string(body?.challenge);
  return body?.type === "url_verification" &&
    challenge &&
    challenge.length <= 1_024
    ? challenge
    : null;
}

export function verifySlackSignature(
  rawBody: string,
  headers: Headers,
  signingSecret: string,
  now: (() => number) | number = Date.now,
): true {
  if (typeof rawBody !== "string" || rawBody.length > 2_000_000) {
    throw invalidWebhook("Slack webhook body is invalid");
  }
  const timestamp = headers.get("x-slack-request-timestamp");
  const signature = headers.get("x-slack-signature");
  if (!timestamp || !/^\d{1,12}$/u.test(timestamp) || !signature) {
    throw invalidWebhook("Slack webhook signature is missing");
  }
  const timestampSeconds = Number(timestamp);
  const nowValue = typeof now === "function" ? now() : now;
  const nowSeconds = Math.floor(
    nowValue > 1_000_000_000_000 ? nowValue / 1_000 : nowValue,
  );
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > 300
  ) {
    throw invalidWebhook("Slack webhook signature has expired");
  }
  const parsed = SLACK_SIGNATURE.exec(signature);
  if (!parsed || !signingSecret || signingSecret.length > 4_096) {
    throw invalidWebhook("Slack webhook signature is malformed");
  }
  const expected = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${rawBody}`, "utf8")
    .digest("hex");
  const actualBytes = Buffer.from(parsed[1]!, "hex");
  const expectedBytes = Buffer.from(expected, "hex");
  if (
    actualBytes.length !== expectedBytes.length ||
    !timingSafeEqual(actualBytes, expectedBytes)
  ) {
    throw invalidWebhook("Slack webhook signature is invalid");
  }
  return true;
}

export function slackOAuthV2AuthorizeUrl(config: {
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[];
  state?: string;
}): string {
  if (!/^[A-Za-z0-9._-]{1,256}$/u.test(config.clientId))
    throw new Error("Slack OAuth client ID is invalid");
  const redirectUri = safeHttpsUrl(
    config.redirectUri,
    "Slack OAuth redirect URI",
  );
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirectUri.toString());
  if (config.scopes?.length)
    url.searchParams.set("scope", config.scopes.join(","));
  if (config.state) url.searchParams.set("state", config.state);
  return url.toString();
}

export class SlackAdapter implements MessagingProviderAdapter {
  // Slack is registered through the widened neutral registry provider name.
  readonly provider = "slack" as unknown as "waha" | "meta";
  readonly channelType = "SLACK" as const;
  readonly capabilities = SLACK_CHANNEL_CAPABILITIES;
  private readonly config: SlackConfig;
  private readonly baseUrl: URL;
  private readonly timeoutMs: number;

  constructor(config: SlackConfig) {
    if (!config || typeof config !== "object")
      throw new Error("Slack configuration is required");
    this.config = config;
    this.baseUrl = apiBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL);
    this.timeoutMs = boundedTimeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!config.connectionContextFor)
      throw new Error("Slack connection context resolver is required");
    if (!config.credentialsFor)
      throw new Error("Slack connection credentials resolver is required");
  }

  async getState(connectionId: string): Promise<{ state: ConnectionState }> {
    await this.resolveBinding(connectionId);
    return { state: "WORKING" };
  }

  async prepareMedia({ tenantId, connectionId, media }: SendMessage) {
    if (!boundedContextId(tenantId) || !boundedContextId(connectionId))
      throw credentialContextError("Slack media requires a connection scope");
    const upload = validateSlackMedia(media);
    const binding = await this.resolveBinding(connectionId).catch(() => {
      throw credentialContextError("Slack media credentials are unavailable");
    });
    if (binding.tenantId !== tenantId || binding.connectionId !== connectionId)
      throw credentialContextError("Slack media connection scope mismatch");
    return prepareSlackMedia(upload, {
      reserve: (body) =>
        this.api("files.getUploadURLExternal", body, true, binding),
      fetchImpl: this.config.fetchImpl,
      resolveDns: this.config.resolveDns,
      timeoutMs: this.timeoutMs,
    });
  }

  async getIdentity(connectionId: string): Promise<ProviderIdentity> {
    const binding = await this.resolveBinding(connectionId);
    if (this.config.identityFor) return this.config.identityFor(connectionId);
    const result = await this.api<{
      ok?: unknown;
      user_id?: unknown;
      team_id?: unknown;
      user?: { name?: unknown };
    }>("auth.test", {}, false, binding);
    const userId = string(result.user_id) ?? string(result.team_id);
    if (!userId) throw invalidResponse("Slack identity response is invalid");
    return {
      phone: userId,
      ...(string(result.user?.name)
        ? { displayName: string(result.user?.name) }
        : {}),
      sessionId: string(result.team_id) ?? userId,
    };
  }

  async listGroups(
    connectionId: string,
    cursor?: string,
  ): Promise<{ groups: ProviderGroup[]; nextCursor?: string }> {
    const binding = await this.resolveBinding(connectionId);
    const result = await this.api<{
      channels?: unknown;
      response_metadata?: { next_cursor?: unknown };
    }>(
      "conversations.list",
      {
        limit: 200,
        ...(cursor ? { cursor } : {}),
        types: "public_channel,private_channel,mpim,im",
      },
      false,
      binding,
    );
    if (!Array.isArray(result.channels))
      throw invalidResponse("Slack groups response is invalid");
    const groups = result.channels.flatMap((value): ProviderGroup[] => {
      const channel = record(value);
      const id = boundedId(channel?.id);
      const name = cleanLabel(channel?.name) ?? id;
      return id && name ? [{ id, name, participants: 0 }] : [];
    });
    const nextCursor = boundedCursor(result.response_metadata?.next_cursor);
    return { groups, ...(nextCursor ? { nextCursor } : {}) };
  }

  async normalizeWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<ProviderMessage | null> {
    const { body, rawBody } = webhookBody(payload);
    const binding = await this.resolveBinding(connectionId);
    const signingSecret = await this.resolveSecret(
      binding.signingSecret,
      "signing secret",
      binding,
    );
    verifySlackSignature(
      rawBody,
      headers,
      signingSecret,
      this.config.now ?? Date.now,
    );
    if (slackUrlVerificationChallenge(body) !== null) return null;
    const event = record(body?.event);
    const eventType =
      string(body?.type) === "event_callback"
        ? string(event?.type)
        : string(body?.type);
    if (!eventType) return null;
    if (!event) return null;
    if (eventType === "reaction_added" || eventType === "reaction_removed")
      return this.normalizeReaction(connectionId, body, event, eventType);
    if (eventType !== "message") return null;
    const subtype = string(event?.subtype);
    const source =
      subtype === "message_changed" ? record(event?.message) : event;
    const userId = string(source?.user) ?? string(event?.user);
    const botId = this.config.botUserIdFor?.(connectionId);
    if (
      string(source?.bot_id) ||
      subtype === "bot_message" ||
      (botId && userId === botId)
    )
      return null;
    const channelId = boundedId(event?.channel) ?? boundedId(source?.channel);
    const messageId = boundedId(source?.ts) ?? boundedId(event?.deleted_ts);
    const eventId = boundedId(body?.event_id) ?? messageId;
    const participantId = boundedId(userId);
    const timestamp = slackTimestamp(
      source?.ts ?? event?.event_ts ?? event?.deleted_ts,
    );
    if (!channelId || !messageId || !eventId || !participantId || !timestamp)
      return null;
    const deleted = subtype === "message_deleted";
    const edited = subtype === "message_changed";
    const text = edited
      ? (string(source?.text) ?? "")
      : deleted
        ? ""
        : (string(event?.text) ?? string(source?.text) ?? "");
    const files = Array.isArray(source?.files)
      ? source.files
      : Array.isArray(event?.files)
        ? event.files
        : [];
    const media = slackMedia(files[0]);
    const threadId =
      boundedId(event?.thread_ts) ??
      (edited ? boundedId(source?.thread_ts) : undefined);
    return {
      provider: "slack" as unknown as "waha",
      connectionId,
      eventId,
      messageId,
      groupId: channelId,
      participantId,
      ...(cleanLabel(source?.username)
        ? { participantName: cleanLabel(source?.username) }
        : {}),
      eventKind: deleted ? "DELETED" : edited ? "EDITED" : "MESSAGE",
      text: text.normalize("NFC").slice(0, 65_536),
      ...(threadId ? { threadId, quotedMessageId: threadId } : {}),
      fromApi: false,
      fromMe: Boolean(botId && userId === botId),
      timestamp,
      chatType: channelId.startsWith("D") ? "DIRECT" : "CHANNEL",
      ...(media ? { media } : {}),
    };
  }

  async send(
    input: SendMessage,
  ): Promise<{ externalMessageId: string; state: "SENT" }> {
    const binding = await this.resolveBinding(input.connectionId);
    if (input.tenantId !== undefined && input.tenantId !== binding.tenantId)
      throw credentialContextError(
        "Slack tenant context does not match the connection",
      );
    const channel = boundedId(input.groupId);
    if (!channel || input.text.length > 65_536)
      throw new ProviderError(
        "Slack message content is invalid",
        false,
        "SLACK_INVALID_REQUEST",
      );
    if (input.location || input.template || input.flow || input.reaction)
      throw new ProviderError(
        "Slack message content is unsupported",
        false,
        "SLACK_UNSUPPORTED_MESSAGE",
      );
    const body: Record<string, unknown> = {
      channel,
      text: input.text,
      ...(input.replyToMessageId
        ? { thread_ts: boundedId(input.replyToMessageId) }
        : {}),
    };
    if (input.choices) {
      body.blocks = [
        {
          type: "actions",
          elements: input.choices.options.slice(0, 20).map((option) => ({
            type: "button",
            action_id: option.id,
            text: { type: "plain_text", text: option.label },
            value: option.id,
          })),
        },
      ];
    }
    if (input.media) {
      if (!input.media.providerMediaId)
        throw new ProviderError(
          "Slack media must be prepared before sending",
          false,
          "SLACK_MEDIA_UNPREPARED",
        );
      body.files = [
        { id: input.media.providerMediaId, name: input.media.filename },
      ];
    }
    const result = await this.api<{ ts?: unknown; message?: { ts?: unknown } }>(
      "chat.postMessage",
      body,
      true,
      binding,
    );
    const messageId = boundedId(result.ts) ?? boundedId(result.message?.ts);
    if (!messageId)
      throw invalidResponse("Slack response did not include a message ID");
    return { externalMessageId: messageId, state: "SENT" };
  }

  async exchangeOAuthV2Code(
    connectionId: string,
    code: string,
    state?: string,
  ) {
    const binding = await this.resolveBinding(connectionId);
    const oauth = this.config.oauth;
    if (!oauth || !code || code.length > 2_048)
      throw new ProviderError(
        "Slack OAuth is not configured",
        false,
        "SLACK_OAUTH_NOT_CONFIGURED",
      );
    await this.assertEndpoint(
      new URL(
        "oauth.v2.access",
        `${this.baseUrl.toString().replace(/\/$/u, "")}/`,
      ),
    );
    const secret = await this.resolveSecret(
      oauth.clientSecret,
      "OAuth client secret",
      binding,
    );
    const body = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: secret,
      code,
      redirect_uri: oauth.redirectUri,
    });
    const result = await this.api<{
      ok?: unknown;
      access_token?: unknown;
      team?: { id?: unknown };
      authed_user?: { id?: unknown };
    }>("oauth.v2.access", body, false, binding);
    if (result.ok !== true || !string(result.access_token))
      throw invalidResponse("Slack OAuth exchange failed");
    return {
      accessToken: string(result.access_token)!,
      teamId: string(result.team?.id),
      userId: string(result.authed_user?.id),
      ...(state ? { state } : {}),
    };
  }

  oauthV2AuthorizeUrl(state?: string): string {
    if (!this.config.oauth) throw new Error("Slack OAuth is not configured");
    return slackOAuthV2AuthorizeUrl({ ...this.config.oauth, state });
  }

  private normalizeReaction(
    connectionId: string,
    body: Record<string, unknown>,
    event: Record<string, unknown>,
    type: string,
  ): ProviderMessage | null {
    const item = record(event.item);
    const channelId = boundedId(item?.channel);
    const targetId = boundedId(item?.ts);
    const participantId = boundedId(event.user);
    const eventId =
      boundedId(body.event_id) ?? `${type}:${targetId ?? "unknown"}`;
    const timestamp = slackTimestamp(
      body.event_ts ?? event.event_ts ?? Date.now() / 1_000,
    );
    const emoji = cleanLabel(event.reaction);
    if (!channelId || !targetId || !participantId || !emoji || !timestamp)
      return null;
    if (this.config.botUserIdFor?.(connectionId) === participantId) return null;
    return {
      provider: "slack" as unknown as "waha",
      connectionId,
      eventId,
      messageId: `${type}:${targetId}:${emoji}`,
      groupId: channelId,
      participantId,
      eventKind: "REACTION",
      text: emoji,
      reaction: { emoji, removed: type === "reaction_removed" },
      quotedMessageId: targetId,
      fromApi: false,
      timestamp,
      chatType: channelId.startsWith("D") ? "DIRECT" : "CHANNEL",
    };
  }

  private async api<T>(
    method: string,
    body: Record<string, unknown> | URLSearchParams,
    mutation = false,
    binding: SlackCredentialBinding,
  ): Promise<T> {
    const endpoint = new URL(
      method,
      `${this.baseUrl.toString().replace(/\/$/u, "")}/`,
    );
    await this.assertEndpoint(endpoint);
    const token = await this.resolveSecret(
      binding.botToken,
      "bot token",
      binding,
    );
    const maxAttempts = mutation ? 1 : MAX_RETRIES + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await fetchWithPool(
          endpoint,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              accept: "application/json",
              ...(body instanceof URLSearchParams
                ? { "content-type": "application/x-www-form-urlencoded" }
                : { "content-type": "application/json" }),
            },
            body: body instanceof URLSearchParams ? body : JSON.stringify(body),
            redirect: "error",
            signal: controller.signal,
          },
          getSharedOutboundHttpPool("slack-api"),
          this.config.fetchImpl,
        );
        if (response.status === 429 && !mutation && attempt + 1 < maxAttempts) {
          const retryAfter = boundedRetryAfter(
            response.headers.get("retry-after"),
          );
          cancelResponseBody(response);
          if (retryAfter) await delay(retryAfter);
          continue;
        }
        const value = await readJson(response);
        if (!response.ok || (value && value.ok === false))
          throw new ProviderError(
            "Slack API request was rejected",
            response.status === 408 || response.status >= 500,
            "SLACK_API_REJECTED",
            response.status,
            !mutation,
          );
        return value as T;
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(
          "Slack API request timed out or the network was unavailable",
          true,
          "SLACK_NETWORK",
          undefined,
          !mutation,
        );
      } finally {
        clearTimeout(timer);
      }
    }
    throw new ProviderError(
      "Slack API request was rate limited",
      true,
      "SLACK_RATE_LIMITED",
      429,
      !mutation,
    );
  }

  private async assertEndpoint(endpoint: URL): Promise<void> {
    try {
      await assertPublicProviderEndpoint(endpoint, this.config.resolveDns);
    } catch (error) {
      const reason =
        error instanceof OutboundRequestError ? error.code : "DNS_FAILED";
      throw new ProviderError(
        "Slack API endpoint is not allowed",
        false,
        `SLACK_ENDPOINT_${reason}`,
      );
    }
  }

  private async resolveBinding(
    connectionId: string,
  ): Promise<SlackCredentialBinding> {
    const context = await this.config.connectionContextFor?.(connectionId);
    if (!validConnectionContext(context, connectionId))
      throw credentialContextError("Slack connection context is unavailable");
    const credentials = await this.config.credentialsFor!(context);
    if (!credentials || !credentials.botToken || !credentials.signingSecret)
      throw credentialContextError(
        "Slack connection credentials are unavailable",
      );
    if (
      ("connectionId" in credentials &&
        credentials.connectionId !== context.connectionId) ||
      ("tenantId" in credentials && credentials.tenantId !== context.tenantId)
    )
      throw credentialContextError(
        "Slack credentials do not belong to the connection",
      );
    return {
      ...context,
      botToken: credentials.botToken,
      signingSecret: credentials.signingSecret,
    };
  }

  private async resolveSecret(
    value: string,
    purpose: string,
    context: ConnectorConnectionContext,
  ): Promise<string> {
    if (!value.startsWith("secret://")) return value;
    if (!this.config.resolveSecret)
      throw new ProviderError(
        `Slack ${purpose} is unavailable`,
        false,
        "SLACK_SECRET_UNAVAILABLE",
      );
    const resolved = await this.config.resolveSecret(value, purpose, context);
    const token =
      typeof resolved === "string"
        ? resolved
        : (resolved.token ?? resolved.accessToken ?? resolved.value);
    if (!token || token.length > 16_384 || hasControlCharacters(token))
      throw new ProviderError(
        `Slack ${purpose} is unavailable`,
        false,
        "SLACK_SECRET_INVALID",
      );
    return token;
  }
}

function webhookBody(payload: unknown): {
  body: Record<string, unknown>;
  rawBody: string;
} {
  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload) as unknown;
      const body = record(parsed);
      if (body) return { body, rawBody: payload };
    } catch {
      /* fail below */
    }
  }
  const wrapper = record(payload);
  if (wrapper && typeof wrapper.rawBody === "string") {
    try {
      const parsed = JSON.parse(wrapper.rawBody) as unknown;
      const body = record(parsed);
      if (body) return { body, rawBody: wrapper.rawBody };
    } catch {
      /* fail below */
    }
  }
  const body = record(payload);
  if (!body) throw invalidWebhook("Slack webhook body is invalid");
  return { body, rawBody: JSON.stringify(body) };
}

function slackMedia(value: unknown): ProviderMessage["media"] | undefined {
  const file = record(value);
  const type = string(file?.mimetype)?.split("/", 1)[0];
  const mediaType =
    type === "image" || type === "video" || type === "audio"
      ? type
      : file
        ? "document"
        : undefined;
  if (!mediaType) return undefined;
  const url =
    string(file?.url_private_download) ?? string(file?.permalink_public);
  return {
    type: mediaType,
    ...(url?.startsWith("https://") ? { url } : {}),
    ...(string(file?.mimetype) ? { mimeType: string(file?.mimetype) } : {}),
    ...(cleanLabel(file?.name) ? { fileName: cleanLabel(file?.name) } : {}),
  };
}

async function readJson(
  response: Response,
): Promise<Record<string, unknown> | undefined> {
  const bytes = await readBoundedBytes(
    response,
    MAX_RESPONSE_BYTES,
    () =>
      new ProviderError(
        "Slack response was oversized",
        false,
        "SLACK_INVALID_RESPONSE",
      ),
  );
  if (!bytes.byteLength) return undefined;
  try {
    const value = JSON.parse(UTF8_FATAL_DECODER.decode(bytes)) as unknown;
    return record(value);
  } catch {
    throw new ProviderError(
      "Slack response was invalid",
      false,
      "SLACK_INVALID_RESPONSE",
    );
  }
}

function apiBaseUrl(value: string): URL {
  return canonicalProviderBaseUrl(
    value,
    new URL(DEFAULT_BASE_URL).origin,
    "/api",
    "Slack API base URL",
  );
}
function safeHttpsUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is invalid`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(`${label} is invalid`);
  return url;
}
function boundedTimeout(value: number): number {
  if (!Number.isInteger(value) || value < 1_000 || value > 60_000)
    throw new Error("Slack request timeout is invalid");
  return value;
}
function boundedRetryAfter(value: string | null): number {
  const seconds = value === null ? 0 : Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(1_000, Math.ceil(seconds * 1_000))
    : 0;
}
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
function invalidWebhook(message: string): ProviderError {
  return new ProviderError(message, false, "SLACK_INVALID_WEBHOOK");
}
function invalidResponse(message: string): ProviderError {
  return new ProviderError(message, false, "SLACK_INVALID_RESPONSE");
}
function credentialContextError(message: string): ProviderError {
  return new ProviderError(message, false, "SLACK_CREDENTIAL_CONTEXT_INVALID");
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
function boundedId(value: unknown): string | undefined {
  const result = string(value);
  return result && /^[A-Za-z0-9._:-]{1,512}$/u.test(result)
    ? result
    : undefined;
}
function cleanLabel(value: unknown): string | undefined {
  const raw = string(value)?.normalize("NFC");
  const result = raw
    ? [...raw]
        .map((character) => (hasControlCode(character) ? " " : character))
        .join("")
        .trim()
    : undefined;
  return result ? result.slice(0, 512) : undefined;
}
function boundedCursor(value: unknown): string | undefined {
  const result = string(value);
  return result && result.length <= 2_048 ? result : undefined;
}
function slackTimestamp(value: unknown): string | undefined {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value)
        ? Number(value)
        : undefined;
  if (!number || !Number.isFinite(number) || number <= 0) return undefined;
  const date = new Date(number * 1_000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
function hasControlCharacters(value: string): boolean {
  return [...value].some(hasControlCode);
}
function hasControlCode(value: string): boolean {
  const code = value.codePointAt(0) ?? 0;
  return code < 32 || code === 127;
}
