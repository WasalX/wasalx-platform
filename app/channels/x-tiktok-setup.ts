import { z } from "zod";
import { normalizeUiErrorCode } from "../../lib/ui-error";
import { ChannelCapabilitiesSchema } from "../../packages/core/src/messaging-contract";
import {
  ReserveMessagingConnection,
  StageMessagingConnection,
} from "../../packages/core/src/messaging-providers";

const provider = z.enum(["x", "tiktok"]);
export type Provider = z.infer<typeof provider>;
export type XTikTokStageInput = Pick<
  z.input<typeof StageMessagingConnection>,
  "name"
> & { provider: Provider };

// These are the only values the staging client returns. Neither grants access.
export const receipt = z.strictObject({
  connectionId: ReserveMessagingConnection.shape.connectionId,
  version: ReserveMessagingConnection.shape.expectedVersion,
});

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
  workspaceKey: z.string().min(1),
  revision: z.string().min(1),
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
  onStage?: (input: XTikTokStageInput) => Promise<z.output<typeof receipt>>;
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
