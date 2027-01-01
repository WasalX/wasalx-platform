import { z } from "zod";
import { BoundedBodyError } from "../../lib/bounded-json";
import type { ChannelSetup } from "../../lib/channels-catalog";
import { normalizeUiErrorCode } from "../../lib/ui-error";
import { ChannelCapabilitiesSchema } from "../../packages/core/src/messaging-contract";
import {
  type MessagingStageReceipt,
  StageMessagingConnection,
} from "../../packages/core/src/messaging-providers";
import { stageMessagingConnection } from "./messaging-stage-client";

const provider = z.enum(["x", "tiktok"]);
export type Provider = z.infer<typeof provider>;
export type XTikTokStageInput = Pick<
  z.input<typeof StageMessagingConnection>,
  "name"
> & { provider: Provider };

export const nameLimit = StageMessagingConnection.shape.name.maxLength;

export function stageInput(
  provider: Provider,
  name: string,
): XTikTokStageInput | null {
  const result = StageMessagingConnection.safeParse({ provider, name });
  // Accept labels only. Exclude links, OAuth parameters and bearer credentials.
  if (
    !result.success ||
    !/^[\p{L}\p{M}\p{N} ()&'’_-]+$/u.test(name) ||
    /^bearer /iu.test(name)
  )
    return null;
  return { provider, name: result.data.name };
}

const scope = {
  workspaceKey: z.string().regex(/\S/),
  revision: z.string().regex(/\S/),
};
const counter = z.int().min(0).max(999_999_999_999);
const rate = z.strictObject({
  "x-rate-limit-limit": counter.optional(),
  "x-rate-limit-remaining": counter.optional(),
  "x-rate-limit-reset": counter.optional(),
  "retry-after": counter.optional(),
});

export const xReasons = {
  INVALID_BINDING: "stale",
  MISMATCH: "stale",
  EXPIRED: "expired",
  CANCELLED: "unavailable",
  UNAVAILABLE: "unavailable",
  UNVERIFIED: "checkX",
  X_ACCESS_DENIED: "checkX",
  X_CREDITS_REQUIRED: "credits",
  X_RATE_LIMIT: "throttled",
  X_UNKNOWN_OUTCOME: "deliveryUnknown",
  X_SEND_FAILED: "checkX",
} as const;
export const tiktokReasons = {
  TIKTOK_INVALID_SCOPE: "stale",
  TIKTOK_BINDING_MISMATCH: "stale",
  TIKTOK_INVALID_EVIDENCE: "unavailable",
  TIKTOK_RUNTIME_UNAVAILABLE: "unavailable",
  TIKTOK_CANCELLED: "unavailable",
  TIKTOK_EXPIRED: "expired",
  TIKTOK_REGION_DENIED: "region",
  TIKTOK_APPROVAL_REQUIRED: "approval",
  TIKTOK_ROUTE_REQUIRED: "route",
  TIKTOK_GRANT_REQUIRED: "grant",
  TIKTOK_REPLY_DENIED: "reply",
  TIKTOK_OUTCOME_UNKNOWN: "deliveryUnknown",
} as const;

function reason<T extends Record<string, string>>(map: T) {
  return z.enum(Object.keys(map) as (keyof T & string)[]);
}

const x = { ...scope, provider: z.literal("x"), rate: rate.optional() };
const tiktok = { ...scope, provider: z.literal("tiktok") };
const verified = {
  phase: z.literal("verified"),
  capabilities: ChannelCapabilitiesSchema,
};

// Only a fresh, scoped server projection may provide capabilities. A catalog
// entry, a registration or a completed authorization callback is insufficient.
const access = z.union([
  z.strictObject({
    ...scope,
    provider,
    phase: z.enum([
      "available",
      "pending",
      "authorize",
      "mfa",
      "stale",
      "uncertain",
    ]),
  }),
  z.strictObject({
    ...x,
    phase: z.literal("blocked"),
    reason: reason(xReasons),
  }),
  z.strictObject({
    ...tiktok,
    phase: z.literal("blocked"),
    reason: reason(tiktokReasons),
  }),
  z.strictObject({ ...x, ...verified, status: z.literal("READY") }),
  z.strictObject({ ...tiktok, ...verified, status: z.literal("TIKTOK_READY") }),
]);
export type XTikTokAccess = z.output<typeof access>;

export type XTikTokSetupProps = {
  workspaceKey: string;
  provider: Provider;
  access?: XTikTokAccess;
  staging?: boolean;
  onStage?: (
    input: XTikTokStageInput,
  ) => Promise<z.output<typeof MessagingStageReceipt>>;
  onAuthorize?: () => Promise<void>;
  onRefresh?: () => Promise<void>;
};

export function currentAccess({
  workspaceKey,
  provider,
  access: snapshot,
}: XTikTokSetupProps) {
  const result = access.safeParse(snapshot);
  return result.success &&
    result.data.workspaceKey === workspaceKey &&
    result.data.provider === provider
    ? result.data
    : null;
}

export function writeFailure(error: unknown) {
  // A truncated 201 can raise a local 400 while reading the receipt.
  if (error instanceof BoundedBodyError) return "uncertain";
  const code = normalizeUiErrorCode(error);
  switch (code) {
    case "REAUTHENTICATION_REQUIRED":
      return "mfa";
    case "FORBIDDEN":
    case "UNAUTHENTICATED":
    case "NOT_FOUND":
    case "CONFLICT":
      return "stale";
    case "VALIDATION_ERROR":
    case "PLAN_LIMIT_REACHED":
    case "RATE_LIMITED":
      return code;
    default:
      return "uncertain";
  }
}

type RenderContext = Parameters<ChannelSetup["render"]>[0];
type StageState =
  "available" | "saving" | "pending" | "stale" | "mfa" | "uncertain";

// The catalog unmounts a collapsed editor. Keep its write lock with the
// authorized renderer, without retaining a display name or a receipt.
export function createXTikTokStage(
  authority: ChannelSetup["authority"],
  mutationHeaders: Record<string, string>,
) {
  const parsed = z.object({ ...scope, provider }).safeParse(authority);
  if (authority?.authorized !== true || !parsed.success) return null;
  const binding = parsed.data;
  function matches(context: RenderContext) {
    return (
      authority?.authorized === true &&
      authority.workspaceKey === binding.workspaceKey &&
      authority.provider === binding.provider &&
      authority.revision === binding.revision &&
      context.workspaceKey === binding.workspaceKey &&
      context.provider === binding.provider &&
      context.revision === binding.revision &&
      typeof context.onChanged === "function"
    );
  }

  let state: StageState = "available";
  let refreshed = false;
  let current:
    { context: RenderContext; update: (state: StageState) => void } | undefined;
  function publish(next: StageState) {
    state = next;
    if (!current || !matches(current.context)) return;
    current.update(state);
    if (state === "pending" && !refreshed) {
      refreshed = true;
      current.context.onChanged();
    }
  }

  return {
    binding,
    matches,
    read: () => state,
    mount(context: RenderContext, update: (state: StageState) => void) {
      const editor = { context, update };
      current = editor;
      // A response received while collapsed may refresh only a matching remount.
      publish(state);
      return () => {
        if (current === editor) current = undefined;
      };
    },
    async stage(input: XTikTokStageInput) {
      if (
        !current ||
        !matches(current.context) ||
        state !== "available" ||
        input.provider !== binding.provider
      )
        throw Object.assign(new Error("Setup unavailable"), { status: 409 });
      publish("saving");
      let result;
      try {
        result = await stageMessagingConnection(input, mutationHeaders);
      } catch (error) {
        const failure = writeFailure(error);
        publish(
          failure === "stale" || failure === "mfa" || failure === "uncertain"
            ? failure
            : "available",
        );
        throw error;
      }
      publish("pending");
      return result;
    },
  };
}
