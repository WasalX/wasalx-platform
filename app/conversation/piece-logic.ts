import type { MessageDeliveryState } from "../../lib/conversations-contract";
import type { IconName } from "../MarketingIcon";

/** The rules behind the conversation pieces, kept apart from React so they can be tested directly. */

export const PHONE = "(max-width: 760px)";
/** A mouse or trackpad with hover: the only place where Enter sends. */
export const FINE_POINTER = "(hover: hover) and (pointer: fine)";

export type ComposerKey = {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** The native event's isComposing, plus the legacy key code Safari still sends. */
  isComposing: boolean;
  keyCode: number;
};

/** "newline" leaves the key to the browser, which adds the line itself. */
export function composerKeyAction(
  event: ComposerKey,
  finePointer: boolean,
): "send" | "shortcut" | "newline" | "none" {
  if (event.key !== "Enter") return "none";
  // Enter that picks a word from an input method must never send.
  if (event.isComposing || event.keyCode === 229) return "none";
  if (event.ctrlKey || event.metaKey) return "shortcut";
  if (event.shiftKey || event.altKey || !finePointer) return "newline";
  return "send";
}

export const DELIVERY_ICONS: Record<MessageDeliveryState, IconName> = {
  QUEUED: "clock",
  SENT: "check",
  DELIVERED: "checks",
  READ: "checks",
  FAILED: "alert",
  UNKNOWN: "info",
};

export const deliveryLabelKey = (state: MessageDeliveryState) =>
  `conversationPieces.delivery.${state}`;

/** The item that gets focus after a key, or null when the key does not move focus. */
export function nextMenuIndex(
  index: number,
  key: string,
  count: number,
): number | null {
  if (count < 1) return null;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return index <= 0 ? count - 1 : index - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * Arrow keys over several grids that stand under each other. Up and down keep the
 * column and step into the next group; left and right follow the reading direction.
 */
export function nextGridIndex(
  index: number,
  key: string,
  groups: readonly number[],
  columns: number,
  rtl: boolean,
): number | null {
  const count = groups.reduce((sum, size) => sum + size, 0);
  if (count < 1 || columns < 1) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowRight" || key === "ArrowLeft") {
    const step = (key === "ArrowRight") === rtl ? -1 : 1;
    return Math.min(count - 1, Math.max(0, index + step));
  }
  if (key !== "ArrowDown" && key !== "ArrowUp") return null;
  const rows: number[][] = [];
  let start = 0;
  for (const size of groups) {
    for (let row = 0; row < size; row += columns)
      rows.push(
        Array.from(
          { length: Math.min(columns, size - row) },
          (_, column) => start + row + column,
        ),
      );
    start += size;
  }
  const row = rows.findIndex((cells) => cells.includes(index));
  const target = rows[row + (key === "ArrowDown" ? 1 : -1)];
  if (row < 0 || !target) return index;
  return target[Math.min(rows[row]!.indexOf(index), target.length - 1)]!;
}

type Box = { left: number; right: number; top: number; bottom: number };

/** Places a panel next to its button: below it when it fits, else above, always inside the window. */
export function placePanel(
  anchor: Box,
  panel: { width: number; height: number },
  view: { width: number; height: number },
  { alignEnd, rtl }: { alignEnd: boolean; rtl: boolean },
) {
  const gap = 6;
  const edge = 8;
  const left = alignEnd === rtl ? anchor.left : anchor.right - panel.width;
  const below = anchor.bottom + gap;
  const top =
    below + panel.height + edge <= view.height
      ? below
      : anchor.top - gap - panel.height;
  return {
    left: Math.max(edge, Math.min(left, view.width - panel.width - edge)),
    top: Math.max(edge, Math.min(top, view.height - panel.height - edge)),
  };
}

export type TextPart = { text: string; href?: string };

/** Splits a message into plain text and web links. Only http and https become links. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/giu)) {
    let link = match[0].replace(/[.,;:!?'،؛؟…]+$/u, "");
    // A closing bracket belongs to the sentence unless the link opened it.
    while (link.endsWith(")") && !link.includes("(")) link = link.slice(0, -1);
    if (!URL.canParse(link)) continue;
    if (match.index > end) parts.push({ text: text.slice(end, match.index) });
    parts.push({ text: link, href: link });
    end = match.index + link.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}

/** Plain text and long numbers in turn; the numbers are the odd entries. */
export const splitNumbers = (text: string) =>
  text.split(/(?<![\p{L}\p{N}#+_/-])(\d{6,20})(?![\p{L}\p{N}_/-])/u);

export const EMOJI_GROUPS = [
  {
    id: "faces",
    emoji: "😀 😊 🙂 😉 😍 😂 😅 🤗 🤔 😌 😮 😢 😔 😕 😴 😎".split(" "),
  },
  {
    id: "hands",
    emoji: "👍 👎 👋 🙏 👏 🤝 👌 ✌️ 💪 ☝️ 👇 👉 👈 🙌 ✋ 🤲".split(" "),
  },
  {
    id: "warm",
    emoji: "❤️ 💜 💙 💚 💛 🌹 🌸 ✨ 🎉 🎁 ⭐ 🔥".split(" "),
  },
  {
    id: "things",
    emoji: "✅ ❌ ⚠️ ❓ ⏰ 📅 📞 📧 📎 📄 📷 📍 💳 🧾 🔒 💡".split(" "),
  },
] as const;

export const RECENT_EMOJI_KEY = "wasalx.emoji.recent";
const RECENT_LIMIT = 8;
const KNOWN_EMOJI = new Set<string>(EMOJI_GROUPS.flatMap(({ emoji }) => emoji));

/** Reads the stored list; anything that is not one of our emoji is dropped. */
export function parseRecentEmoji(stored: string | null): string[] {
  try {
    const value: unknown = JSON.parse(stored ?? "[]");
    if (!Array.isArray(value)) return [];
    return [...new Set(value)]
      .filter((item): item is string => KNOWN_EMOJI.has(item as string))
      .slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

export const withRecentEmoji = (recent: readonly string[], emoji: string) =>
  [emoji, ...recent.filter((item) => item !== emoji)].slice(0, RECENT_LIMIT);

export type Arrival = {
  id: string;
  /** Written by the customer or by someone in the group, not by the team. */
  theirs: boolean;
};

/** How many of their messages stand after the last known one; none when that one is not in the list. */
export function arrivedSince(
  messages: readonly Arrival[],
  last: string | undefined,
) {
  const from = messages.findIndex((message) => message.id === last);
  return from < 0
    ? 0
    : messages.slice(from + 1).filter((message) => message.theirs).length;
}
