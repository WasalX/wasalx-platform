import assert from "node:assert/strict";
import test from "node:test";
import { channelState } from "../lib/channel-state.ts";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";

const now = "2026-12-01T10:00:00Z";
const ready = {
  provider: "WAHA",
  state: "WORKING",
  provider_state: "WORKING",
  provider_session_state: "WORKING",
  worker_ready: true,
  last_heartbeat_at: now,
};
const official = {
  ...ready,
  provider: "META",
  provider_state: "AVAILABLE",
  webhook_state: "ACTIVE",
  webhook_admission_opened_at: now,
  last_processed_provider_message_at: now,
  meta_routing_configuration_ready: true,
};

test("each number gets one plain state and at most one next step", () => {
  for (const [row, id, action] of [
    [ready, "working", null],
    [official, "working", null],
    [{ ...ready, worker_ready: false }, "connecting", null],
    [
      { ...official, last_processed_provider_message_at: null },
      "notReady",
      null,
    ],
    [
      {
        ...official,
        meta_routing_configuration_ready: false,
        meta_routing_reason: "CONFIGURATION_REQUIRED",
      },
      "notReady",
      "finish",
    ],
    [
      {
        ...official,
        meta_routing_configuration_ready: false,
        meta_routing_reason: "NEGATIVE_PENDING",
      },
      "notReady",
      null,
    ],
    [{ state: "PROVISIONING" }, "settingUp", null],
    [{ state: "AWAITING_AUTH" }, "notLinked", "finish"],
    [{ state: "CONNECTING" }, "connecting", null],
    [{ state: "DEGRADED" }, "unstable", null],
    [{ state: "ACTION_REQUIRED" }, "needsReconnect", "reconnect"],
    [{ state: "FAILED" }, "failed", "reconnect"],
    [{ state: "PAUSED" }, "paused", null],
    [{ state: "REVOKED" }, "disconnected", null],
    [{ state: "SOMETHING_NEW" }, "unknown", null],
  ]) {
    const state = channelState(row);
    assert.equal(state.id, id, JSON.stringify(row));
    assert.equal(state.action, action, JSON.stringify(row));
    // Only a number that is ready to use reads as success.
    assert.equal(state.tone === "success", id === "working");
    for (const messages of [englishMessages, arabicMessages]) {
      assert.ok(messages[`channels.state.${id}`]);
      if (action) {
        assert.ok(messages[`channels.action.${action}`]);
        assert.match(messages[`channels.action.${action}Named`], /\{name\}/u);
      }
    }
  }
});

test("a rejected duplicate never offers to reconnect", () => {
  assert.equal(channelState({ state: "ACTION_REQUIRED" }, true).action, null);
  assert.equal(channelState({ state: "FAILED" }, true).action, null);
});
