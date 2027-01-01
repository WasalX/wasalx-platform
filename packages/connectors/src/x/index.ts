import { z } from "zod";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
} from "../../../core/src/messaging-contract.js";
import {
  xApprovedCapabilities,
  xSimulationCapabilities,
} from "../../../core/src/messaging-providers.js";
import { xApproval } from "../../../core/src/x-access.js";
import {
  cancelResponseBody,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import { ProviderError } from "../types.js";
import {
  activity,
  dmConversation,
  mentionConversation,
  signing,
  subscribedEventTypes,
  xId,
} from "./activity.js";

export { dmConversation, mentionConversation };
export { xCrcResponse } from "./activity.js";

// Resolved by the trusted dispatcher from the connection and source event.
// Never derive send permission or the target from message metadata.
const target = z.strictObject({
  peerId: xId,
  mediaId: xId.optional(),
  route: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("dm") }),
    z.strictObject({ kind: z.literal("mention"), postId: xId }),
    z.strictObject({ kind: z.literal("mention-to-dm"), postId: xId }),
  ]),
});
const binding = z.strictObject({
  tenantId: z.string().trim().min(1).max(256),
  connectionId: z.string().trim().min(1).max(256),
  accountId: xId,
});
const approved = xApproval.extend({
  mode: z.literal("approved"),
  subscribedEventTypes,
  target: target.optional(),
});
const timed = binding.extend({
  timeoutMs: z.number().int().positive().max(60_000).default(15_000),
});
const config = z.union([
  timed.extend({
    signing,
    access: z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("simulation"), subscribedEventTypes }),
      approved,
    ]),
  }),
  // Explicitly outbound only. Never substitute the user token for a signing key.
  timed.extend({
    sendOnly: z.literal(true),
    access: approved.extend({
      subscribedEventTypes: subscribedEventTypes.unwrap(),
      target: target.omit({ mediaId: true }).extend({
        route: z.strictObject({ kind: z.literal("dm") }),
      }),
    }),
  }),
]);

export type XConfig = z.input<typeof config>;
export type XTransport = (
  request: z.infer<typeof binding> & {
    method: "POST";
    path: string;
    body: object;
    signal: AbortSignal;
  },
) => Promise<Response>;

const denied = () =>
  new ProviderError("X access denied", false, "X_ACCESS_DENIED");
const unknownOutcome = () =>
  new ProviderError(
    "X delivery outcome unknown",
    false,
    "X_UNKNOWN_OUTCOME",
    undefined,
    false,
  );

function diagnostics(headers: Headers) {
  const result: Record<string, number> = {};
  for (const name of [
    "x-rate-limit-limit",
    "x-rate-limit-remaining",
    "x-rate-limit-reset",
    "retry-after",
  ]) {
    const value = headers.get(name);
    if (value && /^\d{1,12}$/u.test(value)) result[name] = Number(value);
  }
  return result;
}

function outbound(
  message: CanonicalMessage,
  account: string,
  destination: z.infer<typeof target>,
  scopes: string[],
) {
  const { route, peerId, mediaId } = destination;
  const post = route.kind === "mention";
  const [peer] = message.recipients;
  const media = message.mediaAttachments ?? [];
  const conversation = post
    ? mentionConversation(account, peerId, route.postId)
    : dmConversation(account, peerId);
  if (
    message.provider !== "x" ||
    message.direction !== "OUTBOUND" ||
    message.sender.type !== "EXTERNAL_ID" ||
    message.sender.value !== account ||
    message.recipients.length !== 1 ||
    peer.type !== "EXTERNAL_ID" ||
    peer.value !== peerId ||
    peerId === account ||
    message.conversationId !== conversation ||
    message.threadExternalId ||
    message.interactive ||
    message.metadata
  )
    throw denied();

  if (
    message.commentId !== (post ? route.postId : undefined) ||
    message.replyToExternalId !==
      (route.kind === "dm" ? undefined : route.postId) ||
    message.type !== (post ? "COMMENT" : mediaId ? "MEDIA" : "TEXT") ||
    (post
      ? !scopes.includes("tweet.write")
      : !scopes.includes("dm.read") || !scopes.includes("dm.write"))
  )
    throw denied();

  if (
    media.length !== (mediaId ? 1 : 0) ||
    (mediaId &&
      (!scopes.includes("media") ||
        media[0].providerMediaId !== mediaId ||
        media[0].url ||
        !["IMAGE", "VIDEO"].includes(media[0].type))) ||
    (!message.text?.trim() && !mediaId)
  ) {
    throw denied();
  }
  const text = message.text?.trim() ? { text: message.text } : {};
  return post
    ? {
        path: "/2/tweets",
        body: {
          ...text,
          reply: { in_reply_to_tweet_id: route.postId },
          ...(mediaId && { media: { media_ids: [mediaId] } }),
        },
      }
    : {
        path: `/2/dm_conversations/with/${peerId}/messages`,
        body: {
          ...text,
          ...(mediaId && { attachments: [{ media_id: mediaId }] }),
        },
      };
}

const result = z.object({
  data: z.object({ id: xId }),
  errors: z.never().optional(),
});
const dmResult = result.extend({
  data: z.object({ dm_event_id: xId, dm_conversation_id: z.string() }),
});

async function readBody(response: Response): Promise<unknown> {
  const bytes = await readBoundedBytes(response, 64 * 1024, unknownOutcome);
  return JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
}

// Account cooldowns and usage caps can carry unrelated endpoint reset headers.
const rateProblem = "https://api.x.com/2/problems/rate-limit-exceeded";
const throttle = z.strictObject({
  type: z.enum(["about:blank", rateProblem]),
  title: z.string().optional(),
  detail: z.string().optional(),
  status: z.literal(429),
  limit_scope: z.enum(["app", "user"]),
  limit_window: z.enum(["1s", "15m", "24h"]),
  limit: z.int().positive().optional(),
  remaining: z.literal(0),
  reset: z.int().positive().optional(),
  retry_after: z.int().positive().optional(),
});

const errors: Record<number, string> = {
  401: "X_ACCESS_DENIED",
  402: "X_CREDITS_REQUIRED",
  403: "X_ACCESS_DENIED",
  429: "X_RATE_LIMIT",
};

async function delivery(
  response: Response,
  account: string,
  destination: z.infer<typeof target>,
) {
  const rate = diagnostics(response.headers);
  const status = response.status;
  if (status !== 201) {
    let retryable = false;
    if (status === 429 && rate["x-rate-limit-remaining"] === 0) {
      const { data } = throttle.safeParse(
        await readBody(response).catch(() => null),
      );
      if (data) {
        const delay = rate["retry-after"];
        const reset = rate["x-rate-limit-reset"];
        retryable = response.headers.has("retry-after")
          ? delay > 0 && (data.retry_after ?? delay) === delay
          : data.limit_window === "15m" &&
            reset > Date.now() / 1000 &&
            (data.reset ?? reset) === reset;
      }
    } else cancelResponseBody(response);
    const code = errors[status] ?? "X_SEND_FAILED";
    const known = status >= 400 && status < 500 && status !== 408;
    return Object.assign(
      new ProviderError("X send failed", retryable, code, status, known),
      { rate },
    );
  }
  const body = await readBody(response);
  if (destination.route.kind === "mention")
    return { externalId: result.parse(body).data.id, rate };
  const { dm_event_id, dm_conversation_id } = dmResult.parse(body).data;
  const peer = destination.peerId;
  const pair =
    BigInt(account) < BigInt(peer)
      ? `${account}-${peer}`
      : `${peer}-${account}`;
  if (dm_conversation_id !== pair) throw unknownOutcome();
  return { externalId: dm_event_id, rate };
}

function resolveConfig(input: unknown) {
  const validated = config.safeParse(input);
  if (!validated.success) throw denied();
  const { access } = validated.data;
  const events = access.subscribedEventTypes;
  try {
    const capabilities =
      access.mode === "simulation"
        ? xSimulationCapabilities(events)
        : xApprovedCapabilities({
            scopes: access.scopes,
            meteredApproved: access.meteredApproved,
            subscriptionVerified: access.subscriptionVerified,
            subscription: events ? { model: "XAA", events } : { model: "AAA" },
          });
    return { config: validated.data, capabilities };
  } catch (error) {
    if (error instanceof z.ZodError) throw denied();
    throw error;
  }
}

export function validateXConfig(input: unknown) {
  return resolveConfig(input).config;
}

export function createXAdapter(input: XConfig, transport?: XTransport) {
  return new XAdapter(input, transport);
}

export function xChannelCapabilities(input: XConfig) {
  return resolveConfig(input).capabilities;
}

export class XAdapter implements CanonicalMessagingAdapter {
  readonly provider = "x";
  readonly channelType = "X";
  readonly capabilities;
  readonly #config;
  readonly #transport?: XTransport;

  constructor(input: XConfig, transport?: XTransport) {
    const resolved = resolveConfig(input);
    this.#config = resolved.config;
    this.#transport = transport;
    this.capabilities = resolved.capabilities;
  }

  async verifyWebhook(payload: unknown, headers: Headers) {
    try {
      await this.normalizeWebhookEvents(payload, headers);
      return true;
    } catch {
      return false;
    }
  }

  async normalizeWebhookEvents(payload: unknown, headers: Headers) {
    if (!("signing" in this.#config)) throw denied();
    const { accountId, signing, access } = this.#config;
    return activity(
      payload,
      headers,
      signing,
      accountId,
      this.capabilities.direct,
      access.mode === "simulation",
      access.subscribedEventTypes,
    );
  }

  async sendCanonicalMessage(
    input: CanonicalMessage,
  ): Promise<CanonicalMessage> {
    const { accountId, tenantId, connectionId, access, timeoutMs } =
      this.#config;
    const transport = this.#transport;
    const parsed = CanonicalMessageSchema.safeParse(input);
    if (
      !parsed.success ||
      access.mode !== "approved" ||
      !access.target ||
      !transport
    )
      throw denied();
    const { target, scopes } = access;
    if (
      target.route.kind === "mention"
        ? !this.capabilities.publicCommentReplies
        : !this.capabilities.direct
    )
      throw denied();
    const request = outbound(parsed.data, accountId, target, scopes);
    // Bound the complete operation, including response reads and transports that ignore abort.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(unknownOutcome());
      }, timeoutMs);
    });
    let outcome;
    try {
      const response = await Promise.race([
        timeout,
        transport({
          tenantId,
          connectionId,
          accountId,
          method: "POST",
          ...request,
          signal: controller.signal,
        }),
      ]);
      outcome = await Promise.race([
        timeout,
        delivery(response, accountId, target),
      ]);
    } catch {
      throw unknownOutcome();
    } finally {
      clearTimeout(timer);
    }
    if (outcome instanceof ProviderError) throw outcome;
    return {
      ...parsed.data,
      externalId: outcome.externalId,
      metadata: { rate: outcome.rate },
    };
  }
}
