"use client";
import { busyButton } from "../design-system/primitives";

import {
  memo,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { CONVERSATION_QUERY_LENGTH } from "../../lib/conversation-list";
import { formatInitials, formatNumber } from "../../lib/i18n/format";
import type { WaitingSummary } from "../../lib/reports-contract";
import {
  SEARCH_DAYS,
  SEARCH_LIMIT,
  SEARCH_MINIMUM,
  SEARCH_TYPES,
  markMatches,
  parseSearchResults,
  type SearchDays,
  type SearchInput,
  type SearchResults,
  type SearchType,
} from "../../lib/search-contract";
import type { TagList } from "../../lib/tags-contract";
import {
  Avatar,
  Card,
  EmptyNote,
  IconTile,
  Row,
  SectionHead,
  Segmented,
  Tag,
} from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { readUrlQueryParam, readWindowSearch } from "../url-view-state";
import { rowTime } from "./ConversationRow";
import { WindowedList } from "./WindowedList";
import styles from "./SearchPage.module.css";

const OVERVIEW = 5;
const PAGE = 25;
type Shown = SearchType | "all";
type Query = {
  words: string;
  type: Shown;
  team: string;
  tag: string;
  days: SearchDays | null;
};
const DEFAULT_DAYS = 30;
const START: Query = {
  words: "",
  type: "all",
  team: "",
  tag: "",
  days: DEFAULT_DAYS,
};
type Option = { id: string; name: string };
type SearchTarget = { group?: string; message?: string; ticket?: string };

function readQuery(): Query {
  const params = new URLSearchParams(readWindowSearch());
  const type = params.get("in") as SearchType;
  const team = params.get("team") ?? "";
  const days = Number(params.get("days")) as SearchDays;
  return {
    words: readUrlQueryParam(params, "find", CONVERSATION_QUERY_LENGTH),
    type: SEARCH_TYPES.includes(type) ? type : "all",
    team: /^[1-9][0-9]{0,15}$/u.test(team) ? team : "",
    tag: readUrlQueryParam(params, "tag", CONVERSATION_QUERY_LENGTH),
    days:
      params.get("days") === "any"
        ? null
        : SEARCH_DAYS.includes(days)
          ? days
          : DEFAULT_DAYS,
  };
}

/** The address keeps the search, so Back from a result, a reload and a link all restore it. */
function writeQuery(query: Query) {
  const url = new URL(window.location.href);
  const write = (key: string, value: string) =>
    value ? url.searchParams.set(key, value) : url.searchParams.delete(key);
  write("find", query.words.trim());
  write("in", query.type === "all" ? "" : query.type);
  write("team", query.team);
  write("tag", query.tag);
  write("days", query.days === DEFAULT_DAYS ? "" : String(query.days ?? "any"));
  window.history.replaceState(window.history.state, "", url);
}

function Marked({ query, value }: { query: string; value: string }) {
  return markMatches(value, query).map((part, index) =>
    part.match ? (
      <mark className={styles.match} key={index}>
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

/** Search across messages, cases and files. A result opens the conversation it stands in. */
export function SearchPage({
  execute,
  onBack,
  onOpen,
}: {
  execute: WorkspaceExecutor;
  onBack: () => void;
  onOpen: (target: SearchTarget) => void;
}) {
  const { t, locale } = useI18n();
  const field = useRef<HTMLInputElement>(null);
  const titleId = useId();
  // null until the address is read, so a link never searches for something else first.
  const [query, setQuery] = useState<Query | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [retry, setRetry] = useState(0);
  const [teams, setTeams] = useState<Option[]>([]);
  const [tags, setTags] = useState<Option[]>([]);
  const [answer, setAnswer] = useState<{
    key: string;
    results: SearchResults | null;
    now: number;
  } | null>(null);
  const shown = query ?? START;
  const words = shown.words.trim();
  const ready = query !== null && words.length >= SEARCH_MINIMUM;
  const input: SearchInput = {
    query: words,
    ...(shown.type === "all" ? {} : { type: shown.type }),
    ...(shown.team ? { team_id: shown.team } : {}),
    ...(shown.tag ? { tag: shown.tag } : {}),
    ...(shown.days ? { days: shown.days } : {}),
    limit: shown.type === "all" ? OVERVIEW : limit,
  };
  const key = JSON.stringify(input);
  const current = answer?.key === key ? answer : null;
  // The rows of a shorter list stay while more of the same are loading.
  const results = current ? current.results : (answer?.results ?? null);
  const failed = Boolean(current && !current.results);

  useEffect(() => {
    queueMicrotask(() => {
      setQuery(readQuery());
      field.current?.focus({ preventScroll: true });
    });
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const load = <T,>(operation: string, use: (value: T) => void) =>
      void execute<T>(operation, {}, controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) use(value);
        })
        // The search works without a list of choices.
        .catch(() => undefined);
    load<WaitingSummary>("WAITING_SUMMARY", (value) =>
      setTeams(value.teams.map(({ id, name }) => ({ id, name }))),
    );
    load<TagList>("TAG_LIST", (value) =>
      setTags(value.items.map(({ name }) => ({ id: name, name }))),
    );
    return () => controller.abort();
  }, [execute]);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      let found: SearchResults | null = null;
      try {
        found = parseSearchResults(
          await execute(
            "SEARCH",
            JSON.parse(key) as SearchInput,
            controller.signal,
          ),
        );
      } catch {
        found = null;
      }
      if (!controller.signal.aborted)
        setAnswer({ key, results: found, now: Date.now() });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [execute, key, ready, retry]);

  const change = (next: Partial<Query>) => {
    const changed = { ...shown, ...next };
    setQuery(changed);
    setLimit(PAGE);
    writeQuery(changed);
  };
  const select = (
    label: string,
    value: string,
    options: Option[],
    onChange: (value: string) => void,
  ) => (
    <label>
      <span>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t("search.any")}</option>
        {value && !options.some((option) => option.id === value) ? (
          <option value={value}>{t("inboxList.chosen")}</option>
        ) : null}
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    </label>
  );
  // Marking the words in every row waits until the typing pauses.
  const marked = useDeferredValue(words);
  const latest = useRef({ change, onOpen });
  useLayoutEffect(() => {
    latest.current = { change, onOpen };
  });
  const [on] = useState(() => ({
    all: (type: SearchType) => latest.current.change({ type }),
    more: () => setLimit((value) => value + PAGE),
    open: (target: SearchTarget) => latest.current.onOpen(target),
  }));
  const total = results
    ? SEARCH_TYPES.reduce((sum, type) => sum + results[type].length, 0)
    : 0;
  return (
    <section aria-labelledby={titleId} className={styles.page}>
      <header className={styles.header}>
        <button className={styles.back} onClick={onBack} type="button">
          <MarketingIcon name="chevronstart" />
          <span className="sr-only">{t("search.back")}</span>
        </button>
        <h2 id={titleId}>{t("search.title")}</h2>
      </header>
      <label className={styles.field}>
        <MarketingIcon name="search" />
        <input
          aria-label={t("search.title")}
          autoComplete="off"
          maxLength={CONVERSATION_QUERY_LENGTH}
          onChange={(event) => change({ words: event.target.value })}
          placeholder={t("search.placeholder")}
          ref={field}
          type="search"
          value={shown.words}
        />
      </label>
      <Segmented<Shown>
        className={styles.types}
        label={t("search.show")}
        onChange={(type) => change({ type })}
        options={(["all", ...SEARCH_TYPES] as const).map((value) => ({
          value,
          label: t(`search.${value}`),
        }))}
        value={shown.type}
      />
      <div className={styles.filters}>
        {select(t("search.team"), shown.team, teams, (team) =>
          change({ team }),
        )}
        {select(t("search.tag"), shown.tag, tags, (tag) => change({ tag }))}
        <label>
          <span>{t("search.date")}</span>
          <select
            onChange={(event) =>
              change({
                days: (Number(event.target.value) || null) as SearchDays | null,
              })
            }
            value={shown.days ?? ""}
          >
            {SEARCH_DAYS.map((days) => (
              <option key={days} value={days}>
                {t("search.lastDays", { count: formatNumber(days, locale) })}
              </option>
            ))}
            <option value="">{t("search.anyTime")}</option>
          </select>
        </label>
      </div>
      <p className="sr-only" role="status">
        {!ready || failed || !current
          ? ""
          : total
            ? t("search.found", { count: formatNumber(total, locale) })
            : t("search.nothing")}
      </p>
      {!ready ? null : failed ? (
        <div className={styles.problem} role="alert">
          <IconTile filled hue="coral" icon="alert" />
          <p>{t("search.failed")}</p>
          <button
            className="button secondary"
            onClick={() => {
              setAnswer(null);
              setRetry((value) => value + 1);
            }}
            type="button"
          >
            {t("search.retry")}
          </button>
        </div>
      ) : !results ? (
        <p aria-busy="true" className={styles.loading}>
          {t("search.loading")}
        </p>
      ) : !total ? (
        current ? (
          <EmptyNote icon="search" title={t("search.nothing")} />
        ) : null
      ) : (
        <div
          aria-busy={!current || undefined}
          className={styles.results}
          data-loading={!current || undefined}
        >
          <ResultCards
            loading={!current}
            now={answer?.now ?? 0}
            onAll={on.all}
            onMore={on.more}
            onOpen={on.open}
            results={results}
            room={limit < SEARCH_LIMIT}
            titleId={titleId}
            type={shown.type}
            words={marked}
          />
        </div>
      )}
    </section>
  );
}

type Conversation = SearchResults["conversations"][number];
type Case = SearchResults["cases"][number];
type File = SearchResults["files"][number];
const conversationKey = (row: Conversation) => `${row.kind}:${row.id}`;
const caseKey = (row: Case) => row.ticket_number;
const fileKey = (row: File, index: number) => `${row.id}:${row.at}:${index}`;

/** What was found. It stays as it is while the next words are typed. */
const ResultCards = memo(function ResultCards({
  loading,
  now,
  onAll,
  onMore,
  onOpen,
  results,
  room,
  titleId,
  type: shown,
  words,
}: {
  loading: boolean;
  now: number;
  onAll: (type: SearchType) => void;
  onMore: () => void;
  onOpen: (target: SearchTarget) => void;
  results: SearchResults;
  /** The server can still return a longer list. */
  room: boolean;
  titleId: string;
  type: Shown;
  words: string;
}) {
  const { t, locale } = useI18n();
  const openTarget = (row: Conversation | File) =>
    onOpen(
      row.ticket_number
        ? { ticket: row.ticket_number }
        : { group: row.id, message: row.message_id ?? undefined },
    );
  const time = (at: string) => rowTime(at, now, locale);
  const chevron = <MarketingIcon name="chevronend" />;
  const section = (type: SearchType, list: ReactNode) =>
    results[type].length ? (
      <Card aria-labelledby={`${titleId}-${type}`} key={type}>
        <SectionHead
          action={
            results.more[type] && shown === "all" ? (
              <button
                className="text-button"
                onClick={() => onAll(type)}
                type="button"
              >
                {t("search.showAll")}
              </button>
            ) : null
          }
          id={`${titleId}-${type}`}
          title={t(`search.${type}`)}
        />
        {list}
        {shown === type && results.more[type] && room ? (
          <button
            className="button secondary"
            disabled={loading}
            {...busyButton(loading)}
            onClick={onMore}
            type="button"
          >
            {t("search.more")}
          </button>
        ) : null}
      </Card>
    ) : null;
  return (
    <>
      {section(
        "conversations",
        <WindowedList
          className={styles.rows}
          items={results.conversations}
          keyOf={conversationKey}
          row={(row) => (
            <Row
              detail={
                row.text ? (
                  <span dir="auto">
                    <Marked query={words} value={row.text} />
                  </span>
                ) : undefined
              }
              end={
                <>
                  <time dateTime={row.at}>{time(row.at)}</time>
                  {chevron}
                </>
              }
              lead={
                <Avatar
                  badge={row.kind === "group" ? "groups" : undefined}
                  initials={formatInitials(row.name, locale)}
                  name={row.name}
                />
              }
              onOpen={() => openTarget(row)}
              title={
                <span dir="auto">
                  <Marked query={words} value={row.name} />
                </span>
              }
            />
          )}
          rowHeight={64}
        />,
      )}
      {section(
        "cases",
        <WindowedList
          className={styles.rows}
          items={results.cases}
          keyOf={caseKey}
          row={(row) => (
            <Row
              detail={
                // The subject shows only when it is what matched.
                row.title.toLowerCase().includes(words.toLowerCase()) ? (
                  <span dir="auto">
                    <Marked query={words} value={row.title} />
                  </span>
                ) : (
                  <bdi>{row.team}</bdi>
                )
              }
              end={
                <>
                  <Tag
                    filled
                    hue={row.closed ? "gray" : "sky"}
                    icon={row.closed ? "check" : undefined}
                  >
                    {t(row.closed ? "search.closed" : "search.open")}
                  </Tag>
                  {chevron}
                </>
              }
              lead={<IconTile icon="cases" />}
              onOpen={() => onOpen({ ticket: row.ticket_number })}
              title={
                <bdi>
                  <Marked query={words} value={`#${row.ticket_number}`} />
                </bdi>
              }
            />
          )}
          rowHeight={64}
        />,
      )}
      {section(
        "files",
        <WindowedList
          className={styles.rows}
          items={results.files}
          keyOf={fileKey}
          row={(row) => (
            <Row
              detail={
                <>
                  <bdi>{row.name}</bdi>
                  {t("search.separator")}
                  <time dateTime={row.at}>{time(row.at)}</time>
                </>
              }
              end={chevron}
              lead={<IconTile icon="file" />}
              onOpen={() => openTarget(row)}
              title={
                <bdi>
                  <Marked query={words} value={row.filename} />
                </bdi>
              }
            />
          )}
          rowHeight={64}
        />,
      )}
    </>
  );
});
