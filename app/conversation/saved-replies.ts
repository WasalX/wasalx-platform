import type { SavedReplyRow } from "../../lib/saved-replies-contract";

export type SavedReplyValues = {
  customer: string;
  agent: string;
  case: string;
};

/** One pass, so a name that looks like a placeholder is never filled again.
 * An unknown value is left out with the space before it: the customer never sees "{agent}". */
export function fillSavedReply(body: string, values: SavedReplyValues) {
  return body.replace(
    /([^\S\n]*)\{(customer|agent|case)\}/gu,
    (_match, space: string, name: keyof SavedReplyValues) => {
      const value = values[name].trim();
      return value ? `${space}${value}` : "";
    },
  );
}

/** Spelling variants, vowel marks and digit styles do not matter in a search. */
function fold(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u064b-\u065f\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x660));
}

const shortcuts = (reply: SavedReplyRow) =>
  fold(reply.shortcut)
    .split(/[\s,،]+/u)
    .map((part) => part.replace(/^\/+/u, ""))
    .filter(Boolean);

/** Shortcut first, then name, then text. The given order decides between equals. */
export function searchSavedReplies(
  query: string,
  replies: readonly SavedReplyRow[],
) {
  const wanted = fold(query.trim()).replace(/^\/+/u, "");
  if (!wanted) return [...replies];
  const rank = (reply: SavedReplyRow) => {
    const keys = shortcuts(reply);
    const name = fold(reply.name);
    if (keys.includes(wanted)) return 0;
    if (keys.some((key) => key.startsWith(wanted))) return 1;
    if (name.startsWith(wanted)) return 2;
    if (name.includes(wanted)) return 3;
    return fold(reply.body).includes(wanted) ? 4 : 5;
  };
  return replies
    .map((reply) => ({ reply, rank: rank(reply) }))
    .filter((entry) => entry.rank < 5)
    .sort((left, right) => left.rank - right.rank)
    .map((entry) => entry.reply);
}

/** Active replies in the reader's language, then without a language, then the rest. */
export function orderSavedReplies(
  replies: readonly SavedReplyRow[],
  locale: "en" | "ar",
) {
  const collator = new Intl.Collator(locale, { numeric: true });
  const rank = (reply: SavedReplyRow) =>
    reply.language === locale ? 0 : reply.language === null ? 1 : 2;
  return replies
    .filter((reply) => reply.active)
    .sort(
      (left, right) =>
        rank(left) - rank(right) || collator.compare(left.name, right.name),
    );
}

export type SavedReplyMatch = {
  /** Where the slash stands; replace the text from here. */
  start: number;
  /** Replies for the text after the slash, best first. Empty when nothing matches. */
  items: SavedReplyRow[];
  /** Set when a shortcut was typed in full. */
  exact: SavedReplyRow | null;
};

/** Finds "/shortcut" at the end of the text. A slash inside a word, date or link does not count. */
export function matchSavedReply(
  text: string,
  replies: readonly SavedReplyRow[],
): SavedReplyMatch | null {
  const found = /(?:^|\s)\/([^\s/]*)$/u.exec(text);
  if (!found) return null;
  const query = found[1]!;
  const items = searchSavedReplies(query, replies);
  const exact = query
    ? (items.find((reply) => shortcuts(reply).includes(fold(query))) ?? null)
    : null;
  return { start: text.length - query.length - 1, items, exact };
}

/** The full text with "/shortcut" replaced by the filled reply. */
export function expandSavedReply(
  text: string,
  match: SavedReplyMatch,
  reply: SavedReplyRow,
  values: SavedReplyValues,
) {
  return text.slice(0, match.start) + fillSavedReply(reply.body, values);
}
