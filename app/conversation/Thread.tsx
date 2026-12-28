"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  InboxArticle,
  InboxArticleContent,
  InboxDetail,
} from "../../lib/inbox-contract";
import { formatDateTime, formatNumber } from "../../lib/i18n/format";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ScrollRegion } from "../tenant-ui";
import { FullTicketArticle } from "../TicketInbox";
import { ArrivalStatus } from "./ArrivalStatus";
import { createBlobCache } from "./blob-cache";
import type { MenuAction } from "./contracts";
import styles from "./Conversation.module.css";
import { MessageBubble, MessageText } from "./MessageBubble";
import {
  articleAuthor,
  articleKind,
  articleSide,
  dayLabel,
  firstUnanswered,
  threadEntries,
  type ThreadEntry,
} from "./thread-model";
import { placeProps, spaceProps, useVirtualWindow } from "./virtual-window";
import { ThreadAttachments } from "./ThreadAttachments";
import { ThreadMarker } from "./ThreadMarker";

type Attachment = InboxArticle["attachments"][number];
export type PendingMessage = {
  body: string;
  internal: boolean;
  /** Unknown stays on screen until the receipt answers. */
  state: "sending" | "unknown";
};

const NEAR_END = 48;
const NEW_LINE = ["new"];
const CASE_NUMBER = /(^|[\s(،,:])(#\d{3,15})(?!\d)/u;

/** Case numbers in the text open that case. The bubble links the addresses. */
function withCaseLinks(
  body: string,
  open: (number: string) => void,
  own: string,
): ReactNode {
  const parts = body.split(CASE_NUMBER);
  if (parts.length === 1) return body;
  return parts.map((part, index) =>
    index % 3 === 2 && part !== `#${own}` ? (
      <button
        className={styles.caseLink}
        key={index}
        onClick={() => open(part.slice(1))}
        type="button"
      >
        <bdi>{part}</bdi>
      </button>
    ) : (
      <MessageText key={index} text={part} />
    ),
  );
}

type ThreadProps = {
  /** Newest first, as the server sends them. */
  articles: readonly InboxArticle[];
  canLoadOlder: boolean;
  detail: InboxDetail;
  loadingOlder: boolean;
  loadAttachment: (
    article: InboxArticle,
    file: Attachment,
    signal?: AbortSignal,
  ) => Promise<Blob>;
  now: number;
  onDownload: (article: InboxArticle, file: Attachment) => void;
  onOlder: () => void;
  onOpenCase: (number: string) => void;
  /** Puts a failed message back into the reply field. */
  onRetry?: (article: InboxArticle) => void;
  onSource?: (article: InboxArticle) => void;
  pending: PendingMessage | null;
  readFull: (
    input: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<InboxArticleContent>;
  scope: string;
  /** After the last message, such as the closed card. */
  end?: ReactNode;
};

/** The likely height of a row that was never drawn. */
const estimateEntry = (entry: ThreadEntry) =>
  entry.type === "message"
    ? 44 +
      20 * Math.min(20, Math.ceil(entry.article.body.length / 48)) +
      (entry.article.attachments.length ? 80 : 0)
    : 32;

/** Mount with a key per conversation: the scroll position belongs to one conversation. */
export const Thread = memo(function Thread({
  articles,
  canLoadOlder,
  detail,
  loadingOlder,
  loadAttachment,
  now,
  onDownload,
  onOlder,
  onOpenCase,
  onRetry,
  onSource,
  pending,
  readFull,
  scope,
  end,
}: ThreadProps) {
  const { t, locale } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const oldest = useRef<{ id: string; height: number; top: number } | null>(
    null,
  );
  const keepsFocus = useRef(false);
  const newest = articles[0]?.id ?? null;
  const viewer = detail.owners.find(
    (owner) => owner.id === detail.viewer_id,
  )?.name;
  const [away, setAway] = useState(false);
  const [seen, setSeen] = useState(newest);
  const ordered = useMemo(() => [...articles].reverse(), [articles]);
  const arrivals = useMemo(
    () =>
      ordered.map((article) => ({
        id: article.id,
        theirs: articleSide(article) === "customer",
      })),
    [ordered],
  );
  const newFrom = firstUnanswered(ordered, detail.waiting_since);
  const entries = useMemo(
    () => threadEntries(ordered, newFrom, locale),
    [ordered, newFrom, locale],
  );
  const keys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const { list, slots, sync, windowed } = useVirtualWindow({
    keys,
    estimate: (index) => estimateEntry(entries[index]!),
    opensAt: "end",
    follow: following,
    // The conversation may open at this line, so it must be in the page.
    pinned: NEW_LINE,
  });
  const [keep] = useState(createBlobCache);
  const loadKept = useCallback<ThreadProps["loadAttachment"]>(
    (article, file, signal) =>
      keep(`${article.id}:${file.id}`, () =>
        loadAttachment(article, file, signal),
      ),
    [keep, loadAttachment],
  );
  const seenIndex = articles.findIndex((article) => article.id === seen);
  const unseen = away && seenIndex > 0 ? seenIndex : 0;

  const toEnd = useCallback(
    (smooth = false) => {
      const element = viewport.current;
      if (!element) return;
      following.current = true;
      const calm = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      element.scrollTo({
        top: element.scrollHeight,
        // Rows are measured on the way, which would stop a long smooth scroll halfway.
        behavior: smooth && !calm && !windowed ? "smooth" : "instant",
      });
    },
    [windowed],
  );

  // A conversation opens at its end, or at the New line when that stands higher.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    const marker = element.querySelector<HTMLElement>("[data-new-marker]");
    if (!marker) return;
    const offset =
      marker.getBoundingClientRect().top - element.getBoundingClientRect().top;
    if (offset < 0) {
      element.scrollTop += offset;
      following.current = false;
      sync();
    }
  }, [sync]);

  // Earlier messages keep the message being read in place.
  const first = ordered[0]?.id ?? null;
  useLayoutEffect(() => {
    const element = viewport.current;
    const before = oldest.current;
    if (!element) return;
    if (before && first !== before.id) {
      // A windowed list already kept its place.
      if (!windowed)
        element.scrollTop = before.top + element.scrollHeight - before.height;
      oldest.current = null;
    } else if (following.current) element.scrollTop = element.scrollHeight;
  }, [first, newest, pending, end, windowed]);

  // The button leaves after the first message is loaded; focus stays in the history.
  useLayoutEffect(() => {
    if (canLoadOlder || !keepsFocus.current) return;
    keepsFocus.current = false;
    if (document.activeElement === document.body)
      viewport.current?.focus({ preventScroll: true });
  }, [canLoadOlder]);

  // Photos, a growing reply field and the phone keyboard change the height.
  useEffect(() => {
    const element = viewport.current;
    if (!element || !content.current) return;
    const observer = new ResizeObserver(() => {
      if (following.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);

  const older = () => {
    const element = viewport.current;
    if (!element || !first || loadingOlder || !canLoadOlder) return;
    oldest.current = {
      id: first,
      height: element.scrollHeight,
      top: element.scrollTop,
    };
    onOlder();
  };

  const onScroll = () => {
    const element = viewport.current;
    if (!element) return;
    const top = element.scrollTop;
    const isAway = element.scrollHeight - top - element.clientHeight > NEAR_END;
    following.current = !isAway;
    if (isAway !== away) {
      setAway(isAway);
      if (isAway) setSeen(newest);
    }
    if (oldest.current) {
      oldest.current.top = top;
      oldest.current.height = element.scrollHeight;
    }
    if (top < lastTop.current && top < 160) older();
    lastTop.current = top;
  };

  return (
    <div className={styles.threadFrame}>
      <ArrivalStatus messages={arrivals} />
      <ScrollRegion
        aria-label={t("inbox.history")}
        className={styles.thread}
        onScroll={onScroll}
        ref={viewport}
      >
        <div className={styles.threadContent} ref={content}>
          {canLoadOlder ? (
            <button
              aria-disabled={loadingOlder || undefined}
              className={styles.older}
              onBlur={(event) => {
                // Removing the button blurs it too; only a move to another control counts.
                if (event.relatedTarget) keepsFocus.current = false;
              }}
              onClick={older}
              onFocus={() => {
                keepsFocus.current = true;
              }}
              type="button"
            >
              {t(loadingOlder ? "conversation.loading" : "inbox.older")}
            </button>
          ) : null}
          {detail.channel === "email" ? (
            <p className={styles.subject}>
              <MarketingIcon name="email" />
              <bdi dir="auto">{detail.title}</bdi>
            </p>
          ) : null}
          <ol
            className={styles.articles}
            data-windowed={windowed || undefined}
            ref={list}
          >
            {slots.map(({ key, index, space }) => {
              if (space !== null)
                return <li key={key} {...spaceProps(space)} />;
              const entry = entries[index]!;
              const place = placeProps(windowed, index, entries.length);
              if (entry.type === "day")
                return (
                  <li key={key} {...place}>
                    <ThreadMarker kind="day">
                      {dayLabel(entry.at, now, locale, t)}
                    </ThreadMarker>
                  </li>
                );
              if (entry.type === "new")
                return (
                  <li data-new-marker="" key={key} {...place}>
                    <ThreadMarker kind="new">
                      {t("conversation.new")}
                    </ThreadMarker>
                  </li>
                );
              const { article } = entry;
              if (entry.type === "event")
                return (
                  <li
                    data-article-id={article.id}
                    data-created-at={article.created_at}
                    data-internal="true"
                    key={key}
                    {...place}
                  >
                    <ThreadMarker kind="event">
                      {article.body.trim() ? (
                        <bdi dir="auto">
                          {withCaseLinks(
                            article.body.trim(),
                            onOpenCase,
                            detail.number,
                          )}
                        </bdi>
                      ) : null}
                      <EmailDelivery article={article} />
                    </ThreadMarker>
                  </li>
                );
              return (
                <li
                  data-article-id={article.id}
                  data-created-at={article.created_at}
                  data-internal={article.internal}
                  data-starts={entry.starts}
                  key={key}
                  {...place}
                >
                  <ArticleMessage
                    article={article}
                    caseNumber={detail.number}
                    channel={detail.channel}
                    loadAttachment={loadKept}
                    onDownload={onDownload}
                    onOpenCase={onOpenCase}
                    onRetry={onRetry}
                    onSource={onSource}
                    readFull={readFull}
                    scope={scope}
                    starts={entry.starts}
                    ticketId={detail.id}
                    viewer={viewer}
                  />
                </li>
              );
            })}
            {pending ? (
              <li data-pending-message={pending.state} data-starts="true">
                <MessageBubble
                  delivery={pending.state === "sending" ? "QUEUED" : "UNKNOWN"}
                  side={pending.internal ? "note" : "team"}
                  time={t(
                    pending.state === "sending"
                      ? "conversation.sending"
                      : "conversation.notConfirmed",
                  )}
                >
                  {pending.body || t("conversation.files")}
                </MessageBubble>
              </li>
            ) : null}
          </ol>
          {end}
        </div>
      </ScrollRegion>
      {away ? (
        <button
          className={styles.jump}
          onClick={() => toEnd(true)}
          type="button"
        >
          <MarketingIcon name="chevrondown" />
          {unseen
            ? t("conversation.newMessages", {
                count: formatNumber(unseen, locale),
              })
            : t("conversation.latest")}
        </button>
      ) : null}
    </div>
  );
});

/** One message. It draws again only when the message itself or what may be done with it changes. */
const ArticleMessage = memo(function ArticleMessage({
  article,
  caseNumber,
  channel,
  loadAttachment,
  onDownload,
  onOpenCase,
  onRetry,
  onSource,
  readFull,
  scope,
  starts,
  ticketId,
  viewer,
}: Pick<
  ThreadProps,
  | "loadAttachment"
  | "onDownload"
  | "onOpenCase"
  | "onRetry"
  | "onSource"
  | "readFull"
  | "scope"
> & {
  article: InboxArticle;
  caseNumber: string;
  channel: InboxDetail["channel"];
  starts: boolean;
  ticketId: string;
  viewer: string | undefined;
}) {
  const { t, locale } = useI18n();
  const side = articleSide(article);
  const automatic = side === "bot" && channel === "whatsapp";
  const failed = article.delivery_state === "FAILED";
  // Your own replies stand on your side; only other people need a name.
  const mine =
    side === "team" && Boolean(viewer) && articleAuthor(article, t) === viewer;
  const menu: MenuAction[] = [];
  if (article.body && article.body_complete)
    menu.push({
      id: "copy",
      icon: "copy",
      label: t("conversation.copy"),
      onSelect: () =>
        void navigator.clipboard?.writeText(article.body).catch(() => {}),
    });
  if (article.has_source && onSource)
    menu.push({
      id: "source",
      icon: "message",
      label: t("groups.sourceMessage"),
      onSelect: () => onSource(article),
    });
  return (
    <>
      <span className="wx-visually-hidden">{t(articleKind(article))}</span>
      <MessageBubble
        attachments={
          article.attachments.length ? (
            <ThreadAttachments
              attachments={article.attachments}
              load={(file, signal) => loadAttachment(article, file, signal)}
              onDownload={(file) => onDownload(article, file)}
            />
          ) : undefined
        }
        author={automatic ? t("conversation.bot") : articleAuthor(article, t)}
        delivery={
          // "Not sent" stands under the message.
          failed
            ? null
            : (article.delivery_state ??
              (article.delivery?.state === "SENT" ? "SENT" : null))
        }
        filesLast={channel === "email"}
        footer={
          failed || article.delivery ? (
            <>
              {failed ? (
                <span className={styles.failed}>
                  <MarketingIcon name="alert" />
                  {t("conversation.notSent")}
                  {onRetry && side === "team" && article.body_complete ? (
                    <button onClick={() => onRetry(article)} type="button">
                      {t("conversation.tryAgain")}
                    </button>
                  ) : null}
                </span>
              ) : null}
              <EmailDelivery article={article} />
            </>
          ) : undefined
        }
        menu={menu.length ? menu : undefined}
        moment={{
          iso: article.created_at,
          label: formatDateTime(article.created_at, locale),
        }}
        showAuthor={starts && side !== "customer" && !mine}
        side={side}
        time={formatDateTime(article.created_at, locale, {
          timeStyle: "short",
        })}
      >
        {article.body_complete ? (
          article.body && withCaseLinks(article.body, onOpenCase, caseNumber)
        ) : (
          <FullTicketArticle
            articleId={article.id}
            body={article.body}
            bodySha256={article.body_sha256}
            complete={article.body_complete}
            key={`${scope}:${ticketId}:${article.id}`}
            read={readFull}
            scope={scope}
            ticketId={ticketId}
            totalCharacters={article.total_characters}
          />
        )}
      </MessageBubble>
    </>
  );
});

/** The mail server's answer. The tick says "sent"; the text keeps what is not known. */
function EmailDelivery({ article }: { article: InboxArticle }) {
  const { t } = useI18n();
  if (!article.delivery) return null;
  const sent = article.delivery.state === "SENT";
  return (
    <span
      className={sent ? "wx-visually-hidden" : styles.delivery}
      data-email-delivery={article.delivery.state}
    >
      {t(
        sent
          ? "inbox.email.sent"
          : article.delivery.automatic_attempts_ended
            ? "inbox.email.attemptsEnded"
            : "inbox.email.unconfirmed",
      )}
    </span>
  );
}
