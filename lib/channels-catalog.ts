import {
  catalogChannels,
  channelCapabilitiesForProvider,
  type ChannelCapabilities,
} from "../packages/core/src/messaging-contract.ts";
import { SMS_PROVIDER_IDS } from "../packages/core/src/sms.ts";
import type { Hue } from "../app/design-system/kit";
import type { IconName } from "../app/MarketingIcon";
import type { ReactNode } from "react";
import type { ConnectionCatalogTotal } from "./connection-catalog.ts";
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

// Only public server identities can have counts or setup. The other two
// identifiers are display-only for the preview and historical conversations.
const channels = {
  ...catalogChannels,
  custom_http: "CUSTOM_HTTP",
  other: "OTHER",
} as const;
function adapter(
  provider: keyof typeof channels,
  icon: IconName,
  hue: Hue,
  capabilities?: readonly Capability[],
  label?: Label,
) {
  const channel = channels[provider];
  const nameKey: Label = label ?? `channels.type.${channel}`;
  return { channel, icon, hue, provider, nameKey, capabilities };
}

// Capability icons describe the adapter, never workspace availability.
const webChat = adapter("webchat", "globe", "teal");
const sms = adapter("sms", "phone", "amber");
export const CHANNEL_CATALOG = [
  adapter(
    "waha",
    "chat",
    "teal",
    indicators(channelCapabilitiesForProvider("waha")),
    "channels.catalog.entry.whatsappPhone",
  ),
  adapter(
    "meta",
    "chat",
    "sky",
    indicators(channelCapabilitiesForProvider("meta")),
    "channels.catalog.entry.whatsappOfficial",
  ),
  adapter("email", "email", "sky", ["text", "media", "direct"]),
  adapter("telegram", "send", "sky"),
  adapter("slack", "at", "violet"),
  adapter("instagram", "camera", "pink"),
  adapter("messenger", "message", "violet"),
  adapter("x", "at", "gray"),
  adapter(
    "tiktok",
    "play",
    "pink",
    undefined,
    "channels.catalog.entry.tiktokBusiness",
  ),
  webChat,
  sms,
  adapter("custom_http", "plugin", "lime"),
] as const;

const byProvider = new Map<string, ReturnType<typeof adapter>>(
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
  "active" | "configured" | "available" | "unconfigured" | "preview";

type SetupBinding = {
  workspaceKey: string;
  provider: string;
  revision: string;
};

/** The renderer's binding must still match the current server projection. */
export type ChannelSetup = SetupBinding & {
  authority: (SetupBinding & { authorized: boolean }) | null;
  render: (context: SetupBinding & { onChanged: () => void }) => ReactNode;
};

function matchesAuthority(setup: ChannelSetup) {
  const { authority } = setup;
  return (
    authority?.authorized === true &&
    authority.workspaceKey === setup.workspaceKey &&
    authority.provider === setup.provider &&
    authority.revision === setup.revision &&
    typeof setup.revision === "string" &&
    setup.revision.trim().length > 0 &&
    typeof setup.render === "function"
  );
}

export type CatalogAccess = {
  workspaceKey: string;
  canConfigure: boolean;
  setups?: readonly ChannelSetup[];
};

export function summarizeCatalogConnections(
  totals: readonly ConnectionCatalogTotal[],
  access?: CatalogAccess,
) {
  const counts = new Map<string, { active: number; configured: number }>();
  for (const row of totals) {
    const entry = byProvider.get(row.provider.toLowerCase());
    if (!entry || entry.channel !== normalizeChannelType(row.channel)) continue;
    const count = counts.get(entry.provider) ?? { active: 0, configured: 0 };
    count.active += row.active;
    count.configured += row.configured;
    counts.set(entry.provider, count);
  }

  const authorized = new Map<string, ChannelSetup | null>();
  if (access?.canConfigure && access.workspaceKey.trim()) {
    for (const setup of access.setups ?? []) {
      if (setup.workspaceKey !== access.workspaceKey) continue;
      // Ambiguous or revoked snapshots must never mount an old editor.
      authorized.set(
        setup.provider,
        !authorized.has(setup.provider) && matchesAuthority(setup)
          ? setup
          : null,
      );
    }
  }
  return CHANNEL_CATALOG.map((entry) => {
    const { active = 0, configured = 0 } = counts.get(entry.provider) ?? {};
    const preview = !Object.hasOwn(catalogChannels, entry.provider);
    const setup = preview ? null : authorized.get(entry.provider);
    const status: CatalogStatus = preview
      ? "preview"
      : active
        ? "active"
        : configured
          ? "configured"
          : setup
            ? "available"
            : "unconfigured";
    return { ...entry, active, configured, status, setup };
  });
}

export function filterCatalogSummaries(
  rows: ReturnType<typeof summarizeCatalogConnections>,
  filter: CatalogFilter,
) {
  if (filter === "connected")
    return rows.filter((row) => row.active > 0 && row.status !== "preview");
  if (filter === "available") return rows.filter((row) => row.setup);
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

const other = adapter("other", "inbox", "gray");
export function channelBadgeFor(channel: string) {
  return byChannel.get(channel) ?? other;
}

export function availableInboxChannels(
  rows: readonly Conversation[],
  selected?: string | null,
  known: readonly Channel[] = [],
) {
  return [
    // Legacy conversations expose these kinds even without provider metadata.
    ...new Set<Channel>([
      "WHATSAPP",
      "EMAIL",
      ...known,
      ...rows.map(resolveConversationChannel),
      ...(selected ? [channelBadgeFor(selected).channel] : []),
    ]),
  ];
}
