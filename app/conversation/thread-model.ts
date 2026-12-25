import type {
  InboxArticle,
  InboxDetail,
  InboxReplyPreview,
} from "../../lib/inbox-contract";
import { formatDateTime } from "../../lib/i18n/format.ts";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";
import type { MessageKey } from "../../lib/i18n/messages/index.ts";
import type { MessageBubbleProps } from "./contracts";

type Translate = (key: MessageKey) => string;

/** Generated messages carry the product name, never the name of the system behind it. */
export function articleAuthor(
  article: Pick<InboxArticle, "sender" | "author">,
  t: Translate,
) {
  return article.sender === "System"
    ? t("common.brand.name")
    : article.author || t("inbox.customer");
}

export function articleKind(
  article: Pick<InboxArticle, "sender" | "internal">,
): MessageKey {
  if (article.internal) return "inbox.note";
  if (article.sender === "System") return "inbox.systemMessage";
  return article.sender === "Agent"
    ? "inbox.teamReply"
    : "inbox.customerMessage";
}

export function articleSide(
  article: Pick<InboxArticle, "sender" | "internal">,
): MessageBubbleProps["side"] {
  if (article.internal) return "note";
  if (article.sender === "System") return "bot";
  return article.sender === "Agent" ? "team" : "customer";
}

/** A short internal line from the system is an event of the case, not a message. */
export function isThreadEvent(article: InboxArticle) {
  return (
    article.sender === "System" &&
    article.internal &&
    article.body_complete &&
    !article.attachments.length &&
    article.body.trim().length <= 160 &&
    !article.body.trim().includes("\n")
  );
}

export type ThreadEntry =
  | { type: "day"; key: string; at: string }
  | { type: "new"; key: string }
  | { type: "event"; key: string; article: InboxArticle }
  | { type: "message"; key: string; article: InboxArticle; starts: boolean };

const calendarDay = (value: string | number, locale: Locale) =>
  formatDateTime(value, locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

/** Oldest first: day lines, the New line, events, and messages grouped by author. */
export function threadEntries(
  articles: readonly InboxArticle[],
  newFrom: string | null,
  locale: Locale,
): ThreadEntry[] {
  const entries: ThreadEntry[] = [];
  let day = "";
  let author = "";
  for (const article of articles) {
    const nextDay = calendarDay(article.created_at, locale);
    if (nextDay !== day) {
      entries.push({
        type: "day",
        key: `day:${article.id}`,
        at: article.created_at,
      });
      day = nextDay;
      author = "";
    }
    if (article.id === newFrom) {
      entries.push({ type: "new", key: "new" });
      author = "";
    }
    if (isThreadEvent(article)) {
      entries.push({ type: "event", key: article.id, article });
      author = "";
      continue;
    }
    const nextAuthor = `${articleSide(article)}:${article.author ?? ""}`;
    entries.push({
      type: "message",
      key: article.id,
      article,
      starts: nextAuthor !== author,
    });
    author = nextAuthor;
  }
  return entries;
}

/** The first customer message still waiting for an answer, when anything stands before it. */
export function firstUnanswered(
  articles: readonly InboxArticle[],
  waitingSince: string | null | undefined,
) {
  if (!waitingSince) return null;
  const since = Date.parse(waitingSince);
  const index = articles.findIndex(
    (article) =>
      articleSide(article) === "customer" &&
      Date.parse(article.created_at) >= since,
  );
  return index > 0 ? articles[index]!.id : null;
}

/**
 * Joins a fresh newest page to what is on screen, both newest first. The earlier
 * messages stay only when the pages touch, so a gap can never be hidden.
 */
export function joinArticles(
  shown: readonly InboxArticle[],
  page: readonly InboxArticle[],
) {
  const fresh = new Set(page.map((article) => article.id));
  const last = shown.findLastIndex((article) => fresh.has(article.id));
  if (last < 0) return { items: [...page], kept: false };
  const earlier = shown
    .slice(last + 1)
    .filter((article) => !fresh.has(article.id));
  return { items: [...page, ...earlier], kept: earlier.length > 0 };
}

export function dayLabel(
  at: string,
  now: number,
  locale: Locale,
  t: Translate,
) {
  const day = calendarDay(at, locale);
  if (day === calendarDay(now, locale)) return t("conversation.today");
  if (day === calendarDay(now - 86_400_000, locale))
    return t("conversation.yesterday");
  const age = now - Date.parse(at);
  if (age > 0 && age < 6 * 86_400_000)
    return formatDateTime(at, locale, { weekday: "long" });
  return formatDateTime(at, locale, { dateStyle: "long" });
}

/** One rounded-down unit, such as "6 min" or "2 hr". */
export function shortDuration(milliseconds: number, locale: Locale) {
  const minutes = Math.max(1, Math.floor(milliseconds / 60_000));
  const [amount, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 1_440
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / 1_440), "day"];
  return new Intl.NumberFormat(languageTag(locale), {
    style: "unit",
    unit: unit as string,
    unitDisplay: "short",
  }).format(amount as number);
}

export type ReplyNotice = "blocked" | "handover" | "routing" | null;

/** What the person must know before this exact reply may leave. */
export function replyNotice(
  preview: InboxReplyPreview,
  detail: Pick<InboxDetail, "team" | "channel">,
): ReplyNotice {
  if (
    preview.handover_required ||
    preview.routing_notice === "HANDOVER_REQUIRED"
  )
    return "handover";
  if (!preview.can_send) return "blocked";
  if (
    preview.team !== detail.team ||
    preview.channel !== detail.channel ||
    preview.routing_notice === "UNAVAILABLE"
  )
    return "routing";
  return null;
}

/**
 * One press sends. A notice needs a second press on the same unchanged reply, and
 * nothing leaves when the server says it cannot be sent.
 */
export function replyStep(
  preview: InboxReplyPreview,
  detail: Pick<InboxDetail, "team" | "channel">,
  key: string,
  confirmedKey: string | null,
): "send" | "confirm" | "stop" {
  if (preview.can_send !== true) return "stop";
  return replyNotice(preview, detail) && confirmedKey !== key
    ? "confirm"
    : "send";
}
