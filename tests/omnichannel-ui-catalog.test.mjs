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
  legacyConversationFilters,
  parseConversationFilters,
} from "../lib/conversation-list.ts";
import { parseConversation } from "../lib/conversations-contract.ts";
import { arabicChannelLabels as ar } from "../lib/i18n/messages/ar/channel-catalog.ts";
import { arabicMarketingMessages as arMarketing } from "../lib/i18n/messages/ar/marketing.ts";
import { englishChannelLabels as en } from "../lib/i18n/messages/en/channel-catalog.ts";
import { englishMarketingMessages as enMarketing } from "../lib/i18n/messages/en/marketing.ts";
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
    { provider: "email", state: "ACTIVE" },
    { provider: "custom_http", state: "REVOKED" },
    { provider: "telegram", state: "ACTIVE" },
    { provider: "slack", state: "REVOKED" },
  ]);
  const summary = (provider) => {
    const { active, status } = rows.find((row) => row.provider === provider);
    return [active, status];
  };
  assert.deepEqual(summary("waha"), [1, "active"]);
  assert.deepEqual(summary("meta"), [0, "configured"]);
  assert.deepEqual(summary("email"), [1, "active"]);
  assert.deepEqual(summary("custom_http"), [0, "available"]);
  assert.deepEqual(summary("slack"), [0, "comingSoon"]);
  assert.deepEqual(summary("telegram"), [0, "comingSoon"]);
  assert.deepEqual(summary("instagram"), [0, "comingSoon"]);
  assert.deepEqual(
    filterCatalogSummaries(rows, "connected").map((row) => row.provider),
    ["waha", "email"],
  );
  assert.deepEqual(
    filterCatalogSummaries(rows, "available").map((row) => row.provider),
    ["waha", "meta", "email", "custom_http"],
  );
  const empty = summarizeCatalogConnections([]);
  assert.ok(empty.every((row) => row.active === 0));
  assert.deepEqual(filterCatalogSummaries(empty, "connected"), []);
  assert.deepEqual(
    empty
      .filter((row) => row.status === "available")
      .map((row) => row.provider),
    ["waha", "meta", "email", "custom_http"],
  );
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
  const observed = availableInboxChannels([{ kind: "other", channel: "X" }]);
  assert.ok(availableInboxChannels([], "WHATSAPP", observed).includes("X"));
  const unknown = {
    kind: "other",
    channel: "NEW_CHANNEL",
    provider: "meta",
    connection_id: "legacy",
  };
  assert.equal(resolveConversationChannel(unknown), "OTHER");
  assert.deepEqual(filterConversationsByChannel([unknown], "OTHER"), [unknown]);
  assert.equal(
    resolveConversationChannel({ ...unknown, channel: "TELEGRAM" }),
    "TELEGRAM",
  );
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
    channel: "TELEGRAM",
    unassigned: true,
    cursor: "next",
  });
  assert.deepEqual(
    conversationListInput(legacyConversationFilters(telegram), "", 50, "next"),
    {
      view: "all",
      limit: 50,
      unassigned: true,
      cursor: "next",
    },
  );
  assert.equal(
    conversationListInput(
      legacyConversationFilters({ ...telegram, channel: "EMAIL" }),
      "",
      50,
    ).kind,
    "email",
  );
  assert.deepEqual(
    parseConversationFilters("channel-bad!"),
    DEFAULT_CONVERSATION_FILTERS,
  );
  assert.equal(activeFilterCount(DEFAULT_CONVERSATION_FILTERS), 0);
  assert.deepEqual(filterConversationsByChannel(items, null), items);
});

test("preview channels stay gated while matching Inbox rows and shared filters", () => {
  const rows = summarizeCatalogConnections([
    { provider: "x", state: "ACTIVE" },
    { channel_type: "TIKTOK", state: "PROVISIONING" },
    { provider: "SLACK", state: "ACTIVE" },
    { channel_type: "TELEGRAM", state: "ACTIVE" },
    { provider: "web-chat", state: "ACTIVE" },
    { provider: "webchat", state: "ACTIVE" },
    { provider: "sms", state: "ACTIVE" },
    { provider: "twilio-sms", state: "ACTIVE" },
  ]);
  const items = [
    { kind: "other", channel: "X" },
    { kind: "other", provider: "tiktok" },
    { kind: "other", provider: "slack" },
    { kind: "other", channel: "TELEGRAM" },
    { kind: "other", provider: "web-chat" },
    { kind: "other", provider: "twilio-sms" },
  ];
  for (const [provider, channel, icon, match] of [
    ["x", "X", "at", items[0]],
    ["tiktok", "TIKTOK", "play", items[1]],
    ["slack", "SLACK", "at", items[2]],
    ["telegram", "TELEGRAM", "send", items[3]],
    ["webchat", "WEB_CHAT", "globe", items[4]],
    ["sms", "SMS", "phone", items[5]],
  ]) {
    const entry = rows.find((row) => row.provider === provider);
    assert.ok(entry, provider);
    assert.equal(entry.channel, channel);
    assert.equal(entry.capabilities, undefined);
    assert.equal(entry.status, "comingSoon");
    assert.equal(entry.active, 0);
    for (const filter of ["connected", "available"])
      assert.ok(!filterCatalogSummaries(rows, filter).includes(entry));
    assert.equal(channelBadgeFor(channel).icon, icon);
    assert.equal(resolveConversationChannel({ provider }), channel);
    assert.equal(resolveConversationChannel({ channel }), channel);
    assert.ok(!availableInboxChannels([]).includes(channel));
    assert.ok(availableInboxChannels(items).includes(channel));
    assert.ok(availableInboxChannels([], channel).includes(channel));
    const filters = parseConversationFilters(`channel-${provider}`);
    assert.equal(filters.channel, channel);
    assert.equal(conversationListInput(filters, "", 50).channel, channel);
    assert.equal(formatConversationFilters(filters), `channel-${channel}`);
    assert.deepEqual(filterConversationsByChannel(items, filters.channel), [
      match,
    ]);
  }
  for (const provider of ["x", "tiktok", "slack"]) {
    const key = `channels.type.${provider.toUpperCase()}`;
    assert.equal(en[key], enMarketing[`marketing.channels.${provider}`]);
    assert.equal(ar[key], arMarketing[`marketing.channels.${provider}`]);
  }
  assert.equal(en["channels.type.TELEGRAM"], "Telegram");
  assert.equal(ar["channels.type.TELEGRAM"], "تيليجرام");
  const { nameKey } = channelBadgeFor("TIKTOK");
  assert.equal(en[nameKey], "TikTok Business Messaging");
  assert.equal(ar[nameKey], "مراسلات تيك توك للأعمال");
});

test("native and historical web chat and SMS identities share one Inbox filter per channel", () => {
  const web = [
    { channel: "WEB_CHAT", provider: "twilio-sms" },
    { channel: "web-chat" },
    { channel: "WEBCHAT" },
    { provider: "webchat" },
    { provider: "web-chat", connection_id: "legacy" },
  ];
  const sms = [
    { channel: "SMS", provider: "web-chat" },
    { provider: "sms" },
    { provider: "twilio-sms", connection_id: "legacy" },
    { provider: "VONAGE-SMS" },
    { provider: "unifonic-sms" },
  ];
  const other = [
    { channel: "UNKNOWN", provider: "web-chat" },
    { provider: "unknown-sms", kind: "other" },
  ];
  const items = [...web, ...sms, ...other];
  assert.deepEqual(filterConversationsByChannel(items, "OTHER"), other);
  assert.deepEqual(availableInboxChannels(items, "WEBCHAT"), [
    ...availableInboxChannels([]),
    "WEB_CHAT",
    "SMS",
    "OTHER",
  ]);
  for (const [channel, matches, english, arabic] of [
    ["WEB_CHAT", web, "Web Chat", "المحادثة الفورية"],
    ["SMS", sms, "SMS", "الرسائل النصية"],
  ]) {
    assert.deepEqual(filterConversationsByChannel(items, channel), matches);
    const entries = CHANNEL_CATALOG.filter((row) => row.channel === channel);
    assert.equal(entries.length, 1);
    assert.equal(en[entries[0].nameKey], english);
    assert.equal(ar[entries[0].nameKey], arabic);
  }
  assert.equal(channelBadgeFor("WEBCHAT"), channelBadgeFor("WEB_CHAT"));
  for (const token of ["WEBCHAT", "webchat", "web-chat", "WEB_CHAT"]) {
    const filters = parseConversationFilters(`channel-${token}.closed`);
    assert.equal(filters.channel, "WEB_CHAT");
    assert.equal(conversationListInput(filters, "", 50).channel, "WEB_CHAT");
    assert.equal(formatConversationFilters(filters), "channel-WEB_CHAT.closed");
  }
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
