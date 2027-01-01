"use client";

import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";
import {
  CONVERSATION_QUERY_LENGTH,
  DEFAULT_CONVERSATION_FILTERS,
  activeFilterCount,
  conversationFromTicket,
  conversationKey,
  conversationListInput,
  conversationListUnsupported,
  filterConversationsByChannel,
  formatConversationFilters,
  openConversationRow,
  parseConversationFilters,
  reconcileConversations,
  serverConversationFilters,
  waitFor,
  type ConversationFilters,
} from "../../lib/conversation-list";
import {
  parseConversationPage,
  type Conversation,
  type ConversationPage,
  type ConversationView,
} from "../../lib/conversations-contract";
import { formatNumber } from "../../lib/i18n/format";
import {
  statusOf,
  type InboxPage,
  type InboxTicket,
} from "../../lib/inbox-contract";
import { createLatestRequestFence } from "../../lib/operator-ui";
import {
  EmptyNote,
  IconButton,
  IconTile,
  Segmented,
} from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import {
  isCurrentUrlView,
  normalizeUrlQueryValue,
  readUrlQueryParam,
  readWindowSearch,
  syncUrlViewParams,
} from "../url-view-state";
import { useVisibleRefresh } from "../use-visible-refresh";
import { ConversationFilterPanel } from "./ConversationFilterPanel";
import { ConversationRow, rowTime, waitTime } from "./ConversationRow";
import type { ConversationListProps } from "./contracts";
import { useConversationsChanged } from "./conversations-changed";
import { spaceProps, useVirtualWindow } from "./virtual-window";
import styles from "./ConversationList.module.css";

const PAGE = 50;
/** A refresh reloads what is already open, up to this many requests. */
const REFRESH_PAGES = 5;
const COUNT_LIMIT = 1_000;

type Problem = "denied" | "unavailable" | "failed";
type Loaded = {
  /** Filters, search and workspace these rows answer. */
  context: string;
  items: Conversation[];
  cursor: string | null;
  counts: ConversationPage["counts"] | null;
  now: number;
};
const problemOf = (failure: unknown): Problem =>
  [401, 403].includes(Number(statusOf(failure)))
    ? "denied"
    : statusOf(failure) === 503
      ? "unavailable"
      : "failed";

export function ConversationList({
  active,
  canWrite,
  execute,
  onNew,
  onOpen,
  notice,
  onOpenTeamAccess,
  onSearch,
  owner = false,
  scope,
  selected,
}: ConversationListProps) {
  const { t, locale } = useI18n();
  // null until the address is read, so a copied link never loads the default list first.
  const [filters, setFilters] = useState<ConversationFilters | null>(null);
  const [query, setQuery] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [basic, setBasic] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const list = useRef<RowsHandle>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const fence = useRef(createLatestRequestFence());
  // The kind of request that runs now: a background refresh never replaces one the person asked for.
  const running = useRef<"open" | "more" | "refresh" | null>(null);
  // Where the next page starts; the button that loaded it may be gone by then.
  const moreFrom = useRef<number | null>(null);
  // The open case that already had its chance to join the list.
  const joined = useRef<string | null>(null);
  const latest = useRef<{ loaded: Loaded | null; basic: boolean }>({
    loaded: null,
    basic: false,
  });

  const show = filters ?? DEFAULT_CONVERSATION_FILTERS;
  const serverFilterValue = filters
    ? formatConversationFilters(serverConversationFilters(filters))
    : undefined;
  const text = query.trim();
  const context =
    serverFilterValue === undefined
      ? null
      : JSON.stringify([scope, serverFilterValue, text]);
  const rows = loaded?.context === context ? loaded : null;
  const visibleItems = useMemo(
    () => (rows ? filterConversationsByChannel(rows.items, show.channel) : []),
    [rows, show.channel],
  );
  useLayoutEffect(() => {
    latest.current = { loaded, basic };
  }, [loaded, basic]);

  useEffect(() => {
    let mounted = true;
    // A reload, a copied link and Back all restore the list from the address.
    const restore = () => {
      if (!mounted) return;
      const params = new URLSearchParams(readWindowSearch());
      if (!isCurrentUrlView(params, "inbox")) {
        setFilters((current) => current ?? DEFAULT_CONVERSATION_FILTERS);
        return;
      }
      const nextFilters = parseConversationFilters(params.get("filter"));
      const nextQuery = readUrlQueryParam(
        params,
        "q",
        CONVERSATION_QUERY_LENGTH,
      );
      setFilters(nextFilters);
      setQuery(nextQuery);
      if (nextQuery) setFilterOpen(true);
      syncUrlViewParams(
        {
          filter: formatConversationFilters(nextFilters),
          q: nextQuery || null,
        },
        "inbox",
      );
    };
    queueMicrotask(restore);
    window.addEventListener("popstate", restore);
    return () => {
      mounted = false;
      window.removeEventListener("popstate", restore);
    };
  }, []);

  const changeQuery = (value: string) => {
    setQuery(value);
    syncUrlViewParams(
      { q: normalizeUrlQueryValue(value, CONVERSATION_QUERY_LENGTH) || null },
      "inbox",
    );
  };
  const changeFilters = (next: ConversationFilters) => {
    setFilters(next);
    syncUrlViewParams(
      { filter: formatConversationFilters(next) },
      "inbox",
      "push",
    );
  };

  const fetchPage = useCallback(
    async (
      wanted: ConversationFilters,
      search: string,
      limit: number,
      cursor: string | null,
      signal?: AbortSignal,
    ) => {
      if (!latest.current.basic) {
        try {
          return parseConversationPage(
            await execute<unknown>(
              "CONVERSATION_LIST",
              conversationListInput(wanted, search, limit, cursor ?? undefined),
              signal,
            ),
          );
        } catch (failure) {
          // A server from before the shared list answers that it does not know it; its case list still works.
          if (cursor || !conversationListUnsupported(statusOf(failure)))
            throw failure;
        }
      }
      const page = await execute<InboxPage<InboxTicket>>(
        "LIST",
        {
          limit,
          ...(search ? { query: search } : {}),
          state: wanted.closed ? "closed" : "open",
          ...(cursor ? { before: cursor } : {}),
        },
        signal,
      );
      if (!latest.current.basic) {
        latest.current.basic = true;
        setBasic(true);
      }
      return {
        items: page.items.map(conversationFromTicket),
        next_cursor: page.next_cursor,
        counts: null,
      };
    },
    [execute],
  );

  const load = useCallback(
    async (kind: "open" | "more" | "refresh", signal?: AbortSignal) => {
      if (context === null || !filters) return;
      if (kind === "refresh" && running.current && running.current !== kind)
        return;
      const before =
        latest.current.loaded?.context === context
          ? latest.current.loaded
          : null;
      if (kind === "more" && !before?.cursor) return;
      const execution = fence.current.begin();
      running.current = kind;
      if (kind === "more") setLoadingMore(true);
      const current = () =>
        !signal?.aborted && fence.current.isCurrent(execution);
      try {
        let items: Conversation[] = kind === "more" ? before!.items : [];
        let cursor = kind === "more" ? before!.cursor : null;
        let counts: Loaded["counts"] = null;
        // Reload as much as is open now: nothing under the reader disappears, and nothing stale stays.
        const target = kind === "refresh" ? (before?.items.length ?? 0) : 0;
        for (let request = 0; request < REFRESH_PAGES; request++) {
          const page = await fetchPage(
            filters,
            text,
            Math.min(100, Math.max(PAGE, target - items.length)),
            cursor,
            signal,
          );
          if (!current()) return;
          items = [...items, ...page.items];
          cursor = page.next_cursor;
          counts ??= page.counts;
          if (!cursor || items.length >= target) break;
        }
        const isOpen = (item: Conversation) =>
          item.ticket_number !== null && item.ticket_number === selected.ticket;
        const old = before?.items.findIndex(isOpen) ?? -1;
        // The open case stays where it was after it left this list, and a case opened from
        // a link joins once. A new filter or search does not bring it back.
        if (
          selected.ticket &&
          !items.some(isOpen) &&
          (old >= 0 || joined.current !== selected.ticket)
        ) {
          const found = await execute<InboxPage<InboxTicket>>(
            "LIST",
            { ticket_number: selected.ticket, limit: 1 },
            signal,
          ).catch((failure) => {
            if (problemOf(failure) === "denied") throw failure;
            return null;
          });
          if (!current()) return;
          const ticket = found?.items[0];
          if (ticket) {
            const place = Math.max(0, old);
            items = [
              ...items.slice(0, place),
              openConversationRow(ticket, before?.items[old]),
              ...items.slice(place),
            ];
          }
        }
        joined.current = selected.ticket;
        const waiting = counts?.waiting ?? 0;
        if (
          !before &&
          (text || activeFilterCount(serverConversationFilters(filters)))
        )
          setAnnouncement(
            items.length
              ? t("inboxList.found", {
                  count: `${formatNumber(items.length, locale)}${cursor ? "+" : ""}`,
                })
              : t("inboxList.noMatch"),
          );
        else if (!before?.counts || waiting < before.counts.waiting)
          setAnnouncement("");
        else if (waiting > before.counts.waiting)
          setAnnouncement(
            t("inboxList.nowWaiting", { count: formatNumber(waiting, locale) }),
          );
        setLoaded({
          context,
          items: reconcileConversations(before?.items ?? [], items),
          cursor,
          counts,
          now: Date.now(),
        });
        setProblem(null);
      } catch (failure) {
        if (!current()) return;
        // Lost access or a lost server clears the rows; old content cannot look authorized.
        setLoaded(null);
        setProblem(problemOf(failure));
      } finally {
        if (fence.current.isCurrent(execution)) running.current = null;
        if (kind === "more") setLoadingMore(false);
      }
    },
    [context, execute, fetchPage, filters, locale, text, selected.ticket, t],
  );
  const newestLoad = useRef(load);
  useLayoutEffect(() => {
    newestLoad.current = load;
  }, [load]);

  useEffect(() => {
    if (!active || context === null) return;
    const requests = fence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        setProblem(null);
        void newestLoad.current("open", controller.signal);
      },
      latest.current.loaded ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      requests.invalidate();
      running.current = null;
    };
  }, [active, context]);
  useVisibleRefresh(
    (signal) => newestLoad.current("refresh", signal),
    active && context !== null,
  );
  useConversationsChanged(() => void newestLoad.current("refresh"));

  // A case opened from a link joins the list without waiting for the next refresh.
  useEffect(() => {
    const items = latest.current.loaded?.items;
    if (
      selected.ticket &&
      items &&
      !items.some((item) => item.ticket_number === selected.ticket)
    )
      void newestLoad.current("refresh");
  }, [selected.ticket]);

  useEffect(() => {
    const from = moreFrom.current;
    if (from === null || loadingMore) return;
    moreFrom.current = null;
    const frame = window.requestAnimationFrame(() => {
      if (
        document.activeElement === document.body &&
        !list.current?.focus(from)
      )
        heading.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [loadingMore]);

  // Back on a phone: the conversation is gone, so focus returns to the row it came from.
  const lastSelected = useRef(selected);
  useEffect(() => {
    const { group, ticket } = lastSelected.current;
    lastSelected.current = selected;
    if (selected.group || selected.ticket || (!group && !ticket)) return;
    const from = visibleItems.findIndex((item) =>
      group ? item.id === group : item.ticket_number === ticket,
    );
    const frame = window.requestAnimationFrame(() => {
      const focused = document.activeElement as HTMLElement | null;
      if (
        focused &&
        focused !== document.body &&
        focused.getClientRects().length
      )
        return;
      if (!list.current?.focus(from)) heading.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selected, visibleItems]);

  // The rows keep one handler, so opening a conversation does not draw all of them again.
  const newestOpen = useRef(onOpen);
  useLayoutEffect(() => {
    newestOpen.current = onOpen;
  }, [onOpen]);
  const openRow = useCallback(
    (item: Conversation) => newestOpen.current(item),
    [],
  );

  const count = (value: number | undefined) =>
    value === undefined || show.closed || show.channel
      ? undefined
      : value >= COUNT_LIMIT
        ? `${formatNumber(COUNT_LIMIT - 1, locale)}+`
        : formatNumber(value, locale);
  const filtersOn = activeFilterCount(show) + (text ? 1 : 0);
  return (
    <aside className={styles.list} aria-label={t("inboxList.list")}>
      <header className={styles.header}>
        <h2 ref={heading} tabIndex={-1}>
          {t("inboxList.title")}
        </h2>
        <IconButton
          icon="search"
          label={t("inboxList.search")}
          onClick={onSearch}
        />
        {canWrite && onNew ? (
          <IconButton
            aria-describedby={
              problem === "denied" ? "inbox-list-problem" : undefined
            }
            className={styles.new}
            disabled={problem === "denied"}
            icon="plus"
            label={t("inboxList.new")}
            onClick={onNew}
          />
        ) : null}
      </header>
      <div className={styles.views}>
        {basic ? (
          <span />
        ) : (
          <Segmented<ConversationView>
            label={t("inboxList.view")}
            onChange={(view) => changeFilters({ ...show, view })}
            options={(["all", "waiting", "mine"] as const).map((view) => ({
              value: view,
              label: t(`inboxList.view.${view}`),
              count: count(rows?.counts?.[view]),
            }))}
            value={show.view}
          />
        )}
        <IconButton
          aria-controls="inbox-search-field inbox-filters"
          aria-expanded={filterOpen}
          className={styles.filterButton}
          data-on={filtersOn > 0}
          icon="filter"
          label={
            filtersOn
              ? t("inboxList.filterActive", {
                  count: formatNumber(filtersOn, locale),
                })
              : t("inboxList.filter")
          }
          onClick={() => setFilterOpen((value) => !value)}
        />
      </div>
      <div
        className={styles.search}
        hidden={!filterOpen}
        id="inbox-search-field"
      >
        <label className="sr-only" htmlFor="inbox-search">
          {t("inboxList.searchLabel")}
        </label>
        <input
          autoComplete="off"
          id="inbox-search"
          maxLength={CONVERSATION_QUERY_LENGTH}
          onChange={(event) => changeQuery(event.target.value)}
          placeholder={t("inboxList.searchHint")}
          type="search"
          value={query}
        />
      </div>
      {filterOpen ? (
        <ConversationFilterPanel
          basic={basic}
          execute={execute}
          filters={show}
          id="inbox-filters"
          onChange={changeFilters}
          rows={rows?.items ?? []}
        />
      ) : null}
      {notice}
      <p className="sr-only" role="status">
        {show.channel && rows
          ? visibleItems.length
            ? t("inboxList.found", {
                count: `${formatNumber(visibleItems.length, locale)}${rows.cursor ? "+" : ""}`,
              })
            : t(rows.cursor ? "inboxList.more" : "inboxList.noMatch")
          : announcement}
      </p>
      <div className={styles.body}>
        {problem ? (
          <div className={styles.problem} role="alert">
            <p id="inbox-list-problem">
              {t(
                problem === "denied" && owner
                  ? "inboxList.deniedOwner"
                  : `inboxList.${problem}`,
              )}
            </p>
            <IconTile
              filled
              hue={problem === "denied" ? "gray" : "coral"}
              icon={problem === "denied" ? "lock" : "alert"}
            />
            <button
              className="wx-button wx-button-secondary"
              onClick={() => {
                setProblem(null);
                void load("open");
              }}
              type="button"
            >
              {t("inboxList.retry")}
            </button>
            {problem === "denied" && onOpenTeamAccess ? (
              <button
                className="wx-button wx-button-secondary"
                onClick={onOpenTeamAccess}
                type="button"
              >
                {t("inboxList.openAccess")}
              </button>
            ) : null}
          </div>
        ) : !rows ? (
          <div aria-busy="true" className={styles.loading}>
            <p className="sr-only">{t("inboxList.loading")}</p>
            {[0, 1, 2, 3, 4, 5].map((row) => (
              <span aria-hidden="true" key={row}>
                <i />
                <b />
                <b />
              </span>
            ))}
          </div>
        ) : visibleItems.length || rows.cursor ? (
          <>
            <ConversationRows
              items={visibleItems}
              now={rows.now}
              onOpen={openRow}
              ref={list}
              selected={selected}
            />
            {rows.cursor ? (
              <button
                aria-disabled={loadingMore || undefined}
                className={`wx-button wx-button-secondary ${styles.more}`}
                onClick={() => {
                  if (loadingMore) return;
                  moreFrom.current = visibleItems.length;
                  void load("more");
                }}
                type="button"
              >
                {t("inboxList.more")}
              </button>
            ) : null}
          </>
        ) : (
          <EmptyNote
            icon={
              text || filtersOn
                ? "search"
                : show.view === "waiting"
                  ? "check"
                  : "inbox"
            }
            action={
              text || filtersOn ? (
                <button
                  className="wx-button wx-button-secondary"
                  onClick={() => {
                    if (query) changeQuery("");
                    if (filtersOn)
                      changeFilters({
                        ...DEFAULT_CONVERSATION_FILTERS,
                        view: show.view,
                      });
                  }}
                  type="button"
                >
                  {t(
                    filtersOn
                      ? "inboxList.clearFilters"
                      : "inboxList.clearSearch",
                  )}
                </button>
              ) : undefined
            }
            title={t(
              text || filtersOn
                ? "inboxList.noMatch"
                : show.view === "waiting"
                  ? "inboxList.emptyWaiting"
                  : show.view === "mine"
                    ? "inboxList.emptyMine"
                    : "inboxList.empty",
            )}
          />
        )}
      </div>
    </aside>
  );
}

type RowsHandle = {
  /** Moves the focus to a row, also when it is out of sight. */
  focus: (index: number) => boolean;
};
// The usual height of a row with its tags.
const estimateRow = () => 92;

export const ConversationRows = memo(function ConversationRows({
  items,
  now,
  onOpen,
  ref,
  selected,
}: {
  items: readonly Conversation[];
  now: number;
  onOpen: (item: Conversation) => void;
  ref: Ref<RowsHandle>;
  selected: ConversationListProps["selected"];
}) {
  const { t, locale } = useI18n();
  const keys = useMemo(() => items.map(conversationKey), [items]);
  const { list, reveal, slots, windowed } = useVirtualWindow({
    keys,
    estimate: estimateRow,
  });
  const focus = useCallback(
    (index: number) => {
      const key = keys[index];
      const row =
        key === undefined ? null : reveal(key)?.querySelector("button");
      row?.focus();
      return Boolean(row);
    },
    [keys, reveal],
  );
  useImperativeHandle(ref, () => ({ focus }), [focus]);

  const moveFocus = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const at = keys.indexOf(
      (document.activeElement as HTMLElement | null)?.dataset.conversation ??
        "",
    );
    const to =
      event.key === "ArrowDown" || event.key === "j"
        ? at + 1
        : event.key === "ArrowUp" || event.key === "k"
          ? at - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? keys.length - 1
              : null;
    if (at < 0 || to === null) return;
    event.preventDefault();
    focus(Math.min(keys.length - 1, Math.max(0, to)));
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Arrow keys move between the buttons inside; the list itself is not a control.
    <ul
      aria-label={t("inboxList.list")}
      className={styles.rows}
      data-windowed={windowed || undefined}
      onKeyDown={moveFocus}
      ref={list}
    >
      {slots.map(({ key, index, space }) => {
        if (space !== null) return <li key={key} {...spaceProps(space)} />;
        const item = items[index]!;
        return (
          <ConversationRow
            count={windowed ? items.length : undefined}
            item={item}
            key={key}
            long={
              item.waiting_since !== null &&
              waitFor(item.waiting_since, now).long
            }
            onOpen={onOpen}
            place={windowed ? index : undefined}
            selected={
              item.kind === "group"
                ? item.id === selected.group
                : !selected.group &&
                  item.ticket_number !== null &&
                  item.ticket_number === selected.ticket
            }
            time={rowTime(item.last_at, now, locale)}
            wait={
              item.waiting_since && !item.closed
                ? waitTime(item.waiting_since, now, locale)
                : null
            }
          />
        );
      })}
    </ul>
  );
});
