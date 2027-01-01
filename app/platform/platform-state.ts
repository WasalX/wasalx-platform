import type { englishPlatformMessages } from "../../lib/i18n/messages/en/platform.ts";

type StateKey = Extract<
  keyof typeof englishPlatformMessages,
  `platform.states.${string}`
>;
type State = StateKey extends `platform.states.${infer Name}` ? Name : never;
type Tone = "success" | "warning" | "danger" | "neutral";

// Match whole states only. An unfamiliar value such as NOT_ACTIVE must never get a check mark.
const tones = {
  action_required: "warning",
  active: "success",
  approved: "success",
  cancelled: "neutral",
  complete: "success",
  degraded: "warning",
  denied: "danger",
  disabled: "neutral",
  draining: "neutral",
  expired: "neutral",
  failed: "danger",
  failed_retryable: "danger",
  healthy: "success",
  operational: "success",
  revoked: "danger",
  suspended: "neutral",
  unhealthy: "danger",
  working: "success",
} as const satisfies Partial<Record<State, Tone>>;

const otherLabels = new Set<string>([
  "active_group_hours",
  "awaiting_auth",
  "canary",
  "connected_number_hours",
  "database",
  "day",
  "defaults",
  "deleting",
  "full",
  "health",
  "identity",
  "inbound_messages",
  "media_bytes",
  "month",
  "oidc",
  "outbound_messages",
  "package",
  "pending",
  "provisioning",
  "queued",
  "resume_pending",
  "resume_prepare",
  "resume_publish",
  "resuming",
  "running",
  "search",
  "secrets",
  "stable",
  "stale",
  "storage",
  "suspend_pending",
  "suspending",
  "unknown",
  "waha_capacity_unit_hours",
  "waha_session_hours",
  "zammad",
  "zammad_cpu_core_hours",
  "zammad_memory_gib_hours",
  "zammad_storage_gib_hours",
] satisfies State[]);

export function platformState(value: string) {
  const name = value.toLowerCase();
  if (Object.hasOwn(tones, name)) {
    const state = name as keyof typeof tones;
    return { key: `platform.states.${state}` as const, tone: tones[state] };
  }
  // Meter labels also accept the dotted or dashed spelling of a catalogue key.
  const label = name.replace(/[^a-z0-9]+/gu, "_").replace(/^_|_$/gu, "");
  const key = otherLabels.has(label)
    ? (`platform.states.${label}` as StateKey)
    : undefined;
  // NEEDS_ATTENTION has a workspace-specific label supplied by the caller.
  return { key, tone: name === "needs_attention" ? "danger" : "warning" };
}
