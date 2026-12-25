"use client";

import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { AnchoredLayer, useFocusOnOpen, useHeldButton } from "./AnchoredLayer";
import {
  EMOJI_GROUPS,
  nextGridIndex,
  parseRecentEmoji,
  RECENT_EMOJI_KEY,
  withRecentEmoji,
} from "./piece-logic";
import styles from "./EmojiPicker.module.css";

function readRecent() {
  try {
    return parseRecentEmoji(window.localStorage.getItem(RECENT_EMOJI_KEY));
  } catch {
    return [];
  }
}

/** The smiley button with its panel. onPick runs after the panel closed, so it may move focus. */
export function EmojiPicker({
  disabled,
  onPick,
}: {
  disabled?: boolean;
  onPick: (emoji: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { button: trigger, holder } = useHeldButton();
  return (
    <span className={styles.holder} ref={holder}>
      <IconButton
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        icon="smile"
        label={t("conversationPieces.emoji.open")}
        onClick={() => setOpen(true)}
      />
      {open ? (
        <AnchoredLayer anchorRef={trigger} onClose={() => setOpen(false)}>
          <EmojiGrid
            onPick={(emoji) => {
              trigger.current?.focus({ preventScroll: true });
              setOpen(false);
              onPick(emoji);
            }}
          />
        </AnchoredLayer>
      ) : null}
    </span>
  );
}

function EmojiGrid({ onPick }: { onPick: (emoji: string) => void }) {
  const { direction, t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const [recent] = useState(readRecent);
  const [current, setCurrent] = useState(0);
  useFocusOnOpen(panelRef);

  const groups = [
    ...(recent.length ? [{ id: "recent", emoji: recent }] : []),
    ...EMOJI_GROUPS,
  ].map((group, index, all) => ({
    ...group,
    start: all
      .slice(0, index)
      .reduce((sum, before) => sum + before.emoji.length, 0),
  }));

  const pick = (emoji: string) => {
    try {
      window.localStorage.setItem(
        RECENT_EMOJI_KEY,
        JSON.stringify(withRecentEmoji(recent, emoji)),
      );
    } catch {
      // Without storage the recent row stays as it was.
    }
    onPick(emoji);
  };

  const move = (event: ReactKeyboardEvent) => {
    const grid = panelRef.current!.querySelector("[data-grid]")!;
    const next = nextGridIndex(
      current,
      event.key,
      groups.map(({ emoji }) => emoji.length),
      getComputedStyle(grid).gridTemplateColumns.split(" ").length,
      direction === "rtl",
    );
    if (next === null) return;
    event.preventDefault();
    setCurrent(next);
    panelRef.current!.querySelectorAll("button")[next]?.focus();
  };

  return (
    <div
      aria-label={t("conversationPieces.emoji.open")}
      className={styles.panel}
      ref={panelRef}
      role="dialog"
      tabIndex={-1}
    >
      {groups.map((group) => {
        const title = t(`conversationPieces.emoji.${group.id}`);
        return (
          <div aria-label={title} key={group.id} role="group">
            <p aria-hidden="true">{title}</p>
            <div className={styles.grid} data-grid="">
              {group.emoji.map((emoji, index) => (
                <button
                  key={emoji}
                  onClick={() => pick(emoji)}
                  onKeyDown={move}
                  onFocus={() => setCurrent(group.start + index)}
                  tabIndex={group.start + index === current ? 0 : -1}
                  type="button"
                >
                  {emoji}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
