import {
  connectionDisplayState,
  connectionIsReady,
} from "./connection-readiness.ts";

export type ChannelTone = "success" | "warning" | "danger" | "neutral";
export type ChannelState = {
  /** The last part of its `channels.state.` message key, and its filter value. */
  id: string;
  tone: ChannelTone;
  /** The one step that puts the number right. It opens the number and changes nothing by itself. */
  action: "finish" | "reconnect" | null;
};

const states: Record<string, ChannelState> = {
  PROVISIONING: { id: "settingUp", tone: "neutral", action: null },
  AWAITING_AUTH: { id: "notLinked", tone: "warning", action: "finish" },
  CONNECTING: { id: "connecting", tone: "warning", action: null },
  WORKING: { id: "working", tone: "success", action: null },
  DEGRADED: { id: "unstable", tone: "warning", action: null },
  ACTION_REQUIRED: {
    id: "needsReconnect",
    tone: "danger",
    action: "reconnect",
  },
  FAILED: { id: "failed", tone: "danger", action: "reconnect" },
  PAUSED: { id: "paused", tone: "neutral", action: null },
  REVOKED: { id: "disconnected", tone: "neutral", action: null },
};

/** What a number's row says, from the same readiness rules as its details. */
export function channelState(
  row: Record<string, unknown>,
  duplicate = false,
): ChannelState {
  const display = connectionDisplayState(row);
  if (display === "WORKING" && !connectionIsReady(row))
    return {
      id: "notReady",
      tone: "warning",
      action:
        String(row.provider).toUpperCase() === "META" &&
        row.meta_routing_configuration_ready !== true &&
        row.meta_routing_reason === "CONFIGURATION_REQUIRED"
          ? "finish"
          : null,
    };
  const state = states[display] ?? {
    id: "unknown",
    tone: "warning",
    action: null,
  };
  // A rejected duplicate cannot be reconnected: the other number already works.
  return duplicate ? { ...state, action: null } : state;
}
