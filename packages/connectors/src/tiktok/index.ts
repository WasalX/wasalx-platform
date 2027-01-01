import { providerCapabilities } from "../../../core/src/messaging-providers.js";
import { z } from "zod";
import { withMessageApi } from "./transport.js";
import { prepareImage, ingestMedia, inboundMedia } from "./media.js";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
} from "../../../core/src/messaging-contract.js";
import { ProviderError } from "../types.js";
import {
  binding,
  eligible,
  replyContent,
  reservation,
  type ReplyRequest,
  type ReplyReservation,
} from "./reply.js";
import { identifier, instant, readWebhook } from "./webhook.js";
import {
  approval,
  region,
  regionAllowed,
  workerGrant,
} from "./authorization.js";

const account = binding
  .extend({
    ...approval.shape,
    ...region.shape,
    ...workerGrant.shape,
    expiresAtMs: instant,
    maxSkewSeconds: z.int().positive().max(300).default(300),
    timeoutMs: z.int().positive().max(30000).default(15000),
  })
  .strict()
  .refine(regionAllowed);
const success = z.object({
  message: z.object({ message_id: identifier }),
});
type ReserveReply = (
  request: Readonly<ReplyRequest>,
  signal: AbortSignal,
) => Promise<ReplyReservation | null>;
const callable = (value: unknown) => typeof value === "function";
export const workerOptions = z.strictObject({
  signal: z.instanceof(AbortSignal).optional(),
  inboundMedia: inboundMedia.optional(),
  reserveReply: z.custom<ReserveReply>(callable),
  now: z.custom<() => number>(callable).optional(),
});
const configSchema = workerOptions.extend({
  account,
  transport: z.custom<typeof fetch>(callable),
});
export type TikTokConfig = z.input<typeof configSchema>;
export function validateTikTokConfig(input: unknown) {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success)
    throw new TypeError("TikTok Business Messaging authorization required");
  return parsed.data;
}

export const TIKTOK_CHANNEL_CAPABILITIES = providerCapabilities.tiktok;

export function createTikTokAdapter(config: TikTokConfig) {
  return new TikTokAdapter(config);
}

export class TikTokAdapter implements CanonicalMessagingAdapter {
  readonly provider = "tiktok";
  readonly channelType = "TIKTOK";
  readonly capabilities = TIKTOK_CHANNEL_CAPABILITIES;
  readonly #account: z.output<typeof account>;
  readonly #inboundMedia: TikTokConfig["inboundMedia"];
  readonly #reserve: TikTokConfig["reserveReply"];
  readonly #transport: typeof fetch;
  readonly #signal?: AbortSignal;
  readonly #now: () => number;

  constructor(input: TikTokConfig) {
    const config = validateTikTokConfig(input);
    this.#account = config.account;
    this.#inboundMedia = config.inboundMedia;
    this.#reserve = config.reserveReply;
    this.#transport = config.transport;
    this.#signal = config.signal;
    this.#now = config.now ?? Date.now;
  }

  #time() {
    this.#signal?.throwIfAborted();
    const now = instant.parse(this.#now());
    if (now >= this.#account.expiresAtMs)
      throw new Error("TikTok authorization expired");
    return now;
  }
  inspectWebhook(raw: unknown, headers: Headers) {
    try {
      const verifiedAtMs = this.#time();
      const event = readWebhook(raw, headers, this.#account, verifiedAtMs);
      return event && { ...event, verifiedAtMs };
    } catch {
      return null;
    }
  }
  async verifyWebhook(raw: unknown, headers: Headers) {
    return this.inspectWebhook(raw, headers) !== null;
  }
  async normalizeWebhookEvents(raw: unknown, headers: Headers) {
    const message = this.inspectWebhook(raw, headers)?.message;
    if (!message)
      throw new ProviderError(
        "TikTok webhook rejected",
        false,
        "TIKTOK_INVALID_WEBHOOK",
      );
    return [{ type: "MESSAGE" as const, message }];
  }

  async ingestWebhookMedia(raw: unknown, headers: Headers) {
    try {
      const message = this.inspectWebhook(raw, headers)?.message;
      const config = this.#inboundMedia;
      if (!message || !config) throw new Error("Unavailable TikTok media");
      return await withMessageApi(
        this.#account,
        this.#transport,
        this.#signal,
        () => this.#time(),
        (api) => ingestMedia(api, config, this.#account, message),
      );
    } catch {
      throw new ProviderError(
        "TikTok media rejected",
        false,
        "TIKTOK_MEDIA_REJECTED",
      );
    }
  }

  async sendCanonicalMessage(
    input: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    let attempted = false;
    try {
      return await withMessageApi(
        this.#account,
        this.#transport,
        this.#signal,
        () => this.#time(),
        async (api) => {
          const m = CanonicalMessageSchema.parse(input);
          const { businessId } = this.#account;
          const body = replyContent(m, businessId);
          if (!body) throw new Error("Unsupported TikTok message");
          const request = Object.freeze({
            ...binding.parse(this.#account),
            conversationId: m.conversationId,
            peerId: m.recipients[0].value,
            messageId: m.id,
            kind: body.message_type,
            assetId: body.asset?.id ?? body.share_post?.item_id,
            ...(body.asset && { imageSource: body.asset.source }),
          });
          const grant = reservation.parse(
            await this.#reserve(request, api.signal),
          );
          function checkReply() {
            if (!eligible(request, grant, api.check()))
              throw new Error("Ineligible TikTok reply");
          }
          checkReply();
          const content =
            body.message_type === "IMAGE"
              ? {
                  message_type: body.message_type,
                  image: {
                    media_id: await prepareImage(api, grant, checkReply),
                  },
                }
              : body;
          const data = success.parse(
            await api.request(
              "send/",
              {
                business_id: businessId,
                recipient_type: "CONVERSATION",
                recipient: m.conversationId,
                ...content,
              },
              () => {
                checkReply();
                attempted = true;
              },
            ),
          );
          return { ...m, externalId: data.message.message_id };
        },
      );
    } catch {
      // Never replay an ambiguous POST or expose transport/provider payloads.
      throw attempted
        ? new ProviderError(
            "TikTok delivery unconfirmed",
            false,
            "TIKTOK_OUTCOME_UNKNOWN",
            undefined,
            false,
          )
        : new ProviderError(
            "TikTok reply not authorized",
            false,
            "TIKTOK_REPLY_DENIED",
          );
    }
  }
}
