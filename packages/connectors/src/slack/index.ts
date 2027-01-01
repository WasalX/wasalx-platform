import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  cancelResponseBody,
  fetchOnceWithPool,
  fetchWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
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
import {
  claimSlackMedia,
  prepareSlackMedia,
  type SlackFileAttempt,
  unverifiedUpload,
  validateFileAttempt,
  validateSlackMedia,
} from "./media.js";
import {
  assertPublicProviderEndpoint,
  canonicalProviderBaseUrl,
  type ResolveDns,
} from "../provider-endpoint-policy.js";
import { OutboundRequestError } from "../custom-http/ssrf.js";

import {
  checkEnvelope,
  fileId,
  invalidSend,
  invalidWebhook,
  isTimestamp,
  matchesBinding,
  record,
  slackEvents,
  slackId,
  validateSend,
} from "./canonical.js";

import {
  SlackIdentitySchema,
  SLACK_API_BASE as DEFAULT_BASE_URL,
} from "./oauth.js";
import {
  checkSlackHealth,
  type SlackLifecycleDependencies,
  type SlackLifecycleTarget,
} from "./lifecycle.js";

export {
  checkSlackHealth,
  disconnectSlackBot,
  type SlackLifecycleDependencies,
  type SlackLifecycleTarget,
} from "./lifecycle.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_RETRIES = 2;
const SLACK_SIGNATURE = /^v0=([0-9a-f]{64})$/u;
export { DEFAULT_BASE_URL as SLACK_API_BASE };
export type { SlackFileAttempt } from "./media.js";

export const SLACK_CHANNEL_CAPABILITIES: ChannelCapabilities =
  providerCapabilities.slack;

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
  /** Trusted, per-registry Slack installation. Required for canonical operations. */
  installation?: SlackInstallation;
  /** Server only. Binds this adapter exclusively to one fresh file send. */
  fileAttempt?: SlackFileAttempt;
  /** Server-owned revision. credentialsFor must supply its reserved bot reference. */
  lifecycle?: Pick<SlackLifecycleTarget, "revisionId" | "connectionVersion"> &
    Pick<SlackLifecycleDependencies, "resolve" | "withInstallationClaim">;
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
  rawBody: string | Uint8Array,
  headers: Headers,
  signingSecret: string,
  now: (() => number) | number = Date.now,
): true {
  if (
    (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array)) ||
    Buffer.byteLength(rawBody) > MAX_RESPONSE_BYTES
  ) {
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
    !Number.isSafeInteger(nowSeconds) ||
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
    .update(`v0:${timestamp}:`)
    .update(rawBody)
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

export { SlackOAuthV2, slackOAuthV2AuthorizeUrl } from "./oauth.js";

export const SlackInstallationSchema = z
  .strictObject({
    tenantId: z.string().refine(boundedContextId),
    connectionId: z.string().refine(boundedContextId),
    ...SlackIdentitySchema.shape,
  })
  .readonly();
export type SlackInstallation = z.infer<typeof SlackInstallationSchema>;

export function createSlackAdapter(
  config: SlackConfig & { installation: SlackInstallation },
): SlackAdapter {
  if (!config?.installation)
    throw credentialContextError("Slack installation is required");
  return new SlackAdapter(config);
}

export class SlackAdapter
  implements MessagingProviderAdapter, CanonicalMessagingAdapter
{
  // Slack is registered through the widened neutral registry provider name.
  readonly provider = "slack" as unknown as "waha" | "meta";
  readonly channelType = "SLACK" as const;
  readonly capabilities = SLACK_CHANNEL_CAPABILITIES;
  private readonly config: SlackConfig;
  private readonly baseUrl: URL;
  private readonly timeoutMs: number;
  private fileClaimed = false;

  constructor(config: SlackConfig) {
    if (!config || typeof config !== "object")
      throw new Error("Slack configuration is required");
    const parsed = SlackInstallationSchema.optional().safeParse(
      config.installation,
    );
    if (!parsed.success)
      throw credentialContextError("Invalid Slack installation");
    const installation = parsed.data;
    const attempt = config.fileAttempt;
    if (attempt !== undefined && (!attempt || !installation)) invalidSend();
    this.config = {
      ...config,
      installation,
      fileAttempt: attempt && {
        ...attempt,
        attachment: { ...attempt.attachment },
      },
    };
    this.baseUrl = apiBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL);
    this.timeoutMs = boundedTimeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!installation && !config.connectionContextFor)
      throw new Error("Slack connection context resolver is required");
    if (typeof config.credentialsFor !== "function")
      throw new Error("Slack connection credentials resolver is required");
  }

  async getState(connectionId: string): Promise<{ state: ConnectionState }> {
    const binding = await this.resolveBinding(connectionId);
    const { installation, lifecycle, resolveDns, fetchImpl } = this.config;
    if (!installation || !lifecycle) return { state: "ACTION_REQUIRED" };
    const { state } = await checkSlackHealth(
      {
        ...installation,
        secretReference: binding.botToken,
        revisionId: lifecycle.revisionId,
        connectionVersion: lifecycle.connectionVersion,
      },
      {
        resolve: (ref, owner) => lifecycle.resolve(ref, owner),
        withInstallationClaim: (request, work) =>
          lifecycle.withInstallationClaim(request, work),
        resolveDns,
        fetchImpl,
        timeoutMs: this.timeoutMs,
      },
    );
    return { state };
  }

  async prepareMedia(
    { tenantId, connectionId, media }: SendMessage,
    expectedBotReference?: string,
  ) {
    if (!boundedContextId(tenantId) || !boundedContextId(connectionId))
      throw credentialContextError("Slack media requires a connection scope");
    const attempt = this.config.fileAttempt;
    const upload = validateSlackMedia(media, attempt?.sha256);
    const binding = await this.resolveBinding(connectionId).catch(() => {
      throw credentialContextError("Slack media credentials are unavailable");
    });
    if (
      binding.tenantId !== tenantId ||
      binding.connectionId !== connectionId ||
      (expectedBotReference !== undefined &&
        binding.botToken !== expectedBotReference)
    )
      throw credentialContextError("Slack media connection scope mismatch");
    return prepareSlackMedia(upload, {
      reserve: (body) =>
        this.api("files.getUploadURLExternal", body, true, binding),
      fetchImpl: this.config.fetchImpl,
      resolveDns: this.config.resolveDns,
      timeoutMs: this.timeoutMs,
      signal: attempt?.signal,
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

  private installation(): SlackInstallation {
    if (!this.config.installation)
      throw credentialContextError("Slack installation is required");
    return this.config.installation;
  }

  private async verifiedBody(
    payload: unknown,
    headers: Headers,
    connectionId = this.installation().connectionId,
  ) {
    const rawBody =
      payload instanceof Uint8Array || typeof payload === "string"
        ? payload
        : record(payload)?.rawBody;
    if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array))
      throw invalidWebhook("Slack requires the raw webhook body");
    const binding = await this.resolveBinding(connectionId);
    const secret = await this.resolveSecret(
      binding.signingSecret,
      "signing secret",
      binding,
    );
    verifySlackSignature(rawBody, headers, secret, this.config.now ?? Date.now);
    let body;
    try {
      const json =
        rawBody instanceof Uint8Array
          ? UTF8_FATAL_DECODER.decode(rawBody)
          : rawBody;
      body = record(JSON.parse(json));
    } catch {
      throw invalidWebhook("Invalid Slack JSON");
    }
    if (!body) throw invalidWebhook("Invalid Slack webhook body");
    if (this.config.installation) checkEnvelope(body, this.config.installation);
    if (
      body.type === "url_verification" &&
      !slackUrlVerificationChallenge(body)
    )
      throw invalidWebhook("Invalid Slack challenge");
    return body;
  }

  async verifyWebhook(payload: unknown, headers: Headers): Promise<boolean> {
    try {
      await this.verifiedBody(payload, headers);
      return true;
    } catch (error) {
      if (
        error instanceof ProviderError &&
        error.code === "SLACK_INVALID_WEBHOOK"
      )
        return false;
      throw error;
    }
  }

  async normalizeWebhookEvents(
    payload: unknown,
    headers: Headers,
  ): Promise<CanonicalMessagingEvent[]> {
    const body = await this.verifiedBody(payload, headers);
    const challenge = slackUrlVerificationChallenge(body);
    if (challenge) {
      const eventType = "url_verification";
      const metadata = { challenge };
      return [{ type: "EVENT", eventType, eventId: eventType, metadata }];
    }
    return slackEvents(body, this.installation());
  }

  async sendCanonicalMessage(
    input: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    const message = CanonicalMessageSchema.parse(input);
    const installation = this.installation();
    const attempt = this.config.fileAttempt;
    validateSend(message, installation, !!attempt);
    if (attempt) {
      // A later cancellation cannot make a consumed attempt's outcome known.
      if (this.fileClaimed) throw unverifiedUpload();
      validateFileAttempt(attempt, installation, message);
      // Consume synchronously so concurrent calls cannot both reach the claim.
      this.fileClaimed = true;
    }
    const binding = await this.resolveBinding(installation.connectionId);
    const { conversationId: channel, text } = message;
    if (message.type === "REACTION") {
      await this.api(
        message.metadata?.removed ? "reactions.remove" : "reactions.add",
        { channel, timestamp: message.replyToExternalId, name: text },
        true,
        binding,
      );
      // Slack acknowledges reactions without assigning a new message ts.
      return message;
    }
    const thread = message.threadExternalId ?? message.replyToExternalId;
    const file = message.mediaAttachments?.[0];
    if (attempt && file) {
      const media = await claimSlackMedia(attempt);
      const { providerMediaId } = await this.prepareMedia(
        {
          tenantId: installation.tenantId,
          connectionId: installation.connectionId,
          groupId: channel,
          idempotencyKey: message.id,
          text: text ?? "",
          replyToMessageId: thread,
          media,
        },
        binding.botToken,
      );
      if (attempt.signal.aborted) throw unverifiedUpload();
      let recorded;
      try {
        recorded = await attempt.recordUploaded(providerMediaId);
      } catch {
        throw unverifiedUpload();
      }
      if (recorded !== true || attempt.signal.aborted) throw unverifiedUpload();
      file.providerMediaId = providerMediaId;
    }
    const externalId = file
      ? await this.completeFile(binding, channel, file, text, thread)
      : await this.post(binding, { channel, text, thread_ts: thread });
    return { ...message, externalId, sentAt: slackTimestamp(externalId)! };
  }

  async normalizeWebhook(
    connectionId: string,
    payload: unknown,
    headers: Headers,
  ): Promise<ProviderMessage | null> {
    const body = await this.verifiedBody(payload, headers, connectionId);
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
    const botId =
      this.config.installation?.botUserId ??
      this.config.botUserIdFor?.(connectionId);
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
      if (input.choices) invalidSend();
      const file = { ...input.media, fileName: input.media.filename };
      const { text, replyToMessageId: thread } = input;
      const id = await this.completeFile(binding, channel, file, text, thread);
      return { externalMessageId: id, state: "SENT" };
    }
    const externalMessageId = await this.post(binding, body);
    return { externalMessageId, state: "SENT" };
  }

  private async post(
    binding: SlackCredentialBinding,
    body: Record<string, unknown>,
  ) {
    const result = await this.api<Record<string, unknown>>(
      "chat.postMessage",
      body,
      true,
      binding,
    );
    const ts = result.ts ?? record(result.message)?.ts;
    if (
      !isTimestamp(ts) ||
      (result.channel !== undefined && result.channel !== body.channel)
    )
      throw unknownMutation();
    return ts;
  }

  private async completeFile(
    binding: SlackCredentialBinding,
    channel: string,
    upload: { providerMediaId?: string; fileName?: string },
    text?: string,
    thread?: string,
  ) {
    const { providerMediaId: id, fileName: title } = upload;
    if (!slackId(id, fileId) || (thread && !isTimestamp(thread))) invalidSend();
    const files = [{ id, title }];
    const body = {
      files,
      channel_id: channel,
      initial_comment: text,
      thread_ts: thread,
    };
    const result = await this.api<{ files?: unknown }>(
      "files.completeUploadExternal",
      body,
      true,
      binding,
    );
    const uploaded = result.files;
    if (
      !Array.isArray(uploaded) ||
      uploaded.length !== 1 ||
      record(uploaded[0])?.id !== id
    )
      throw unknownMutation();
    // Completion acknowledges the file, not its message. Only use the share
    // timestamp in the requested channel/thread for subsequent replies.
    try {
      const query = new URLSearchParams({ file: id });
      const info = await this.api<{ file?: unknown }>(
        "files.info",
        query,
        false,
        binding,
      );
      const file = record(info.file);
      const shares = record(file?.shares);
      const entries =
        record(shares?.private)?.[channel] ?? record(shares?.public)?.[channel];
      const share =
        Array.isArray(entries) && entries.length === 1
          ? record(entries[0])
          : undefined;
      if (
        file?.id === id &&
        isTimestamp(share?.ts) &&
        share?.thread_ts === thread
      )
        return share.ts;
    } catch {
      // Failure to read the share must never trigger another upload.
    }
    throw unknownMutation();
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
    if (
      (this.config.installation?.botUserId ??
        this.config.botUserIdFor?.(connectionId)) === participantId
    )
      return null;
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
    const signal = this.config.fileAttempt?.signal;
    if (signal?.aborted) throw unverifiedUpload();
    const endpoint = new URL(
      method,
      `${this.baseUrl.toString().replace(/\/$/u, "")}/`,
    );
    await this.assertEndpoint(endpoint);
    if (signal?.aborted) throw unverifiedUpload();
    const token = await this.resolveSecret(
      binding.botToken,
      "bot token",
      binding,
    );
    const request = mutation ? fetchOnceWithPool : fetchWithPool;
    const maxAttempts = mutation ? 1 : MAX_RETRIES + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal?.aborted) throw unverifiedUpload();
      const controller = new AbortController();
      const requestSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let status, ok, bytes;
      let oversized: ProviderError | undefined;
      try {
        const response = await request(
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
            signal: requestSignal,
          },
          getSharedOutboundHttpPool("slack-api"),
          this.config.fetchImpl,
        );
        status = response.status;
        ok = response.ok;
        if (status === 429 && !mutation && attempt + 1 < maxAttempts) {
          const retryAfter = boundedRetryAfter(
            response.headers.get("retry-after"),
          );
          cancelResponseBody(response);
          if (retryAfter) await delay(retryAfter);
          continue;
        }
        bytes = await readBoundedBytes(
          response,
          MAX_RESPONSE_BYTES,
          () => {
            oversized = invalidResponse("Slack response was oversized");
            return oversized;
          },
          requestSignal,
        );
      } catch (error) {
        // Fetch, body streams and abort reasons can throw arbitrary ProviderErrors.
        // Only the exact size error created for this read is ours.
        if (signal?.aborted) throw unverifiedUpload();
        if (oversized && error === oversized)
          throw mutation ? unknownMutation() : oversized;
        throw new ProviderError(
          "Slack API request timed out or the network was unavailable",
          !mutation,
          "SLACK_NETWORK",
          undefined,
          !mutation,
        );
      } finally {
        clearTimeout(timer);
      }
      if (signal?.aborted) throw unverifiedUpload();
      const value = parseJson(bytes, mutation);
      if (!ok || value?.ok === false)
        throw new ProviderError(
          "Slack API request was rejected",
          !mutation && (status === 408 || status >= 500),
          "SLACK_API_REJECTED",
          status,
          !mutation,
        );
      if (value?.ok !== true)
        throw mutation
          ? unknownMutation()
          : invalidResponse("Slack response has no acknowledgement");
      return value as T;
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
    const installed = this.config.installation;
    if (installed && installed.connectionId !== connectionId)
      throw credentialContextError("Slack connection mismatch");
    const { connectionContextFor, credentialsFor } = this.config;
    const context = connectionContextFor
      ? await resolveSafely(() => connectionContextFor(connectionId))
      : installed;
    if (
      !validConnectionContext(context, connectionId) ||
      (installed && context.tenantId !== installed.tenantId)
    )
      throw credentialContextError("Slack connection context is unavailable");
    const scope = { tenantId: context.tenantId, connectionId };
    const credentials = await resolveSafely(() =>
      credentialsFor!({ ...scope }),
    );
    if (!credentials || !credentials.botToken || !credentials.signingSecret)
      throw credentialContextError(
        "Slack connection credentials are unavailable",
      );
    if (!matchesBinding(installed ?? scope, credentials))
      throw credentialContextError(
        "Slack credentials do not belong to the connection",
      );
    return {
      ...scope,
      botToken: credentials.botToken,
      signingSecret: credentials.signingSecret,
    };
  }

  private async resolveSecret(
    value: string,
    purpose: string,
    context: ConnectorConnectionContext,
  ): Promise<string> {
    if (!validSecret(value))
      throw credentialContextError("Invalid Slack secret");
    if (!value.startsWith("secret://")) return value;
    const { resolveSecret } = this.config;
    if (!resolveSecret)
      throw new ProviderError(
        `Slack ${purpose} is unavailable`,
        false,
        "SLACK_SECRET_UNAVAILABLE",
      );
    const { tenantId, connectionId } = context;
    const resolved = await resolveSafely(() =>
      resolveSecret(value, purpose, { tenantId, connectionId }),
    );
    const token =
      typeof resolved === "string"
        ? resolved
        : (resolved?.token ?? resolved?.accessToken ?? resolved?.value);
    if (!validSecret(token) || token.startsWith("secret://"))
      throw new ProviderError(
        `Slack ${purpose} is unavailable`,
        false,
        "SLACK_SECRET_INVALID",
      );
    return token;
  }
}

async function resolveSafely<T>(resolve: () => T | Promise<T>): Promise<T> {
  try {
    return await resolve();
  } catch {
    throw credentialContextError("Slack credential resolution failed");
  }
}

function unknownMutation() {
  return new ProviderError(
    "Slack mutation could not be confirmed",
    false,
    "SLACK_INVALID_RESPONSE",
    undefined,
    false,
  );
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

function parseJson(bytes: Uint8Array, mutation: boolean) {
  if (!bytes.byteLength) return undefined;
  try {
    const value = JSON.parse(UTF8_FATAL_DECODER.decode(bytes)) as unknown;
    return record(value);
  } catch {
    throw mutation
      ? unknownMutation()
      : invalidResponse("Slack response was invalid");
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
function validSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 16_384 &&
    !!value.trim() &&
    ![...value].some(hasControlCode)
  );
}
function hasControlCode(value: string): boolean {
  const code = value.codePointAt(0) ?? 0;
  return code < 32 || code === 127;
}
