import { z } from "zod";
import { withMessageApi } from "./transport.js";
import { prepareImage, ingestMedia, inboundMedia } from "./media.js";
import {
  CanonicalMessageSchema,
  ChannelCapabilitiesSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
} from "../../../core/src/messaging-contract.js";
import { ProviderError } from "../types.js";
import {
  binding,
  eligible,
  replyContent,
  reservation,
  windowSeconds,
  type ReplyRequest,
  type ReplyReservation,
} from "./reply.js";
import { identifier, instant, readMessage } from "./webhook.js";

const permissions = [
  "message.list.manage",
  "message.list.read",
  "message.list.send",
  "user.account.type",
];
const secret = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/u)
  .refine((value) => !value.toLowerCase().startsWith("secret://"));
const account = binding
  .extend({
    appSecret: secret,
    accessToken: secret,
    expiresAtMs: instant,
    scope: z
      .string()
      .max(4096)
      .refine((s) => permissions.every((p) => s.split(",").includes(p))),
    businessMessagingApproved: z.literal(true),
    privacyReviewPassed: z.literal(true),
    hasAdvancedAccess: z.literal(true),
    ownerOver18: z.literal(true),
    signupRegion: z.enum(["US", "REST_OF_WORLD"]),
    usReviewPassed: z.boolean().optional(),
    usdsAddendumSigned: z.boolean().optional(),
    maxSkewSeconds: z.int().positive().max(300).default(300),
    timeoutMs: z.int().positive().max(30000).default(15000),
  })
  .strict()
  .refine(
    (a) =>
      a.signupRegion !== "US" || (a.usReviewPassed && a.usdsAddendumSigned),
  );
const success = z.object({
  message: z.object({ message_id: identifier }),
});
type ReserveReply = (
  request: Readonly<ReplyRequest>,
  signal: AbortSignal,
) => Promise<ReplyReservation | null>;
const callable = (value: unknown) => typeof value === "function";
const configSchema = z.strictObject({
  account,
  inboundMedia: inboundMedia.optional(),
  reserveReply: z.custom<ReserveReply>(callable),
  transport: z.custom<typeof fetch>(callable),
  now: z.custom<() => number>(callable).optional(),
});
export type TikTokConfig = z.input<typeof configSchema>;
export function validateTikTokConfig(input: unknown) {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success)
    throw new TypeError("TikTok Business Messaging authorization required");
  return parsed.data;
}

export const TIKTOK_CHANNEL_CAPABILITIES = Object.freeze(
  ChannelCapabilitiesSchema.parse({
    text: true,
    media: true,
    location: false,
    choices: "BUTTONS",
    templates: true,
    flows: false,
    reactions: false,
    groups: false,
    direct: true,
    authModes: ["OAUTH2"],
    userInitiatedOnly: true,
    regionalAvailability: "REGIONAL_RESTRICTED",
    customerServiceWindowSeconds: windowSeconds,
  }),
);
Object.freeze(TIKTOK_CHANNEL_CAPABILITIES.authModes);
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
  readonly #now: () => number;

  constructor(input: TikTokConfig) {
    const config = validateTikTokConfig(input);
    this.#account = config.account;
    this.#inboundMedia = config.inboundMedia;
    this.#reserve = config.reserveReply;
    this.#transport = config.transport;
    this.#now = config.now ?? Date.now;
  }

  #time() {
    const now = instant.parse(this.#now());
    if (now >= this.#account.expiresAtMs)
      throw new Error("TikTok authorization expired");
    return now;
  }
  #incoming(raw: unknown, headers: Headers) {
    try {
      return readMessage(raw, headers, this.#account, this.#time());
    } catch {
      return null;
    }
  }
  async verifyWebhook(raw: unknown, headers: Headers) {
    return this.#incoming(raw, headers) !== null;
  }
  async normalizeWebhookEvents(raw: unknown, headers: Headers) {
    const message = this.#incoming(raw, headers);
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
      const message = this.#incoming(raw, headers);
      const config = this.#inboundMedia;
      if (!message || !config) throw new Error("Unavailable TikTok media");
      return await withMessageApi(
        this.#account,
        this.#transport,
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
          checkReply();
          attempted = true;
          const data = success.parse(
            await api.request("send/", {
              business_id: businessId,
              recipient_type: "CONVERSATION",
              recipient: m.conversationId,
              ...content,
            }),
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
