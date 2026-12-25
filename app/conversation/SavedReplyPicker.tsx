"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import type {
  SavedReplyList,
  SavedReplyRow,
} from "../../lib/saved-replies-contract";
import { EmptyNote, IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import type { SavedReplyPickerProps } from "./contracts";
import {
  expandSavedReply,
  fillSavedReply,
  matchSavedReply,
  orderSavedReplies,
  searchSavedReplies,
  type SavedReplyValues,
} from "./saved-replies";
import styles from "./SavedReplyPicker.module.css";

export { expandSavedReply, matchSavedReply } from "./saved-replies";

export type SavedReplies = {
  /** Active replies, the reader's language first. Empty while loading or unavailable. */
  replies: SavedReplyRow[];
  canManage: boolean;
  ready: boolean;
};

const MAX_PAGES = 5;

/** Loads the replies of one team once. A failure stays quiet: the composer works without them. */
export function useSavedReplies(
  execute: WorkspaceExecutor | null,
  teamId?: string,
): SavedReplies {
  const { locale } = useI18n();
  const executor = useRef(execute);
  useEffect(() => {
    executor.current = execute;
  });
  const enabled = execute !== null;
  const scope = teamId ?? "";
  const [loaded, setLoaded] = useState<{
    scope: string;
    items: SavedReplyRow[];
    canManage: boolean;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    const load = async () => {
      const items = new Map<string, SavedReplyRow>();
      let cursor: string | null = null;
      let canManage = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result: SavedReplyList = await executor.current!<SavedReplyList>(
          "SAVED_REPLY_LIST",
          {
            limit: 200,
            ...(scope ? { team_id: scope } : {}),
            ...(cursor ? { cursor } : {}),
          },
          abort.signal,
        );
        for (const reply of result.items) items.set(reply.id, reply);
        canManage = result.can_manage;
        cursor = result.next_cursor;
        if (!cursor) break;
      }
      if (!abort.signal.aborted)
        setLoaded({ scope, items: [...items.values()], canManage });
    };
    load().catch(() => undefined);
    return () => abort.abort();
  }, [enabled, scope]);

  return useMemo(() => {
    const current = loaded?.scope === scope ? loaded : null;
    return {
      replies: current ? orderSavedReplies(current.items, locale) : [],
      canManage: current?.canManage ?? false,
      ready: current !== null,
    };
  }, [loaded, locale, scope]);
}

const step = (index: number, key: string, count: number) =>
  key === "ArrowDown"
    ? (index + 1) % count
    : key === "ArrowUp"
      ? (index - 1 + count) % count
      : index;

const optionId = (listId: string, index: number) => `${listId}-${index}`;

function ReplyOptions({
  active,
  id,
  items,
  onActive,
  onPick,
  values,
}: {
  active: number;
  id: string;
  items: readonly SavedReplyRow[];
  onActive: (index: number) => void;
  onPick: (reply: SavedReplyRow) => void;
  values: SavedReplyValues;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, items]);
  return (
    <ul
      aria-label={t("quickReplies.saved.open")}
      className={styles.list}
      id={id}
      ref={list}
      role="listbox"
    >
      {items.map((reply, index) => (
        // The keys belong to the focused text field, which names the active option.
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events
        <li
          aria-selected={index === active}
          className={styles.option}
          id={optionId(id, index)}
          key={reply.id}
          onClick={() => onPick(reply)}
          // Keeps the focus, and the phone keyboard, where they are.
          onMouseDown={(event) => event.preventDefault()}
          onPointerMove={() => {
            if (index !== active) onActive(index);
          }}
          role="option"
        >
          <span className={styles.name}>
            <b>
              <bdi>{reply.name}</bdi>
            </b>
            {reply.shortcut ? (
              <bdi className={styles.shortcut} dir="auto">
                /{reply.shortcut.replace(/^\/+/u, "")}
              </bdi>
            ) : null}
          </span>
          <span className={styles.preview} dir="auto">
            {fillSavedReply(reply.body, values)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function PickerPanel({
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

const GAP = 8;

/** Puts the popover above the composer, or above the button where there is no composer around it. */
function place(popover: HTMLElement, button: HTMLElement) {
  const host = button.closest<HTMLElement>("[data-composer], form");
  const anchor = (host ?? button).getBoundingClientRect();
  const width = host ? anchor.width : 360;
  const rtl = getComputedStyle(button).direction === "rtl";
  const start = rtl ? window.innerWidth - anchor.right : anchor.left;
  const room = Math.max(GAP, window.innerWidth - width - GAP);
  popover.style.setProperty("--picker-width", `${width}px`);
  popover.style.setProperty(
    "--picker-start",
    `${Math.min(Math.max(start, GAP), room)}px`,
  );
  popover.style.setProperty(
    "--picker-bottom",
    `${window.innerHeight - anchor.top + GAP}px`,
  );
  popover.style.setProperty(
    "--picker-height",
    `${Math.max(160, anchor.top - 2 * GAP)}px`,
  );
}

/** Icon button that opens the saved replies. Give `source` when the composer already loaded them. */
export function SavedReplyPicker({
  disabled = false,
  execute,
  onPick,
  source,
  teamId,
  values,
}: SavedReplyPickerProps & { source?: SavedReplies }) {
  const { t } = useI18n();
  const own = useSavedReplies(source ? null : execute, teamId);
  const saved = source ?? own;
  const id = useId();
  const button = useRef<HTMLSpanElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const update = () => {
      if (popover.current && button.current)
        place(popover.current, button.current);
    };
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);

  if (!saved.replies.length && !saved.canManage) return null;
  return (
    <>
      <span className={styles.anchor} ref={button}>
        <IconButton
          aria-expanded={open}
          disabled={disabled}
          icon="bolt"
          label={t("quickReplies.saved.open")}
          popoverTarget={id}
        />
      </span>
      <div
        aria-label={t("quickReplies.saved.open")}
        className={styles.popover}
        id={id}
        onBeforeToggle={(event) => {
          if (event.newState === "open" && button.current)
            place(event.currentTarget, button.current);
        }}
        onToggle={(event) => setOpen(event.newState === "open")}
        popover="auto"
        ref={popover}
        role="group"
      >
        {open ? (
          <PickerPanel
            close={() => popover.current?.hidePopover()}
            onPick={onPick}
            source={saved}
            values={values}
          />
        ) : null}
      </div>
    </>
  );
}

/**
 * The list that opens while "/shortcut" is typed. Put it in the composer's `above` slot, inside a
 * positioned parent. The focus stays in the text field; this handles arrows, Enter and Escape there.
 */
export function SavedReplySuggestions({
  inputRef,
  onChange,
  replies,
  value,
  values,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Receives the whole text with "/shortcut" replaced. */
  onChange: (text: string) => void;
  replies: readonly SavedReplyRow[];
  value: string;
  values: SavedReplyValues;
}) {
  const { t } = useI18n();
  const listId = useId();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selection, setSelection] = useState({ value: "", index: 0 });
  const match = useMemo(
    () => matchSavedReply(value, replies),
    [replies, value],
  );
  // Only a slash that starts the message shows "No saved reply matches"; elsewhere it may be normal text.
  const open =
    match !== null &&
    replies.length > 0 &&
    dismissed !== value &&
    (match.items.length > 0 || match.start === 0);
  const items = open ? match.items : [];
  const active = selection.value === value ? selection.index : 0;

  const pick = (reply: SavedReplyRow) => {
    if (!match) return;
    onChange(expandSavedReply(value, match, reply, values));
    inputRef.current?.focus();
  };
  const latest = useRef<(event: KeyboardEvent) => void>(() => undefined);
  useEffect(() => {
    latest.current = (event) => {
      if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey)
        return;
      const handled = () => {
        event.preventDefault();
        event.stopPropagation();
      };
      if (event.key === "Escape") {
        handled();
        setDismissed(value);
      } else if (!items.length) {
        return;
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        handled();
        setSelection({ value, index: step(active, event.key, items.length) });
      } else if (event.key === "Enter") {
        handled();
        pick(items[active] ?? items[0]!);
      }
    };
  });
  useEffect(() => {
    const input = inputRef.current;
    if (!open || !input) return;
    const onKeyDown = (event: KeyboardEvent) => latest.current(event);
    // Before the composer sees the key, so Enter does not send "/shortcut".
    input.addEventListener("keydown", onKeyDown, true);
    return () => input.removeEventListener("keydown", onKeyDown, true);
  }, [inputRef, open]);
  const activeId = items.length ? optionId(listId, active) : null;
  useEffect(() => {
    const input = inputRef.current;
    if (!activeId || !input) return;
    input.setAttribute("aria-controls", listId);
    input.setAttribute("aria-activedescendant", activeId);
    return () => {
      input.removeAttribute("aria-controls");
      input.removeAttribute("aria-activedescendant");
    };
  }, [activeId, inputRef, listId]);

  if (!open) return null;
  return (
    <div className={styles.suggestions}>
      {items.length ? (
        <ReplyOptions
          active={active}
          id={listId}
          items={items}
          onActive={(index) => setSelection({ value, index })}
          onPick={pick}
          values={values}
        />
      ) : (
        <p className={styles.none} role="status">
          {t("quickReplies.saved.noMatch")}
        </p>
      )}
    </div>
  );
}

/** The first few replies as one-tap chips. */
export function SavedReplyChips({
  disabled = false,
  limit = 3,
  onPick,
  replies,
  values,
}: {
  disabled?: boolean;
  limit?: number;
  onPick: (text: string) => void;
  replies: readonly SavedReplyRow[];
  values: SavedReplyValues;
}) {
  const { t } = useI18n();
  if (!replies.length) return null;
  return (
    <div
      aria-label={t("quickReplies.saved.open")}
      className={styles.chips}
      role="group"
    >
      {replies.slice(0, limit).map((reply) => (
        <button
          className={styles.chip}
          disabled={disabled}
          key={reply.id}
          onClick={() => onPick(fillSavedReply(reply.body, values))}
          title={fillSavedReply(reply.body, values)}
          type="button"
        >
          <MarketingIcon name="bolt" />
          <bdi>{reply.name}</bdi>
        </button>
      ))}
    </div>
  );
}
