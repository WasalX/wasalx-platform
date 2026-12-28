"use client";

import {
  memo,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { hueFor } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ActionMenu } from "./ActionMenu";
import type { MessageBubbleProps } from "./contracts";
import {
  DELIVERY_ICONS,
  deliveryLabelKey,
  PHONE,
  splitLinks,
  splitNumbers,
} from "./piece-logic";
import styles from "./MessageBubble.module.css";

const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 10;
const CONTROLS = "a, button, input, select, textarea, summary, audio, video";

/** Message text with its web links and long numbers. Strings given to MessageBubble already pass through it. */
export function MessageText({ text }: { text: string }) {
  return splitLinks(text).map((part, index) =>
    part.href ? (
      <a
        dir="ltr"
        href={part.href}
        key={index}
        rel="noopener noreferrer nofollow"
        target="_blank"
      >
        {part.text}
      </a>
    ) : (
      splitNumbers(part.text).map((piece, at) =>
        at % 2 ? (
          <b className={styles.number} dir="ltr" key={`${index}:${at}`}>
            {piece}
          </b>
        ) : (
          piece
        ),
      )
    ),
  );
}

export const MessageBubble = memo(function MessageBubble({
  attachments,
  author,
  avatar,
  children,
  delivery,
  filesLast = false,
  footer,
  highlighted,
  id,
  menu,
  moment,
  overline,
  quote,
  showAuthor,
  side,
  time,
}: MessageBubbleProps) {
  const { t } = useI18n();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const hasMenu = Boolean(menu?.length);
  const hasText = Boolean(children);

  const name =
    side === "note"
      ? author
        ? t("conversationPieces.author.noteBy", { name: author })
        : t("conversationPieces.author.note")
      : (author ?? t(`conversationPieces.author.${side}`));
  // Bot messages and notes always say what they are unless the caller hides a repeat.
  const named =
    side === "bot" || side === "note"
      ? showAuthor !== false
      : Boolean(showAuthor && author);

  const endPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  const startPress = (event: ReactPointerEvent) => {
    endPress();
    if (event.pointerType === "mouse") return;
    press.current = {
      timer: window.setTimeout(() => {
        press.current = null;
        setMenuOpen(true);
      }, LONG_PRESS_MS),
      x: event.clientX,
      y: event.clientY,
    };
  };

  const stamp = (
    <span className={styles.stamp}>
      {moment ? (
        <time dateTime={moment.iso} title={moment.label}>
          {time}
        </time>
      ) : (
        <bdi>{time}</bdi>
      )}
      {delivery ? (
        <span
          aria-label={t(deliveryLabelKey(delivery))}
          className={styles.delivery}
          data-state={delivery}
          role="img"
          title={t(deliveryLabelKey(delivery))}
        >
          <MarketingIcon name={DELIVERY_ICONS[delivery]} />
        </span>
      ) : null}
    </span>
  );
  const text = hasText ? (
    <div className={styles.text} dir="auto">
      {typeof children === "string" ? (
        <MessageText text={children} />
      ) : (
        children
      )}
      {filesLast && attachments ? null : stamp}
    </div>
  ) : null;
  const files = attachments ? (
    <div className={styles.attachments}>{attachments}</div>
  ) : null;

  return (
    <article
      aria-label={t("conversationPieces.message.label", {
        author: name,
        time,
      })}
      className={styles.message}
      data-highlighted={highlighted || undefined}
      data-named={named || undefined}
      data-side={side}
      id={id}
      tabIndex={id ? -1 : undefined}
    >
      {avatar ? (
        <span aria-hidden="true" className={styles.avatar}>
          {avatar}
        </span>
      ) : null}
      <div className={styles.column}>
        <div className={styles.line}>
          {/* Touch shortcut only: the button beside it opens the same menu for every other input. */}
          <div
            className={styles.bubble}
            data-has-menu={hasMenu || undefined}
            {...(hasMenu
              ? {
                  onClick: (event) => {
                    const target = event.target as Element;
                    if (
                      !window.matchMedia(PHONE).matches ||
                      target.closest(CONTROLS)
                    )
                      return;
                    setMenuOpen(true);
                  },
                  onContextMenu: (event) => {
                    // Keeps the system's text menu from covering ours after a long press.
                    if (
                      window.matchMedia("(pointer: coarse)").matches &&
                      !(event.target as Element).closest(CONTROLS)
                    )
                      event.preventDefault();
                  },
                  onPointerCancel: endPress,
                  onPointerDown: (event) => {
                    if (!(event.target as Element).closest(CONTROLS))
                      startPress(event);
                  },
                  onPointerLeave: endPress,
                  onPointerMove: (event) => {
                    if (
                      press.current &&
                      Math.hypot(
                        event.clientX - press.current.x,
                        event.clientY - press.current.y,
                      ) > LONG_PRESS_SLOP
                    )
                      endPress();
                  },
                  onPointerUp: endPress,
                }
              : null)}
          >
            {named ? (
              <span
                className={styles.author}
                data-hue={side === "customer" ? hueFor(name) : undefined}
              >
                {side === "bot" ? <MarketingIcon name="bot" /> : null}
                {side === "note" ? <MarketingIcon name="lock" /> : null}
                <bdi>{name}</bdi>
              </span>
            ) : null}
            {overline ? (
              <details className={styles.overline}>
                <summary>
                  {t("conversationPieces.message.emailDetails")}
                </summary>
                {overline}
              </details>
            ) : null}
            {quote ? <Quote {...quote} /> : null}
            {filesLast ? null : files}
            {text}
            {filesLast ? files : null}
            {hasText && !(filesLast && attachments) ? null : stamp}
          </div>
          {hasMenu ? (
            <button
              aria-controls={menuOpen ? menuId : undefined}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-label={t("conversationPieces.message.actions")}
              className={styles.menuButton}
              onClick={() => setMenuOpen(true)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown") return;
                event.preventDefault();
                setMenuOpen(true);
              }}
              ref={triggerRef}
              title={t("conversationPieces.message.actions")}
              type="button"
            >
              <MarketingIcon name="dots" />
            </button>
          ) : null}
        </div>
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
      {menuOpen && menu ? (
        <ActionMenu
          actions={menu}
          alignEnd={side !== "customer"}
          anchorRef={triggerRef}
          id={menuId}
          label={t("conversationPieces.message.actions")}
          onClose={() => setMenuOpen(false)}
        />
      ) : null}
    </article>
  );
});

function Quote({
  author,
  onOpen,
  text,
}: NonNullable<MessageBubbleProps["quote"]>) {
  const { t } = useI18n();
  const content = (
    <>
      <b>
        <bdi>{author}</bdi>
      </b>
      <span dir="auto">{text}</span>
    </>
  );
  return onOpen ? (
    <button
      className={styles.quote}
      onClick={onOpen}
      title={t("conversationPieces.message.openQuote")}
      type="button"
    >
      {content}
    </button>
  ) : (
    <blockquote className={styles.quote}>{content}</blockquote>
  );
}
