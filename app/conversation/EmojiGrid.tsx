"use client";

import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useI18n } from "../I18nProvider";
import { AnchoredLayer, useFocusOnOpen } from "./AnchoredLayer";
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

/** The open panel of the emoji button. */
export function EmojiGrid({
  anchorRef,
  onClose,
  onPick,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onPick: (emoji: string) => void;
}) {
  return (
    <AnchoredLayer anchorRef={anchorRef} onClose={onClose}>
      <Grid onPick={onPick} />
    </AnchoredLayer>
  );
}

function Grid({ onPick }: { onPick: (emoji: string) => void }) {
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
