"use client";
import { busyButton } from "../design-system/primitives";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { formatDateTime, formatInitials } from "../../lib/i18n/format";
import { Avatar, Tag } from "../design-system/kit";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { MarketingIcon, type IconName } from "../MarketingIcon";
import type { MenuAction } from "./contracts";
import type {
  GroupMessage,
  GroupNote,
  GroupParticipant,
  GroupTicket,
} from "./group-types";
import { createBlobCache } from "./blob-cache";
import {
  bubbleDelivery,
  mentionParts,
  threadItems,
  type ThreadItem,
} from "./group-logic";
import { MessageBubble, MessageText } from "./MessageBubble";
import { ThreadMarker } from "./ThreadMarker";
import { placeProps, spaceProps, useVirtualWindow } from "./virtual-window";

/** The reactions that the server accepts for WhatsApp groups. */
export const GROUP_REACTIONS = [
  ["👍", "groups.reactionLike"],
  ["❤️", "groups.reactionThanks"],
  ["😂", "groupChat.reactionLaugh"],
  ["😮", "groupChat.reactionSurprise"],
  ["😢", "groupChat.reactionSad"],
  ["🙏", "groupChat.reactionPray"],
  ["✅", "groupChat.reactionDone"],
] as const;

type GroupThreadProps = SharedProps & {
  messages: readonly GroupMessage[];
  notes: readonly GroupNote[];
  tickets: readonly GroupTicket[];
  newFrom: string | null;
  highlighted: string | null;
  /** While true the chat stays at its newest message. */
  follow: RefObject<boolean>;
  /** Marks the newest customer message, which moves the read marker when it is on screen. */
  latestRef: React.Ref<HTMLLIElement>;
};
/** What every message needs; it stays the same while somebody writes. */
type SharedProps = {
  groupId: string;
  people: readonly GroupParticipant[];
  canWrite: boolean;
  /** Sending, reactions and case links are possible right now. */
  ready: boolean;
  writable: boolean;
  reactions: boolean;
  active: boolean;
  headers: Record<string, string>;
  accessDenied: (groupId?: string) => void;
  onQuote: (message: GroupMessage) => void;
  onReact: (message: GroupMessage, emoji: string | null) => void;
  onOpenCase: (message: GroupMessage) => void;
  onAddToCase: (message: GroupMessage) => void;
  onRetry: (message: GroupMessage) => void;
  onCopy: (text: string) => void;
  onShowMessage: (messageId: string) => void;
  onShowCase: (number: string) => void;
};

type Entry =
  | { type: "day"; key: string; day: string }
  | { type: "new"; key: string }
  | { type: "item"; key: string; item: ThreadItem };
const NO_CASES: readonly GroupTicket[] = [];

/** The likely height of a row that was never drawn. */
const estimateEntry = (entry: Entry) => {
  if (entry.type !== "item") return 32;
  const { message, note } = entry.item;
  const text = message ? (message.message_text ?? "") : note.text;
  return (
    40 +
    20 * Math.min(20, Math.ceil(text.length / 48)) +
    (message?.media_available ? 60 : 0)
  );
};

export const GroupThread = memo(function GroupThread({
  follow,
  highlighted,
  latestRef,
  messages,
  newFrom,
  notes,
  tickets,
  ...shared
}: GroupThreadProps) {
  const { t, locale } = useI18n();
  const clock = useRelativeClock();
  const casesByMessage = useMemo(() => {
    const result = new Map<string, GroupTicket[]>();
    for (const ticket of tickets)
      for (const link of ticket.links)
        result.set(link.message_id, [
          ...(result.get(link.message_id) ?? []),
          ticket,
        ]);
    return result;
  }, [tickets]);
  const dayOf = useCallback(
    (instant: string) =>
      formatDateTime(instant, locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }),
    [locale],
  );
  const entries = useMemo(
    () =>
      threadItems(messages, newFrom, dayOf, notes).flatMap((item): Entry[] => {
        const key = item.message ? item.message.id : `note:${item.note.id}`;
        return [
          ...(item.day
            ? [{ type: "day" as const, key: `day:${key}`, day: item.day }]
            : []),
          ...(item.isNew ? [{ type: "new" as const, key: "new" }] : []),
          { type: "item", key, item },
        ];
      }),
    [messages, newFrom, dayOf, notes],
  );
  const keys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const latest = useMemo(
    () => messages.find((item) => !item.from_me)?.id,
    [messages],
  );
  // The chat scrolls to the one and marks the other as read, so both must be in the page.
  const pinned = [highlighted, latest].filter((id) => typeof id === "string");
  const { list, slots, windowed } = useVirtualWindow({
    keys,
    estimate: (index) => estimateEntry(entries[index]!),
    opensAt: "end",
    follow,
    pinned,
  });
  const [keepMedia] = useState(createBlobCache);
  const today = dayOf(new Date(clock).toISOString());
  const yesterday = dayOf(new Date(clock - 86_400_000).toISOString());
  // One visible shortcut, on the newest request that has no case yet; every other message has it in its menu.
  const suggested = useMemo(
    () =>
      messages.find(
        (item) =>
          !item.from_me &&
          item.ticket_creatable &&
          item.latest_mutation !== "REVOKED" &&
          !casesByMessage.has(item.id),
      )?.id,
    [messages, casesByMessage],
  );
  return (
    <ol
      className="wx-group-messages"
      data-windowed={windowed || undefined}
      ref={list}
    >
      {slots.map(({ key, index, space }) => {
        if (space !== null) return <li key={key} {...spaceProps(space)} />;
        const entry = entries[index]!;
        const place = windowed ? index : undefined;
        if (entry.type === "day")
          return (
            <li
              className="wx-group-marker"
              key={key}
              {...placeProps(windowed, index, entries.length)}
            >
              <ThreadMarker kind="day">
                {entry.day === today
                  ? t("groupChat.today")
                  : entry.day === yesterday
                    ? t("groupChat.yesterday")
                    : entry.day}
              </ThreadMarker>
            </li>
          );
        if (entry.type === "new")
          return (
            <li
              className="wx-group-marker"
              data-new-marker
              key={key}
              {...placeProps(windowed, index, entries.length)}
            >
              <ThreadMarker kind="new">{t("groupChat.new")}</ThreadMarker>
            </li>
          );
        const { message, note, showAuthor } = entry.item;
        return message ? (
          <GroupRow
            {...shared}
            cases={casesByMessage.get(message.id) ?? NO_CASES}
            count={windowed ? entries.length : undefined}
            highlighted={message.id === highlighted}
            keepMedia={keepMedia}
            key={key}
            message={message}
            place={place}
            rowRef={message.id === latest ? latestRef : undefined}
            showAuthor={showAuthor}
            suggestCase={message.id === suggested}
          />
        ) : (
          <NoteRow
            count={windowed ? entries.length : undefined}
            key={key}
            note={note}
            onCopy={shared.onCopy}
            place={place}
            showAuthor={showAuthor}
          />
        );
      })}
    </ol>
  );
});

type Place = {
  /** With `place`: where the row stands in a list that is only partly in the page. */
  count?: number;
  place?: number;
};

const NoteRow = memo(function NoteRow({
  count = 0,
  note,
  onCopy,
  place,
  showAuthor,
}: Place & {
  note: GroupNote;
  showAuthor: boolean;
  onCopy: (text: string) => void;
}) {
  const { t, locale } = useI18n();
  return (
    <li
      data-note-id={note.id}
      data-run={showAuthor ? "start" : undefined}
      {...placeProps(place !== undefined, place ?? 0, count)}
    >
      <MessageBubble
        side="note"
        author={note.author}
        showAuthor={showAuthor}
        time={formatDateTime(note.created_at, locale, { timeStyle: "short" })}
        moment={{
          iso: note.created_at,
          label: formatDateTime(note.created_at, locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        }}
        menu={[
          {
            id: "copy",
            label: t("groupChat.copy"),
            icon: "copy",
            onSelect: () => onCopy(note.text),
          },
        ]}
      >
        {note.text}
      </MessageBubble>
    </li>
  );
});

const GroupRow = memo(function GroupRow({
  message,
  showAuthor,
  cases,
  count = 0,
  highlighted,
  keepMedia,
  place,
  rowRef,
  suggestCase,
  ...props
}: Place &
  SharedProps & {
    highlighted: boolean;
    keepMedia: ReturnType<typeof createBlobCache>;
    message: GroupMessage;
    showAuthor: boolean;
    cases: readonly GroupTicket[];
    rowRef?: React.Ref<HTMLLIElement>;
    suggestCase: boolean;
  }) {
  const { t, locale } = useI18n();
  const [reacting, setReacting] = useState(false);
  const firstReaction = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (reacting) firstReaction.current?.focus();
  }, [reacting]);
  const removed = message.latest_mutation === "REVOKED";
  const name =
    message.participant_name ||
    message.sender_phone ||
    t(message.from_me ? "groups.yourTeam" : "groups.participant");
  const text = removed
    ? t("groups.revoked")
    : message.message_text || (message.media_kind ? "" : t("groups.emptyText"));
  const parts =
    removed || !message.message_text
      ? null
      : mentionParts(message.message_text, props.people);
  const content: ReactNode = !text ? null : !parts ? (
    <i>{text}</i>
  ) : (
    <span>
      {parts.map((part, index) =>
        typeof part === "string" ? (
          <MessageText key={index} text={part} />
        ) : (
          <b key={index} className="wx-group-mention">
            <bdi>@{part.name}</bdi>
          </b>
        ),
      )}
    </span>
  );
  const failed = message.delivery_state === "FAILED_TERMINAL";
  // The files of a failed message are gone, so only its text can be sent again.
  const retryable =
    failed &&
    message.from_me &&
    !removed &&
    Boolean(message.message_text) &&
    !message.media_kind;
  const menu: MenuAction[] = [];
  const action = (
    id: string,
    label: string,
    icon: IconName,
    disabled: boolean,
    onSelect: () => void,
  ) => menu.push({ id, label: t(label), icon, disabled, onSelect });
  if (!removed && props.canWrite) {
    if (message.quote_allowed)
      action("quote", "groups.quoteReply", "reply", !props.writable, () =>
        props.onQuote(message),
      );
    if (props.reactions)
      action("react", "groups.react", "smile", !props.ready, () =>
        setReacting(true),
      );
    if (message.ticket_creatable) {
      action("create", "groups.createTicket", "cases", !props.ready, () =>
        props.onOpenCase(message),
      );
      action("link", "groups.linkTicket", "link", !props.ready, () =>
        props.onAddToCase(message),
      );
    }
  }
  if (!removed && message.message_text)
    action("copy", "groupChat.copy", "copy", false, () =>
      props.onCopy(message.message_text ?? ""),
    );
  const deliveryNote =
    message.delivery_state === "FAILED_RETRYABLE" ||
    message.delivery_state === "BLOCKED" ||
    message.delivery_state === "OUTCOME_UNKNOWN"
      ? t(`groups.delivery.${message.delivery_state}`)
      : null;
  const footer: ReactNode[] = [];
  if (message.quote_unavailable && !message.quoted_message)
    footer.push(<small key="quote">{t("groups.quoteUnavailable")}</small>);
  if (message.latest_mutation === "EDITED")
    footer.push(<small key="edited">{t("groups.edited")}</small>);
  if (message.reaction_active_emoji)
    footer.push(
      <span
        key="reaction"
        className="wx-group-reaction"
        role="img"
        aria-label={t("groups.reactionCurrent", {
          emoji: message.reaction_active_emoji,
        })}
      >
        {message.reaction_active_emoji}
      </span>,
    );
  if (
    message.reaction_delivery_state &&
    !["SENT", "DELIVERED", "READ"].includes(message.reaction_delivery_state)
  )
    footer.push(
      <small key="reaction-state">
        {t("groups.reactionState", {
          state: t(`groups.delivery.${message.reaction_delivery_state}`),
        })}
      </small>,
    );
  for (const item of cases)
    footer.push(
      <button
        key={item.ticket_number}
        type="button"
        className="wx-group-case"
        onClick={() => props.onShowCase(item.ticket_number)}
      >
        <Tag
          filled
          icon="cases"
          hue={item.state_category === "OPEN" ? "sky" : "gray"}
        >
          <bdi dir="ltr">#{item.ticket_number}</bdi>{" "}
          {t(`groups.ticketStatus.${item.state_category}`)}
        </Tag>
      </button>,
    );
  if (suggestCase && props.canWrite)
    footer.push(
      <button
        key="open-case"
        type="button"
        className="wx-group-chip"
        disabled={!props.ready}
        onClick={() => props.onOpenCase(message)}
      >
        <MarketingIcon name="plus" />
        {t("groups.createTicket")}
      </button>,
    );
  if (failed)
    footer.push(
      <span key="failed" className="wx-group-failed">
        <MarketingIcon name="alert" />
        {t("groups.delivery.FAILED_TERMINAL")}
        {retryable && props.canWrite ? (
          <button
            type="button"
            className="wx-group-chip"
            disabled={!props.writable}
            onClick={() => props.onRetry(message)}
          >
            {t("groupChat.retry")}
          </button>
        ) : null}
      </span>,
    );
  if (deliveryNote || message.delivery_hold_reason)
    footer.push(
      <small key="delivery">
        {message.delivery_hold_reason ? t("groups.deliveryHeld") : deliveryNote}
      </small>,
    );
  if (reacting)
    footer.push(
      <span
        key="reactions"
        role="toolbar"
        aria-label={t("groups.chooseReaction")}
        className="wx-group-reactions"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setReacting(false);
        }}
      >
        {GROUP_REACTIONS.map(([emoji, label], index) => (
          <button
            key={emoji}
            ref={index ? undefined : firstReaction}
            type="button"
            aria-label={t(label)}
            title={t(label)}
            aria-pressed={message.reaction_active_emoji === emoji}
            disabled={!props.ready}
            onClick={() => {
              setReacting(false);
              props.onReact(message, emoji);
            }}
          >
            {emoji}
          </button>
        ))}
        {message.reaction_active_emoji ? (
          <button
            type="button"
            aria-label={t("groups.removeReaction")}
            title={t("groups.removeReaction")}
            disabled={!props.ready}
            onClick={() => {
              setReacting(false);
              props.onReact(message, null);
            }}
          >
            <MarketingIcon name="trash" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={t("groups.cancel")}
          title={t("groups.cancel")}
          onClick={() => setReacting(false)}
        >
          <MarketingIcon name="close" />
        </button>
      </span>,
    );
  const quoted = message.quoted_message;
  return (
    <li
      id={`wx-group-message-${message.id}`}
      tabIndex={-1}
      ref={rowRef}
      data-message-id={message.id}
      data-team={message.from_me}
      data-run={showAuthor ? "start" : undefined}
      data-source-target={highlighted || undefined}
      {...placeProps(place !== undefined, place ?? 0, count)}
    >
      <MessageBubble
        side={message.from_me ? "team" : "customer"}
        author={name}
        avatar={
          message.from_me ? undefined : (
            <Avatar
              initials={formatInitials(name, locale)}
              name={name}
              size="small"
            />
          )
        }
        showAuthor={
          showAuthor && (!message.from_me || Boolean(message.participant_name))
        }
        time={formatDateTime(message.provider_timestamp, locale, {
          timeStyle: "short",
        })}
        moment={{
          iso: message.provider_timestamp,
          label: formatDateTime(message.provider_timestamp, locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        }}
        delivery={bubbleDelivery(message.delivery_state)}
        quote={
          quoted
            ? {
                author: quoted.author,
                text: quoted.text || t("groups.attachment"),
                onOpen: () => props.onShowMessage(quoted.id),
              }
            : undefined
        }
        attachments={
          props.active && !removed && message.media_available ? (
            <GroupMedia
              key={`${props.groupId}:${message.id}`}
              groupId={props.groupId}
              message={message}
              headers={props.headers}
              keep={keepMedia}
              accessDenied={props.accessDenied}
              visible={props.active}
            />
          ) : undefined
        }
        footer={footer.length ? footer : undefined}
        menu={menu.length ? menu : undefined}
        highlighted={highlighted}
      >
        {content}
      </MessageBubble>
    </li>
  );
});

const mediaIcons = {
  image: "camera",
  video: "play",
  audio: "play",
  document: "file",
} as const satisfies Record<string, IconName>;

// Authorized binary response only; no native URLs, arbitrary URLs or autoplay.
function GroupMedia({
  groupId,
  message,
  headers,
  keep,
  accessDenied,
  visible,
}: {
  groupId: string;
  message: GroupMessage;
  headers: Record<string, string>;
  keep: ReturnType<typeof createBlobCache>;
  accessDenied: (groupId?: string) => void;
  visible: boolean;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef(true);
  const objectUrl = useRef<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const loaded = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const image =
    message.media_kind === "image" &&
    /^image\/(png|jpeg|gif|webp)$/u.test(message.media_mime_type ?? "");
  // The load button goes away, so the keyboard continues on what it brought.
  useEffect(() => {
    if (pressed.current && url && document.activeElement === document.body)
      loaded.current
        ?.querySelector<HTMLElement>("audio, video, a")
        ?.focus({ preventScroll: true });
  }, [url]);
  useEffect(() => {
    active.current = visible;
    return () => {
      active.current = false;
      controller.current?.abort();
      if (objectUrl.current) {
        URL.revokeObjectURL(objectUrl.current);
        objectUrl.current = null;
      }
    };
  }, [visible]);
  const load = async () => {
    if (busy || !visible) return;
    const executionController = new AbortController();
    controller.current = executionController;
    const currentLoad = () =>
      active.current &&
      controller.current === executionController &&
      !executionController.signal.aborted;
    setBusy(true);
    setFailed(false);
    const stale = () => new DOMException("Stale media", "AbortError");
    const read = async () => {
      const response = await fetch("/api/inbox/group-media", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ group_id: groupId, message_id: message.id }),
        signal: executionController.signal,
      });
      if (!currentLoad()) throw stale();
      if (response.status === 401 || response.status === 403) {
        const failure = (await response.json().catch(() => null)) as {
          code?: string;
          group_id?: string;
        } | null;
        if (!currentLoad()) throw stale();
        accessDenied(
          response.status === 403 &&
            failure?.code === "GROUP_ACCESS_DENIED" &&
            failure.group_id === groupId
            ? groupId
            : undefined,
        );
      }
      if (!response.ok) throw new Error();
      return response.blob();
    };
    try {
      const blob = await keep(message.id, read);
      if (!currentLoad()) return;
      // Server must enforce safe response MIME and nosniff; documents always download.
      objectUrl.current = URL.createObjectURL(blob);
      setUrl(objectUrl.current);
    } catch {
      if (currentLoad()) setFailed(true);
    } finally {
      if (currentLoad()) setBusy(false);
    }
  };
  const autoload = useRef(load);
  useEffect(() => {
    autoload.current = load;
  });
  useEffect(() => {
    const box = loaded.current;
    if (!image || !visible || !box) return;
    // Photos load only when they stay near the screen; the button remains for a failed one.
    let timer = 0;
    const observer = new IntersectionObserver(
      (entries) => {
        window.clearTimeout(timer);
        if (!entries.at(-1)?.isIntersecting) return;
        timer = window.setTimeout(() => {
          observer.disconnect();
          void autoload.current();
        }, 150);
      },
      { rootMargin: "400px" },
    );
    observer.observe(box);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [image, visible]);
  const filename = message.media_filename || t("groups.attachment");
  return (
    <div ref={loaded} className="wx-group-media">
      {!url ? (
        <button
          type="button"
          className="wx-group-media-load"
          disabled={busy}
          {...busyButton(busy)}
          onClick={() => {
            pressed.current = true;
            void load();
          }}
        >
          <MarketingIcon name={mediaIcons[message.media_kind ?? "document"]} />
          <span>
            {busy
              ? t("groups.loading")
              : message.media_kind && message.media_kind !== "document"
                ? t(`groupChat.load.${message.media_kind}`)
                : t("groups.loadMedia", { filename })}
          </span>
        </button>
      ) : (
        <>
          {image ? (
            <a
              className="wx-group-photo"
              href={url}
              download={message.media_filename || "attachment"}
              title={t("groups.download", { filename })}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- Authorized in-memory blob URLs cannot use the remote image optimizer. */}
              <img src={url} alt={t("groups.imageAttachment")} />
            </a>
          ) : null}
          {message.media_kind === "audio" ? (
            // eslint-disable-next-line jsx-a11y/media-has-caption -- Customer-provided audio has no supplied transcript; the limitation is disclosed below.
            <audio
              controls
              preload="metadata"
              src={url}
              aria-label={t("groups.audioAttachment")}
            />
          ) : null}
          {message.media_kind === "video" ? (
            // eslint-disable-next-line jsx-a11y/media-has-caption -- Customer-provided video has no supplied caption track; the limitation is disclosed below.
            <video
              controls
              preload="metadata"
              src={url}
              aria-label={t("groups.videoAttachment")}
            />
          ) : null}
          {message.media_kind === "video" || message.media_kind === "audio" ? (
            <p>{t("groups.noTranscript")}</p>
          ) : null}
          {image ? null : (
            <a
              className="wx-group-download"
              href={url}
              download={message.media_filename || "attachment"}
            >
              <MarketingIcon name="file" />
              <bdi>{t("groups.download", { filename })}</bdi>
            </a>
          )}
        </>
      )}
      {failed ? <p role="alert">{t("groups.mediaFailed")}</p> : null}
    </div>
  );
}
