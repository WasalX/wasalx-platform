"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { SavedReplyRow } from "../../lib/saved-replies-contract";
import { EmptyNote } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import {
  fillSavedReply,
  searchSavedReplies,
  type SavedReplyValues,
} from "./saved-replies";
import {
  optionId,
  ReplyOptions,
  step,
  type SavedReplies,
} from "./SavedReplyPicker";
import styles from "./SavedReplyPicker.module.css";

/** The open list of saved replies with its search. */
export function SavedReplyPanel({
  close,
  onPick,
  source,
  values,
}: {
  close: () => void;
  onPick: (text: string) => void;
  source: SavedReplies;
  values: SavedReplyValues;
}) {
  const { t } = useI18n();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const items = useMemo(
    () => searchSavedReplies(query, source.replies),
    [query, source.replies],
  );
  // On a phone the keyboard would cover the sheet, so the search waits for a tap.
  useEffect(() => {
    const phone = window.matchMedia("(max-width: 760px)").matches;
    (phone ? panel.current : (search.current ?? panel.current))?.focus();
  }, []);

  const pick = (reply: SavedReplyRow) => {
    close();
    onPick(fillSavedReply(reply.body, values));
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!items.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(step(active, event.key, items.length));
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(items[active] ?? items[0]!);
    }
  };

  return (
    // Collects the keys of the search field, and of the sheet itself while the search waits.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className={styles.panel}
      onKeyDown={onKeyDown}
      ref={panel}
      tabIndex={-1}
    >
      {source.replies.length ? (
        <>
          <input
            aria-activedescendant={
              items.length ? optionId(listId, active) : undefined
            }
            aria-autocomplete="list"
            aria-controls={listId}
            aria-expanded={items.length > 0}
            aria-label={t("quickReplies.saved.search")}
            autoComplete="off"
            className={styles.search}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            placeholder={t("quickReplies.saved.search")}
            ref={search}
            role="combobox"
            type="search"
            value={query}
          />
          {items.length ? (
            <ReplyOptions
              active={active}
              id={listId}
              items={items}
              onActive={setActive}
              onPick={pick}
              values={values}
            />
          ) : null}
          <p className={styles.none} role="status">
            {items.length ? "" : t("quickReplies.saved.noMatch")}
          </p>
        </>
      ) : (
        <EmptyNote icon="message" title={t("quickReplies.saved.none")} />
      )}
    </div>
  );
}
