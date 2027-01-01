import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CHANNEL_CATALOG,
  channelText,
  CAPABILITY_ICONS,
  availableInboxChannels,
  channelBadgeFor,
  filterCatalogSummaries,
  resolveConversationChannel,
  summarizeCatalogConnections,
} from "../lib/channels-catalog.ts";
import {
  DEFAULT_CONVERSATION_FILTERS,
  activeFilterCount,
  conversationFromTicket,
  conversationListInput,
  filterConversationsByChannel,
  formatConversationFilters,
  parseConversationFilters,
} from "../lib/conversation-list.ts";
import { parseConversation } from "../lib/conversations-contract.ts";
import { arabicChannelLabels as ar } from "../lib/i18n/messages/ar/channel-catalog.ts";
import { englishChannelLabels as en } from "../lib/i18n/messages/en/channel-catalog.ts";
import { ChannelTypeSchema } from "../packages/core/src/messaging-contract.ts";

test("catalog projects provider capabilities and tenant connection readiness", () => {
  const catalog = new Map(
    CHANNEL_CATALOG.map((entry) => [entry.provider, entry]),
  );
  assert.equal(catalog.size, CHANNEL_CATALOG.length);
  for (const provider of [
    "waha",
    "meta",
    "email",
    "telegram",
    "slack",
    "instagram",
    "messenger",
    "webchat",
    "sms",
    "custom_http",
  ])
    assert.ok(catalog.has(provider));
  assert.deepEqual(
    catalog.get("meta").capabilities,
    Object.keys(CAPABILITY_ICONS),
  );
  assert.deepEqual(catalog.get("waha").capabilities, [
    "text",
    "media",
    "groups",
    "direct",
    "interactive",
  ]);
  assert.deepEqual(catalog.get("email").capabilities, [
    "text",
    "media",
    "direct",
  ]);

  const ready = {
    provider: "WAHA",
    state: "WORKING",
    provider_state: "WORKING",
    provider_session_state: "WORKING",
    worker_ready: true,
    last_heartbeat_at: "2026-12-01T09:00:00.000Z",
  };
  const rows = summarizeCatalogConnections([
    ready,
    { ...ready, worker_ready: false },
    { ...ready, provider: "META" },
    { provider: "telegram", state: "ACTIVE" },
    { provider: "slack", state: "REVOKED" },
  ]);
  const summary = (provider) => {
    const { active, status } = rows.find((row) => row.provider === provider);
    return [active, status];
  };
  assert.deepEqual(summary("waha"), [1, "active"]);
  assert.deepEqual(summary("meta"), [0, "configured"]);
  assert.deepEqual(summary("slack"), [0, "available"]);
  assert.deepEqual(summary("instagram"), [0, "comingSoon"]);
  assert.deepEqual(
    filterCatalogSummaries(rows, "connected").map((row) => row.provider),
    ["waha", "telegram"],
  );
  assert.ok(
    filterCatalogSummaries(rows, "available").every(
      (row) => row.status !== "comingSoon",
    ),
  );
  assert.ok(summarizeCatalogConnections([]).every((row) => row.active === 0));
});

test("legacy and explicit channel metadata drive both badges and filters", () => {
  const rows = [
    [{ kind: "private" }, "WHATSAPP", "chat"],
    [{ kind: "group" }, "WHATSAPP", "chat"],
    [{ kind: "email" }, "EMAIL", "email"],
    [{ kind: "other" }, "OTHER", "inbox"],
    [{ kind: "other", channel: "telegram" }, "TELEGRAM", "send"],
    [{ kind: "other", provider: "slack" }, "SLACK", "at"],
    [{ kind: "other", channel: "custom-http" }, "CUSTOM_HTTP", "plugin"],
  ];
  const items = rows.map(([item]) => item);
  for (const [item, channel, icon] of rows) {
    assert.equal(resolveConversationChannel(item), channel);
    assert.equal(channelBadgeFor(channel).icon, icon);
    assert.ok(availableInboxChannels(items).includes(channel));
  }
  const telegram = parseConversationFilters("channel-telegram.unassigned");
  assert.equal(activeFilterCount(telegram), 2);
  assert.equal(
    formatConversationFilters(telegram),
    "channel-TELEGRAM.unassigned",
  );
  assert.deepEqual(filterConversationsByChannel(items, telegram.channel), [
    items[4],
  ]);
  assert.deepEqual(
    filterConversationsByChannel(items, "WHATSAPP"),
    items.slice(0, 2),
  );
  assert.deepEqual(conversationListInput(telegram, "", 50, "next"), {
    view: "all",
    limit: 50,
    unassigned: true,
    cursor: "next",
  });
  assert.equal(
    conversationListInput({ ...telegram, channel: "EMAIL" }, "", 50).kind,
    "email",
  );
  assert.deepEqual(
    parseConversationFilters("channel-bad!"),
    DEFAULT_CONVERSATION_FILTERS,
  );
  assert.equal(activeFilterCount(DEFAULT_CONVERSATION_FILTERS), 0);
  assert.deepEqual(filterConversationsByChannel(items, null), items);
});

test("channel metadata is optional and rejects malformed identifiers", () => {
  const legacy = conversationFromTicket({
    id: "42",
    number: "1042",
    title: "Synthetic",
    updated_at: "2026-12-01T09:00:00.000Z",
    state: "open",
    closed: false,
    team: "Support",
    team_id: "2",
    owner: null,
    owner_id: "1",
    channel: "email",
  });
  assert.equal(parseConversation(legacy).kind, "email");
  assert.equal(
    parseConversation({ ...legacy, channel: "SLACK" }).channel,
    "SLACK",
  );
  for (const bad of [
    { channel: "" },
    { channel: 123 },
    { channel: "bad ch" },
    { provider: "a".repeat(65) },
  ])
    assert.throws(
      () => parseConversation({ ...legacy, ...bad }),
      /Invalid conversation list/u,
    );
});

test("catalog identifiers have bilingual labels and logical styles", async () => {
  assert.deepEqual(Object.keys(ar).sort(), Object.keys(en).sort());
  for (const [locale, labels] of [
    ["en", en],
    ["ar", ar],
  ]) {
    for (const [key, value] of Object.entries(labels)) {
      assert.equal(channelText[locale](key), value);
      assert.deepEqual(value.match(/{\w+}/g), en[key].match(/{\w+}/g));
    }
  }
  for (const { channel, nameKey } of CHANNEL_CATALOG) {
    assert.equal(ChannelTypeSchema.parse(channel), channel);
    assert.ok(en[nameKey] && ar[`channels.type.${channel}`]);
  }
  for (const key of Object.keys(CAPABILITY_ICONS))
    assert.ok(en[`channels.catalog.capability.${key}`]);
  for (const path of [
    "channels/ChannelsCatalog",
    "conversation/ConversationList",
  ]) {
    const css = await readFile(
      new URL(`../app/${path}.module.css`, import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(
      css,
      /\b(?:margin|padding|border)-(?:left|right)\s*:|\btext-align\s*:\s*(?:left|right)\b/iu,
    );
  }
});
