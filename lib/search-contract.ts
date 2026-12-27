import type { ConversationKind } from "./conversations-contract";

export const SEARCH_TYPES = ["conversations", "cases", "files"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];
export const SEARCH_DAYS = [7, 30, 90, 365] as const;
export type SearchDays = (typeof SEARCH_DAYS)[number];
export const SEARCH_MINIMUM = 2;
export const SEARCH_LIMIT = 100;

export type SearchInput = {
  query: string;
  type?: SearchType;
  team_id?: string;
  tag?: string;
  days?: SearchDays;
  limit?: number;
};
/** The chat or case a result opens. */
type SearchTarget = {
  id: string;
  ticket_number: string | null;
  /** The matching message of a group chat. */
  message_id: string | null;
};
export type FoundConversation = SearchTarget & {
  kind: ConversationKind;
  name: string;
  text: string | null;
  at: string;
};
export type FoundCase = {
  ticket_number: string;
  title: string;
  team: string;
  state: string;
  closed: boolean;
};
export type FoundFile = SearchTarget & {
  kind: "case" | "group";
  filename: string;
  /** Whose conversation holds the file. */
  name: string;
  at: string;
};
export type SearchResults = {
  conversations: FoundConversation[];
  cases: FoundCase[];
  files: FoundFile[];
  more: Record<SearchType, boolean>;
};

type Row = Record<string, unknown>;
const text = (value: unknown): value is string => typeof value === "string";
const optional = (value: unknown) => value === null || text(value);
const instant = (value: unknown) =>
  text(value) && !Number.isNaN(Date.parse(value));
const target = (row: Row) =>
  text(row.id) &&
  text(row.name) &&
  instant(row.at) &&
  optional(row.message_id) &&
  (row.kind === "group"
    ? row.ticket_number === null
    : text(row.ticket_number) && /^[0-9]{1,32}$/u.test(row.ticket_number));

function rows<T>(value: unknown, valid: (row: Row) => boolean): T[] {
  if (
    !Array.isArray(value) ||
    !value.every((row) => row && typeof row === "object" && valid(row as Row))
  )
    throw new Error("Invalid search results");
  return value as T[];
}

export function parseSearchResults(value: unknown): SearchResults {
  const page = (value ?? {}) as Row;
  const more = (page.more ?? {}) as Row;
  if (!SEARCH_TYPES.every((type) => typeof more[type] === "boolean"))
    throw new Error("Invalid search results");
  return {
    conversations: rows<FoundConversation>(
      page.conversations,
      (row) =>
        target(row) &&
        text(row.kind) &&
        ["private", "group", "email", "other"].includes(row.kind) &&
        optional(row.text),
    ),
    cases: rows<FoundCase>(
      page.cases,
      (row) =>
        text(row.ticket_number) &&
        /^[0-9]{1,32}$/u.test(row.ticket_number) &&
        text(row.title) &&
        text(row.team) &&
        text(row.state) &&
        typeof row.closed === "boolean",
    ),
    files: rows<FoundFile>(
      page.files,
      (row) =>
        target(row) &&
        (row.kind === "case" || row.kind === "group") &&
        text(row.filename),
    ),
    more: more as SearchResults["more"],
  };
}

/** Splits text at every match, so the page can mark the searched words. */
export function markMatches(value: string, query: string) {
  const words = query.trim();
  if (!words) return [{ text: value, match: false }];
  const pattern = new RegExp(
    `(${words.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")})`,
    "giu",
  );
  return value
    .split(pattern)
    .map((part, index) => ({ text: part, match: index % 2 === 1 }))
    .filter((part) => part.text);
}
