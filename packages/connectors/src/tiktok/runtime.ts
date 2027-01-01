import { createHash } from "node:crypto";
import { z } from "zod";
import {
  fetchOnceWithPool,
  getSharedOutboundHttpPool,
} from "../../../core/src/http-pool.js";
import { tiktokReplySeconds } from "../../../core/src/messaging-providers.js";
import { MessagingAdapterRegistry } from "../messaging-adapter-registry.js";
import {
  accessTokenLifetimeSeconds,
  approval,
  region,
  regionAllowed,
  workerGrant,
} from "./authorization.js";
import { createTikTokAdapter, workerOptions } from "./index.js";
import { binding } from "./reply.js";
import { instant } from "./webhook.js";

const scope = binding
  .required()
  .strict()
  .extend({ provider: z.literal("tiktok") });
const proof = z.strictObject({
  binding: scope,
  verifiedAtMs: instant,
  expiresAtMs: instant,
});
const evidence = z.strictObject({
  approval: proof.extend({ value: approval }),
  region: proof.extend({ value: region.refine(regionAllowed) }),
  // TikTok subscribes the app once. The server must also own the mapping
  // from this app route and business account to the exact active connection.
  route: proof.extend({
    level: z.literal("APP"),
    eventType: z.literal("DIRECT_MESSAGE"),
    owned: z.literal(true),
    active: z.literal(true),
  }),
  grant: proof.extend({
    kind: z.literal("DELEGATED"),
    active: z.literal(true),
    tokenExpiresAtMs: instant,
    value: workerGrant,
  }),
});
const dependencies = workerOptions.extend({
  fetchImpl: z
    .custom<typeof fetch>((fn) => typeof fn === "function")
    .optional(),
});
export type TikTokRuntimeScope = z.infer<typeof scope>;
export type TikTokRuntimeEvidence = z.infer<typeof evidence>;
export type TikTokRuntimeDependencies = z.input<typeof dependencies>;

// A verified action at event time, never proof of the first message in the
// conversation or the peer's current location. Copies lose their authority.
export type ReplyEvent = Readonly<{
  binding: Readonly<TikTokRuntimeScope>;
  source: "APP" | "WEB";
  event: "im_receive_msg";
  peerId: string;
  conversationId: string;
  sourceId: string;
  sentAtMs: number;
  verifiedAtMs: number;
  expiresAtMs: number;
  textSha256: string;
}>;
const verified = new WeakMap<object, () => boolean>();
export const verifiedReplyEvent = z.custom<ReplyEvent>(
  (value) => verified.get(value as object)?.() === true,
);

const failures = {
  approval: "TIKTOK_APPROVAL_REQUIRED",
  region: "TIKTOK_REGION_DENIED",
  route: "TIKTOK_ROUTE_REQUIRED",
  grant: "TIKTOK_GRANT_REQUIRED",
} as const;

/**
 * Server only. Supply the authenticated target independently of the resolved
 * evidence. Discard this registry after the job and abort on revocation.
 * Only the status is suitable for diagnostics.
 */
export function createTikTokRuntime(
  expected: TikTokRuntimeScope,
  resolved: TikTokRuntimeEvidence,
  options: TikTokRuntimeDependencies,
) {
  try {
    const target = scope.safeParse(expected);
    if (!target.success) return { status: "TIKTOK_INVALID_SCOPE" } as const;
    const config = dependencies.parse(options);
    if (config.signal?.aborted) return { status: "TIKTOK_CANCELLED" } as const;
    const parsed = evidence.safeParse(resolved);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      return {
        status:
          typeof field === "string" && Object.hasOwn(failures, field)
            ? failures[field as keyof typeof failures]
            : "TIKTOK_INVALID_EVIDENCE",
      } as const;
    }
    const { fetchImpl, ...worker } = config;
    const clock = worker.now ?? Date.now;
    const now = instant.parse(clock());
    const { grant, approval, region } = parsed.data;
    let expiresAtMs = grant.tokenExpiresAtMs;
    const keys = Object.keys(scope.shape) as (keyof TikTokRuntimeScope)[];
    for (const row of Object.values(parsed.data)) {
      if (keys.some((key) => row.binding[key] !== target.data[key]))
        return { status: "TIKTOK_BINDING_MISMATCH" } as const;
      if (row.verifiedAtMs > now)
        return { status: "TIKTOK_INVALID_EVIDENCE" } as const;
      expiresAtMs = Math.min(expiresAtMs, row.expiresAtMs);
    }
    if (expiresAtMs <= now) return { status: "TIKTOK_EXPIRED" } as const;
    if (
      grant.tokenExpiresAtMs - grant.verifiedAtMs >
      accessTokenLifetimeSeconds * 1000
    )
      return { status: "TIKTOK_GRANT_REQUIRED" } as const;

    const adapter = createTikTokAdapter({
      ...worker,
      account: {
        ...binding.parse(target.data),
        ...approval.value,
        ...region.value,
        ...grant.value,
        expiresAtMs,
      },
      transport: (url, init) =>
        fetchOnceWithPool(
          url,
          init ?? {},
          getSharedOutboundHttpPool("tiktok"),
          fetchImpl,
        ),
    });
    const inspect = adapter.inspectWebhook.bind(adapter);
    const registry = new MessagingAdapterRegistry();
    registry.registerCanonicalAdapter(adapter);
    return {
      status: "TIKTOK_READY",
      registry,
      verifyInbound(raw: Uint8Array, headers: Headers) {
        const delivery = inspect(raw, headers);
        if (!delivery) return null;
        const { message, source, verifiedAtMs } = delivery;
        const sentAtMs = Date.parse(message.sentAt);
        const deadline = Math.min(
          expiresAtMs,
          sentAtMs + tiktokReplySeconds * 1000,
        );
        if (!source || verifiedAtMs < now || verifiedAtMs >= deadline)
          return { message, replyEvent: null };
        const replyEvent: ReplyEvent = Object.freeze({
          binding: Object.freeze(target.data),
          event: "im_receive_msg",
          source,
          peerId: message.sender.value,
          conversationId: message.conversationId,
          sourceId: message.externalId,
          sentAtMs,
          verifiedAtMs,
          expiresAtMs: deadline,
          textSha256: createHash("sha256").update(message.text!).digest("hex"),
        });
        verified.set(replyEvent, () => {
          try {
            const at = instant.parse(clock());
            return (
              !worker.signal?.aborted && verifiedAtMs <= at && at < deadline
            );
          } catch {
            return false;
          }
        });
        return { message, replyEvent };
      },
      ingestWebhookMedia: adapter.ingestWebhookMedia.bind(adapter),
    } as const;
  } catch {
    // Never propagate validation inputs, secret material or dependency errors.
    return { status: "TIKTOK_RUNTIME_UNAVAILABLE" } as const;
  }
}
