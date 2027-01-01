import type {
  ApiKeyScope,
  WebhookEventType,
  WebhookDeliveryState,
} from "../packages/core/src/developer-api.ts";

export type ApiKeyRow = {
  id: string;
  name: string;
  /** First and last characters only; the key itself is never stored. */
  key_hint: string;
  scopes: ApiKeyScope[];
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
  overlap_expires_at: string | null;
  rate_limit_per_minute: number | null;
  request_count: number | string;
  error_count: number | string;
  quota_exceeded_count: number | string;
  created_by_name: string | null;
};

export function apiKeyState(key: ApiKeyRow, now: number) {
  const expired = Boolean(key.expires_at && Date.parse(key.expires_at) <= now);
  if (!key.revoked_at) return expired ? "expired" : "active";
  if (key.overlap_expires_at && Date.parse(key.overlap_expires_at) > now)
    return expired ? "expired" : "overlap";
  return "revoked";
}

export type WebhookRow = {
  id: string;
  url: string;
  description: string;
  event_types: WebhookEventType[];
  state: "ACTIVE" | "PAUSED";
  version: number;
  consecutive_failures: number;
  failure_threshold: number;
  circuit_cooldown_seconds: number;
  circuit_state: "CLOSED" | "OPEN" | "HALF_OPEN";
  circuit_opened_at: string | null;
  circuit_retry_at: string | null;
  delivered_count: number | string;
  failed_count: number | string;
  dlq_count: number | string;
  last_duration_ms: number | null;
  last_success_at: string | null;
  last_failure_at: string | null;
  created_at: string;
  updated_at: string;
};

export type WebhookDeliveryRow = {
  id: string;
  event_id: string;
  event_type: string;
  payload: unknown;
  state: WebhookDeliveryState;
  dead_lettered_at: string | null;
  dead_letter_reason: string | null;
  attempts: number;
  available_at: string;
  response_status: number | null;
  error_code: string | null;
  duration_ms: number | null;
  last_attempt_at: string | null;
  completed_at: string | null;
  created_at: string;
};

export type DeveloperMethod = "GET" | "POST" | "PATCH" | "DELETE";

const ID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const ROUTES: readonly (readonly [DeveloperMethod, RegExp])[] = [
  ["GET", /^(?:api-keys|webhooks)$/u],
  ["POST", /^(?:api-keys|webhooks)$/u],
  ["POST", new RegExp(`^api-keys/${ID}/rotate$`, "u")],
  ["DELETE", new RegExp(`^(?:api-keys|webhooks)/${ID}$`, "u")],
  ["PATCH", new RegExp(`^webhooks/${ID}$`, "u")],
  ["GET", new RegExp(`^webhooks/${ID}/deliveries$`, "u")],
  ["POST", new RegExp(`^webhooks/${ID}/(?:secret|test|circuit/reset|deliveries/replay)$`, "u")],
  ["POST", new RegExp(`^webhooks/${ID}/deliveries/${ID}/resend$`, "u")],
];

/** The only requests the portal passes on to the service. */
export function isDeveloperRoute(method: DeveloperMethod, path: string) {
  return ROUTES.some(
    ([allowed, pattern]) => allowed === method && pattern.test(path),
  );
}
