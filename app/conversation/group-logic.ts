import type { MessageDeliveryState } from "../../lib/conversations-contract";
import { formatNumber } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales";
import type {
  GroupDeliveryState,
  GroupMessage,
  GroupNote,
  GroupParticipant,
  GroupTicket,
} from "./group-types";

const MENTION_TOKEN = /^[0-9]{1,24}$/u;

// Gateway derives this numeric token from normalized phone or participant JID localpart.
export function groupMentionAppears(text: string, token: string) {
  return (
    /^[0-9]{1,24}$/u.test(token) &&
    new RegExp(`(^|[^0-9])@${token}(?![0-9])`, "u").test(text)
  );
}

/** The mention that is being typed at the caret, or null. */
export function mentionAtCaret(text: string, caret: number) {
  const match = /(?:^|[\s(])@([^\s@]{0,40})$/u.exec(text.slice(0, caret));
  return match
    ? { start: caret - match[1]!.length - 1, query: match[1]! }
    : null;
}

export const mentionUsable = (
  person: GroupParticipant,
  chosen: readonly GroupParticipant[],
  textLength: number,
) =>
  MENTION_TOKEN.test(person.mention_token) &&
  chosen.length < 20 &&
  textLength + person.mention_token.length + 3 <= 4096 &&
  !chosen.some((item) => item.id === person.id);

export type ThreadItem = (
  { message: GroupMessage; note: null } | { message: null; note: GroupNote }
) & {
  /** Set on the first item of each calendar day in the reader's zone. */
  day: string | null;
  isNew: boolean;
  showAuthor: boolean;
};

const author = (message: GroupMessage) =>
  `${message.from_me ? "team" : "customer"}:${message.sender_phone ?? ""}:${message.participant_name ?? ""}`;

/**
 * Oldest first, with one name for each run of messages and a divider for each day.
 * Each note stands after the messages that came before it.
 */
export function threadItems(
  newestFirst: readonly GroupMessage[],
  newFrom: string | null,
  dayOf: (instant: string) => string,
  notes: readonly GroupNote[] = [],
): ThreadItem[] {
  let previous: string | null = null;
  let day: string | null = null;
  const items: ThreadItem[] = [];
  const add = (
    entry: Pick<ThreadItem, "message" | "note">,
    at: string,
    by: string,
    isNew: boolean,
  ) => {
    const current = dayOf(at);
    const newDay = current !== day;
    items.push({
      ...entry,
      day: newDay ? current : null,
      isNew,
      showAuthor: newDay || isNew || previous !== by,
    } as ThreadItem);
    previous = by;
    day = current;
  };
  const waiting = [...notes].reverse();
  const addNotes = (before: number) => {
    while (waiting[0] && Date.parse(waiting[0].created_at) < before) {
      const note = waiting.shift()!;
      add(
        { message: null, note },
        note.created_at,
        `note:${note.author}`,
        false,
      );
    }
  };
  for (const message of [...newestFirst].reverse()) {
    addNotes(Date.parse(message.provider_timestamp));
    add(
      { message, note: null },
      message.provider_timestamp,
      author(message),
      message.id === newFrom,
    );
  }
  addNotes(Infinity);
  return items;
}

/** Newest first, each note once. */
export function joinNotes(
  shown: readonly GroupNote[],
  more: readonly GroupNote[],
) {
  const byId = new Map([...shown, ...more].map((note) => [note.id, note]));
  return [...byId.values()].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  );
}

/** The first of the last `unread` customer messages, or null when it is not loaded. */
export function firstUnread(
  newestFirst: readonly GroupMessage[],
  unread: number,
) {
  if (unread < 1) return null;
  return newestFirst.filter((item) => !item.from_me)[unread - 1]?.id ?? null;
}

export function bubbleDelivery(
  state: GroupDeliveryState | null,
): MessageDeliveryState | null {
  switch (state) {
    case null:
      return null;
    case "SENT":
    case "DELIVERED":
    case "READ":
      return state;
    case "FAILED_TERMINAL":
      return "FAILED";
    case "OUTCOME_UNKNOWN":
      return "UNKNOWN";
    // A paused or repeated delivery is still waiting; the text below says why.
    default:
      return "QUEUED";
  }
}

/** Replaces the numeric tokens of WhatsApp mentions with the names that are known here. */
export function mentionParts(
  text: string,
  people: readonly GroupParticipant[],
): (string | GroupParticipant)[] {
  const byToken = new Map(people.map((item) => [item.mention_token, item]));
  const parts: (string | GroupParticipant)[] = [];
  let from = 0;
  for (const match of text.matchAll(/(?<![0-9])@([0-9]{1,24})(?![0-9])/gu)) {
    const person = byToken.get(match[1]!);
    if (!person) continue;
    if (match.index > from) parts.push(text.slice(from, match.index));
    parts.push(person);
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

const CASE_NUMBER = /^#?([1-9][0-9]{0,15})$/u;

// Arabic keyboards type Arabic digits; case numbers are stored in Latin ones.
const latinDigits = (value: string) =>
  value.replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.codePointAt(0)! & 0xf));

export function matchingCases(cases: readonly GroupTicket[], query: string) {
  const wanted = latinDigits(query)
    .trim()
    .replace(/^#/u, "")
    .toLocaleLowerCase();
  const matches = wanted
    ? cases.filter(
        (item) =>
          item.ticket_number.includes(wanted) ||
          latinDigits(item.title).toLocaleLowerCase().includes(wanted),
      )
    : [...cases];
  return matches.sort(
    (a, b) =>
      Number(b.state_category === "OPEN") - Number(a.state_category === "OPEN"),
  );
}

/** A full case number that is not in the group yet can still be used. */
export function otherCaseNumber(cases: readonly GroupTicket[], query: string) {
  const number = CASE_NUMBER.exec(latinDigits(query).trim())?.[1] ?? null;
  return number && !cases.some((item) => item.ticket_number === number)
    ? number
    : null;
}

export function recordingTime(seconds: number, locale: Locale) {
  return `${formatNumber(Math.floor(seconds / 60), locale)}:${formatNumber(
    seconds % 60,
    locale,
    { minimumIntegerDigits: 2 },
  )}`;
}
