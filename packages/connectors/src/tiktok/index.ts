import { z } from "zod";
import {
  cancelResponseBody,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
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
  windowSeconds,
  type ReplyRequest,
  type ReplyReservation,
} from "./reply.js";
import { identifier, instant, readMessage } from "./webhook.js";

const endpoint =
  "https://business-api.tiktok.com/open_api/v1.3/business/message/send/";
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
  .regex(/^[\x21-\x7e]+$/u);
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
  code: z.literal(0),
  data: z.object({ message: z.object({ message_id: identifier }) }),
});
export type TikTokConfig = {
  account: z.input<typeof account>;
  reserveReply: (
    request: Readonly<ReplyRequest>,
    signal: AbortSignal,
  ) => Promise<ReplyReservation | null>;
  transport: typeof fetch;
  now?: () => number;
};

export class TikTokAdapter implements CanonicalMessagingAdapter {
  readonly provider = "tiktok";
  readonly channelType = "TIKTOK";
  readonly capabilities = Object.freeze(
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
  readonly #account: z.output<typeof account>;
  readonly #reserve: TikTokConfig["reserveReply"];
  readonly #transport: typeof fetch;
  readonly #now: () => number;

  constructor(config: TikTokConfig) {
    const parsed = account.safeParse(config.account);
    if (
      !parsed.success ||
      typeof config.transport !== "function" ||
      typeof config.reserveReply !== "function"
    )
      throw new TypeError("TikTok Business Messaging authorization required");
    this.#account = parsed.data;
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

  async sendCanonicalMessage(
    input: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    const controller = new AbortController();
    const { signal } = controller;
    let attempted = false;
    const timer = setTimeout(() => controller.abort(), this.#account.timeoutMs);
    const deadline = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
    try {
      this.#time();
      const m = CanonicalMessageSchema.parse(input);
      const { businessId, accessToken } = this.#account;
      const body = replyContent(m, businessId);
      if (!body) throw new Error("Unsupported TikTok message");
      const request = Object.freeze({
        ...binding.parse(this.#account),
        conversationId: m.conversationId,
        peerId: m.recipients[0].value,
        messageId: m.id,
        kind: body.message_type,
        assetId: body.image?.media_id ?? body.share_post?.item_id,
      });
      const grant = await Promise.race([
        this.#reserve(request, signal),
        deadline,
      ]);
      if (!eligible(request, grant, this.#time()))
        throw new Error("Ineligible TikTok reply");
      signal.throwIfAborted();
      attempted = true;
      const response = await Promise.race([
        this.#transport(endpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "Access-Token": accessToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            business_id: businessId,
            recipient_type: "CONVERSATION",
            recipient: m.conversationId,
            ...body,
          }),
        }),
        deadline,
      ]);
      if (!response.ok || response.redirected) {
        cancelResponseBody(response);
        throw new Error("TikTok request failed");
      }
      const bytes = await Promise.race([
        readBoundedBytes(
          response,
          65536,
          () => new Error("Oversized TikTok response"),
        ),
        deadline,
      ]);
      const { data } = success.parse(
        JSON.parse(UTF8_FATAL_DECODER.decode(bytes)),
      );
      return { ...m, externalId: data.message.message_id };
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
    } finally {
      clearTimeout(timer);
    }
  }
}
