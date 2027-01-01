import { z } from "zod";
import { MEDIA_LIMITS, type MediaRecord } from "../../../core/src/media.js";
import {
  CanonicalMessageSchema,
  ChannelCapabilitiesSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
  type CanonicalMessagingEvent,
} from "../../../core/src/messaging-contract.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import {
  configurationSchema,
  createSessions,
  visitorKeyReference,
  identifier,
  scopedId,
  visitorAddress,
  type WebChatSessionConfig,
} from "./session.js";

export type { WebChatSession, WebChatSessionConfig } from "./session.js";

type MediaScope = ConnectorConnectionContext & {
  visitorAddress: string;
  direction: CanonicalMessage["direction"];
};
type WebChatMedia = MediaScope &
  Pick<MediaRecord, "id" | "mimeType" | "byteSize" | "scanState" | "expiresAt">;

export type WebChatConfig = WebChatSessionConfig & {
  /** Batch-load only authorized upload grants, in request order. */
  resolveMedia(
    scope: MediaScope,
    ids: readonly string[],
  ): Promise<readonly WebChatMedia[]>;
  /** Deliver only to an existing scoped conversation, idempotently by message ID. */
  publish(
    scope: ConnectorConnectionContext,
    message: CanonicalMessage,
  ): Promise<void>;
};

const text = CanonicalMessageSchema.shape.text
  .unwrap()
  .refine(
    (value) =>
      value.trim().length > 0 &&
      !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\t\r\n]/gu, "")),
  );
const expiry = z.iso.datetime({ offset: true });
const mediaIds = z
  .array(identifier)
  .min(1)
  .max(16)
  .refine((ids) => new Set(ids).size === ids.length);
const incoming = z
  .strictObject({
    messageId: identifier,
    text: text.optional(),
    mediaIds: mediaIds.optional(),
  })
  .refine((message) => message.text || message.mediaIds);
const outgoing = CanonicalMessageSchema.omit({
  metadata: true,
  interactive: true,
  threadExternalId: true,
  commentId: true,
  replyToExternalId: true,
}).extend({
  id: identifier,
  externalId: identifier,
  direction: z.literal("OUTBOUND"),
  type: z.enum(["TEXT", "MEDIA"]),
  text: text.optional(),
  recipients: CanonicalMessageSchema.shape.recipients.length(1),
  mediaAttachments: z
    .array(
      z.strictObject({
        type: z.literal("FILE"),
        providerMediaId: identifier,
        mimeType: z.string().optional(),
        sizeBytes: z.number().optional(),
      }),
    )
    .optional(),
});

function address(value: string) {
  return { type: "EXTERNAL_ID" as const, value };
}

export function webChatProvider() {
  return {
    provider: "web-chat",
    channelType: "WEB_CHAT",
    parseConfiguration: configurationSchema.parse,
    visitorKeyReference,
    capabilities: ChannelCapabilitiesSchema.parse({
      text: true,
      media: true,
      location: false,
      choices: "NONE",
      templates: false,
      flows: false,
      reactions: false,
      groups: false,
      direct: true,
      customerServiceWindowSeconds: null,
      userInitiatedOnly: true,
    }),
  };
}

export function createWebChatAdapter(config: WebChatConfig) {
  return new WebChatAdapter(config);
}

export class WebChatAdapter implements CanonicalMessagingAdapter {
  readonly #descriptor = webChatProvider();
  readonly provider = this.#descriptor.provider;
  readonly channelType = this.#descriptor.channelType;
  readonly capabilities = this.#descriptor.capabilities;
  readonly #sessions;
  readonly #resolveMedia;
  readonly #publish;
  readonly openSession;
  readonly authenticateSession;

  constructor(config: WebChatConfig) {
    this.#sessions = createSessions(config);
    this.openSession = this.#sessions.openSession;
    this.authenticateSession = this.#sessions.authenticateSession;
    this.#resolveMedia = config.resolveMedia;
    this.#publish = config.publish;
  }

  async #attachments(
    visitor: string,
    direction: MediaScope["direction"],
    ids: string[],
  ) {
    const { scope, now } = this.#sessions;
    const rows = await this.#resolveMedia(
      { ...scope, visitorAddress: visitor, direction },
      [...ids],
    );
    if (!Array.isArray(rows) || rows.length !== ids.length)
      throw new Error("Web chat media unavailable");
    return ids.map((id, index) => {
      const row = rows[index];
      if (
        !row ||
        row.id !== id ||
        row.tenantId !== scope.tenantId ||
        row.connectionId !== scope.connectionId ||
        row.visitorAddress !== visitor ||
        row.direction !== direction ||
        row.scanState !== "CLEAN" ||
        !expiry.safeParse(row.expiresAt).success ||
        !(Date.parse(row.expiresAt) > now()) ||
        typeof row.mimeType !== "string" ||
        !Object.hasOwn(MEDIA_LIMITS, row.mimeType) ||
        !Number.isSafeInteger(row.byteSize) ||
        row.byteSize < 1 ||
        row.byteSize > MEDIA_LIMITS[row.mimeType]
      )
        throw new Error("Web chat media unavailable");
      return {
        type: "FILE" as const,
        providerMediaId: id,
        mimeType: row.mimeType,
        sizeBytes: row.byteSize,
      };
    });
  }

  async verifyWebhook(payload: unknown, headers: Headers) {
    return (
      incoming.safeParse(payload).success &&
      !!(await this.authenticateSession(headers))
    );
  }

  async normalizeWebhookEvents(
    payload: unknown,
    headers: Headers,
  ): Promise<readonly CanonicalMessagingEvent[]> {
    const input = incoming.safeParse(payload);
    if (!input.success) throw new Error("Invalid web chat message");
    const session = await this.authenticateSession(headers);
    if (!session) throw new Error("Web chat session denied");
    const visitor = session.visitorAddress;
    const { scope, now } = this.#sessions;
    const { messageId, text, mediaIds } = input.data;
    const id = scopedId(scope, "message", visitor, messageId);
    return [
      {
        type: "MESSAGE",
        message: CanonicalMessageSchema.parse({
          id,
          externalId: id,
          conversationId: session.conversationId,
          provider: this.provider,
          direction: "INBOUND",
          sender: address(visitor),
          recipients: [address(scope.connectionId)],
          sentAt: new Date(now()).toISOString(),
          ...(text && { text }),
          ...(mediaIds
            ? {
                type: "MEDIA",
                mediaAttachments: await this.#attachments(
                  visitor,
                  "INBOUND",
                  mediaIds,
                ),
              }
            : { type: "TEXT" }),
        }),
      },
    ];
  }

  async sendCanonicalMessage(
    message: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    const parsed = outgoing.safeParse(message);
    if (!parsed.success) throw new Error("Invalid web chat reply");
    const reply = parsed.data;
    const { scope } = this.#sessions;
    const [recipient] = reply.recipients;
    if (
      reply.provider !== this.provider ||
      reply.sender.type !== "EXTERNAL_ID" ||
      reply.sender.value !== scope.connectionId ||
      recipient.type !== "EXTERNAL_ID" ||
      !visitorAddress.safeParse(recipient.value).success ||
      reply.conversationId !== scopedId(scope, "conversation", recipient.value)
    )
      throw new Error("Invalid web chat destination");
    if (reply.type === "MEDIA") {
      const ids = mediaIds.safeParse(
        reply.mediaAttachments?.map((item) => item.providerMediaId),
      );
      if (!ids.success) throw new Error("Invalid web chat media");
      reply.mediaAttachments = await this.#attachments(
        recipient.value,
        "OUTBOUND",
        ids.data,
      );
    } else if (!reply.text || reply.mediaAttachments)
      throw new Error("Invalid web chat text");
    await this.#publish(scope, reply);
    return reply;
  }
}

// A registry is scoped to one connection. Keep session authentication on the
// native adapter and verify and normalize content through the canonical API.
export async function registeredWebChat(config: WebChatConfig) {
  const { MessagingAdapterRegistry } =
    await import("../messaging-adapter-registry.js");
  const adapter = createWebChatAdapter(config);
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(adapter);
  const messages: CanonicalMessagingAdapter = registry.require(
    adapter.provider,
    adapter.channelType,
  );
  return { messages, authenticateSession: adapter.authenticateSession };
}
