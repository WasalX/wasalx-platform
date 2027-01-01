import {
  channelBadgeFor,
  normalizeChannelType,
  resolveConversationChannel,
} from "./channels-catalog.ts";
import {
  parseConversation,
  parseConversationPage,
  type Conversation,
  type ConversationListInput,
  type ConversationPage,
  type ConversationView,
} from "./conversations-contract.ts";
import {
  statusOf,
  type InboxTicket,
  type InboxPage,
} from "./inbox-contract.ts";
import type { WorkspaceExecutor } from "../app/settings/workspace-executor";

export type ConversationFilters = {
  view: ConversationView;
  kind: NonNullable<ConversationListInput["kind"]> | null;
  channel: string | null;
  closed: boolean;
  unassigned: boolean;
  team: string | null;
  number: string | null;
  tag: string | null;
};

export const DEFAULT_CONVERSATION_FILTERS: ConversationFilters = {
  view: "all",
  kind: null,
  channel: null,
  closed: false,
  unassigned: false,
  team: null,
  number: null,
  tag: null,
};
const NOBODY = "1";
export const CONVERSATION_QUERY_LENGTH = 160;
/** A customer who waits this long stands out. */
export const LONG_WAIT_MINUTES = 15;

const VIEWS = ["waiting", "mine"] as const;
const KINDS = ["private", "group", "email"] as const;
const TEAM = /^[1-9][0-9]{0,15}$/u;
const CONNECTION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const TAG = /^[^\p{Cc}]{1,160}$/u;

/** One address value holds every filter, for example `filter=mine.closed.team-2`.
 * `filter=closed` keeps its old meaning; unknown parts are ignored. The tag stands last because it is free text. */
export function parseConversationFilters(
  value: string | null,
): ConversationFilters {
  const filters = { ...DEFAULT_CONVERSATION_FILTERS };
  const [, list = "", tag] =
    /^([^]*?)(?:(?:^|\.)tag-([^]*))?$/u.exec(value ?? "") ?? [];
  for (const part of list.split(".")) {
    if (VIEWS.includes(part as "mine")) filters.view = part as "mine";
    else if (KINDS.includes(part as "group")) filters.kind = part as "group";
    else if (part === "closed") filters.closed = true;
    else if (part === "unassigned") filters.unassigned = true;
    else if (part.startsWith("team-") && TEAM.test(part.slice(5)))
      filters.team = part.slice(5);
    else if (part.startsWith("number-") && CONNECTION.test(part.slice(7)))
      filters.number = part.slice(7).toLowerCase();
    else if (part.startsWith("channel-")) {
      const channel = normalizeChannelType(part.slice(8));
      if (channel && channelBadgeFor(channel).channel === channel)
        filters.channel = channel;
    }
  }
  if (tag?.trim() && TAG.test(tag)) filters.tag = tag.trim();
  return filters;
}

/** null for the default list, which stays out of the address. */
export function formatConversationFilters(
  filters: ConversationFilters,
): string | null {
  return (
    [
      filters.view === "all" ? null : filters.view,
      filters.kind,
      filters.channel ? `channel-${filters.channel}` : null,
      filters.closed ? "closed" : null,
      filters.unassigned ? "unassigned" : null,
      filters.team ? `team-${filters.team}` : null,
      filters.number ? `number-${filters.number}` : null,
      filters.tag ? `tag-${filters.tag}` : null,
    ]
      .filter(Boolean)
      .join(".") || null
  );
}

/** Filters behind the filter button; the view has its own control. */
export function activeFilterCount(filters: ConversationFilters): number {
  return [
    filters.kind,
    filters.channel,
    filters.closed,
    filters.unassigned,
    filters.team,
    filters.number,
    filters.tag,
  ].filter(Boolean).length;
}

export function filterConversationsByChannel(
  items: readonly Conversation[],
  channel: string | null,
) {
  return channel
    ? items.filter((item) => resolveConversationChannel(item) === channel)
    : items;
}

// The legacy server rejects unknown keys. Only email maps to one server kind.
export function legacyConversationFilters(
  filters: ConversationFilters,
): ConversationFilters {
  return {
    ...filters,
    channel: null,
    kind: filters.kind ?? (filters.channel === "EMAIL" ? "email" : null),
  };
}

export function conversationListInput(
  filters: ConversationFilters,
  query: string,
  limit: number,
  cursor?: string,
): ConversationListInput {
  const { kind, channel } = filters;
  // OTHER groups unknown and missing metadata. It is not a server channel.
  const concrete =
    channel &&
    channel !== "OTHER" &&
    channelBadgeFor(channel).channel === channel;
  // Pasted text can hold tabs or line breaks, which the search refuses.
  const search = query.replace(/\p{Cc}+/gu, " ").trim();
  return {
    view: filters.view,
    limit,
    ...(kind ? { kind } : {}),
    ...(concrete ? { channel } : {}),
    ...(filters.closed ? { closed: true } : {}),
    ...(filters.unassigned ? { unassigned: true } : {}),
    ...(filters.team ? { team_id: filters.team } : {}),
    ...(filters.number ? { connection_id: filters.number } : {}),
    ...(filters.tag ? { tag: filters.tag } : {}),
    ...(search ? { query: search } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export type ConversationListMode = "current" | "legacy" | "basic";

/** A cursor must be continued with the same operation and filters that issued it. */
export async function fetchConversationPage(
  execute: WorkspaceExecutor,
  filters: ConversationFilters,
  query: string,
  limit: number,
  cursor: string | null,
  mode: ConversationListMode,
  signal?: AbortSignal,
): Promise<{
  items: Conversation[];
  next_cursor: string | null;
  counts: ConversationPage["counts"] | null;
  mode: ConversationListMode;
}> {
  const input = conversationListInput(
    mode === "legacy" ? legacyConversationFilters(filters) : filters,
    query,
    limit,
    cursor ?? undefined,
  );
  if (mode !== "basic") {
    try {
      const page = parseConversationPage(
        await execute<unknown>("CONVERSATION_LIST", input, signal),
      );
      // Never present broad totals for a local filter or an ignored channel key.
      const scoped =
        !filters.channel ||
        (input.channel &&
          page.items.every((item) => item.channel === input.channel));
      return { ...page, mode, counts: scoped ? page.counts : null };
    } catch (failure) {
      const status = statusOf(failure);
      if (cursor || signal?.aborted || !conversationListUnsupported(status))
        throw failure;
      // Older add-ons reject the new key. Keep their shared list before falling back to cases.
      if (input.channel && (status === 400 || status === 422))
        return fetchConversationPage(
          execute,
          filters,
          query,
          limit,
          null,
          "legacy",
          signal,
        );
    }
  }
  const page = await execute<InboxPage<InboxTicket>>(
    "LIST",
    {
      limit,
      ...(input.query ? { query: input.query } : {}),
      state: filters.closed ? "closed" : "open",
      ...(cursor ? { before: cursor } : {}),
    },
    signal,
  );
  if (page.next_cursor !== null && typeof page.next_cursor !== "string")
    throw new Error("Invalid case cursor");
  return {
    items: page.items.map((ticket) =>
      parseConversation(conversationFromTicket(ticket)),
    ),
    next_cursor: page.next_cursor,
    counts: null,
    mode: "basic",
  };
}

/** A server without CONVERSATION_LIST still lists cases. Only what that answer proves is shown. */
export function conversationFromTicket(ticket: InboxTicket): Conversation {
  // The help desk names its "nobody" account "-", which is not a person.
  const owned = Boolean(ticket.owner) && ticket.owner_id !== NOBODY;
  return {
    kind:
      ticket.channel === "whatsapp"
        ? "private"
        : ticket.channel === "email"
          ? "email"
          : "other",
    id: ticket.id,
    ticket_number: ticket.number,
    title: ticket.title,
    name: ticket.customer || ticket.title,
    preview: null,
    last_sender: null,
    last_at: ticket.updated_at,
    waiting_since: null,
    unread: 0,
    state: ticket.state,
    closed: ticket.closed,
    team: ticket.team,
    team_id: ticket.team_id,
    owner: owned ? ticket.owner : null,
    owner_id: owned ? ticket.owner_id : null,
    mine: false,
    bot: false,
    tags: [],
    connection_id: null,
    connection_name: null,
    delivery_failed: false,
  };
}

/** The open case left the list, for example after a reply or a close: it stays
 * where it was with its current case state and without its old waiting marks. */
export function openConversationRow(
  ticket: InboxTicket,
  before: Conversation | undefined,
): Conversation {
  const current = conversationFromTicket(ticket);
  return before
    ? {
        ...before,
        title: current.title,
        state: current.state,
        closed: current.closed,
        team: current.team,
        team_id: current.team_id,
        owner: current.owner,
        owner_id: current.owner_id,
        mine: before.mine && before.owner_id === current.owner_id,
        waiting_since: null,
        unread: 0,
        bot: before.bot && !current.closed,
      }
    : current;
}

export const conversationKey = (item: Pick<Conversation, "kind" | "id">) =>
  item.kind === "group" ? `group:${item.id}` : `case:${item.id}`;

/** Unchanged rows keep their identity, so a refresh draws only what changed.
 * Rows keep the order of the server. A conversation that a later page lists again
 * moved while the pages were read, for example to the end of the waiting list, so its last place counts. */
export function reconcileConversations(
  before: readonly Conversation[],
  next: readonly Conversation[],
): Conversation[] {
  const known = new Map(before.map((item) => [conversationKey(item), item]));
  const last = new Map(
    next.map((item, index) => [conversationKey(item), index]),
  );
  return next.flatMap((item, index) => {
    const key = conversationKey(item);
    if (last.get(key) !== index) return [];
    const old = known.get(key);
    return [old && JSON.stringify(old) === JSON.stringify(item) ? old : item];
  });
}

export type Wait = {
  value: number;
  unit: "minute" | "hour" | "day";
  long: boolean;
};
export function waitFor(since: string, now: number): Wait {
  const minutes = Math.max(1, Math.floor((now - Date.parse(since)) / 60_000));
  const long = minutes >= LONG_WAIT_MINUTES;
  if (minutes < 60) return { value: minutes, unit: "minute", long };
  if (minutes < 1_440)
    return { value: Math.floor(minutes / 60), unit: "hour", long };
  return { value: Math.floor(minutes / 1_440), unit: "day", long };
}

/** Statuses that say this server does not know CONVERSATION_LIST. */
export function conversationListUnsupported(status: unknown): boolean {
  return [400, 404, 405, 409, 422, 501].includes(Number(status));
}
