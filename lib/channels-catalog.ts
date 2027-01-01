import {
  channelCapabilitiesForProvider,
  type ChannelCapabilities,
} from "../packages/core/src/messaging-contract.ts";
import { SMS_PROVIDER_IDS } from "../packages/core/src/sms.ts";
import type { Hue } from "../app/design-system/kit";
import type { IconName } from "../app/MarketingIcon";
import { channelState } from "./channel-state.ts";
import { CHANNEL_TOKEN, type Conversation } from "./conversations-contract.ts";
import { arabicChannelLabels } from "./i18n/messages/ar/channel-catalog.ts";
import { englishChannelLabels } from "./i18n/messages/en/channel-catalog.ts";
import { createTranslator } from "./i18n/translate.ts";

// The lazy Inbox and Connections views share these labels without growing the shell.
export const channelText = {
  en: createTranslator(englishChannelLabels),
  ar: createTranslator(arabicChannelLabels),
};
type Label = keyof typeof englishChannelLabels;
type Channel =
  Extract<Label, `channels.type.${string}`> extends `channels.type.${infer Id}`
    ? Id
    : never;

export const CAPABILITY_ICONS = {
  text: "message",
  media: "camera",
  templates: "file",
  groups: "people",
  direct: "user",
  interactive: "bolt",
} as const satisfies Record<string, IconName>;
type Capability = keyof typeof CAPABILITY_ICONS;

function indicators(caps: ChannelCapabilities) {
  return (Object.keys(CAPABILITY_ICONS) as Capability[]).filter((key) =>
    key === "interactive" ? caps.flows || caps.choices !== "NONE" : caps[key],
  );
}

function adapter(
  channel: Channel,
  icon: IconName,
  hue: Hue,
  capabilities?: readonly Capability[],
  provider = channel.toLowerCase(),
  nameKey: Label = `channels.type.${channel}`,
) {
  return { channel, icon, hue, provider, nameKey, capabilities };
}

// Providers without published capabilities are previews, never offered as ready.
const webChat = adapter("WEB_CHAT", "globe", "teal", undefined, "webchat");
const sms = adapter("SMS", "phone", "amber");
export const CHANNEL_CATALOG = [
  adapter(
    "WHATSAPP",
    "chat",
    "teal",
    indicators(channelCapabilitiesForProvider("waha")),
    "waha",
    "channels.catalog.entry.whatsappPhone",
  ),
  adapter(
    "WHATSAPP",
    "chat",
    "sky",
    indicators(channelCapabilitiesForProvider("meta")),
    "meta",
    "channels.catalog.entry.whatsappOfficial",
  ),
  adapter("EMAIL", "email", "sky", ["text", "media", "direct"]),
  adapter("TELEGRAM", "send", "sky"),
  adapter("SLACK", "at", "violet"),
  adapter("INSTAGRAM", "camera", "pink"),
  adapter("MESSENGER", "message", "violet"),
  adapter("X", "at", "gray"),
  adapter(
    "TIKTOK",
    "play",
    "pink",
    undefined,
    "tiktok",
    "channels.catalog.entry.tiktokBusiness",
  ),
  webChat,
  sms,
  adapter("CUSTOM_HTTP", "plugin", "lime", ["text", "direct"]),
] as const;

const byProvider = new Map(
  CHANNEL_CATALOG.map((entry) => [entry.provider, entry]),
);
const byChannel = new Map<string, ReturnType<typeof adapter>>();
for (const entry of CHANNEL_CATALOG)
  if (!byChannel.has(entry.channel)) byChannel.set(entry.channel, entry);

// Keep existing catalog rows and saved links while using native channel IDs in filters.
byChannel.set("WEBCHAT", webChat);
byProvider.set("web-chat", webChat);
for (const id of Object.values(SMS_PROVIDER_IDS)) byProvider.set(id, sms);

export type CatalogFilter = "all" | "connected" | "available";
export type CatalogStatus =
  "active" | "configured" | "available" | "comingSoon";

export function summarizeCatalogConnections(
  rows: readonly Record<string, unknown>[],
) {
  const counts = new Map<string, { active: number; configured: number }>();
  for (const row of rows) {
    const key = String(
      row.provider || row.channel_type || row.channel || "",
    ).toLowerCase();
    if (!byProvider.get(key)?.capabilities) continue;
    const state = channelState(row).id;
    if (state === "disconnected" || row.state === "DISCONNECTED") continue;
    const count = counts.get(key) ?? { active: 0, configured: 0 };
    if (
      state === "working" ||
      (row.state === "ACTIVE" && !("provider_state" in row))
    )
      count.active++;
    else count.configured++;
    counts.set(key, count);
  }
  return CHANNEL_CATALOG.map((entry) => {
    const { active = 0, configured = 0 } = counts.get(entry.provider) ?? {};
    const status: CatalogStatus = active
      ? "active"
      : configured
        ? "configured"
        : entry.capabilities
          ? "available"
          : "comingSoon";
    return { ...entry, active, status };
  });
}

export function filterCatalogSummaries(
  rows: ReturnType<typeof summarizeCatalogConnections>,
  filter: CatalogFilter,
) {
  if (filter === "connected") return rows.filter((row) => row.active > 0);
  if (filter === "available") return rows.filter((row) => row.capabilities);
  return rows;
}

export function normalizeChannelType(value: string) {
  if (!CHANNEL_TOKEN.test(value)) return null;
  const token = value.replaceAll("-", "_").toUpperCase();
  return byChannel.get(token)?.channel ?? token;
}

type Source = Pick<
  Conversation,
  "kind" | "channel" | "provider" | "connection_id"
>;
export function resolveConversationChannel(item: Source) {
  const explicit = normalizeChannelType(item.channel ?? "");
  if (explicit) return channelBadgeFor(explicit).channel;
  const provider = byProvider.get(item.provider?.toLowerCase() ?? "");
  if (provider) return provider.channel;
  if (item.kind === "email") return "EMAIL";
  // The legacy list only supplies connection_id for WhatsApp cases.
  if (item.kind === "private" || item.kind === "group" || item.connection_id)
    return "WHATSAPP";
  return "OTHER";
}

const other = adapter("OTHER", "inbox", "gray");
export function channelBadgeFor(channel: string) {
  return byChannel.get(channel) ?? other;
}

export function availableInboxChannels(
  rows: readonly Conversation[],
  selected?: string | null,
  known: readonly Channel[] = [],
) {
  return [
    ...new Set([
      ...CHANNEL_CATALOG.filter((entry) => entry.capabilities).map(
        (entry) => entry.channel,
      ),
      ...known,
      ...rows.map(resolveConversationChannel),
      ...(selected ? [channelBadgeFor(selected).channel] : []),
    ]),
  ];
}
