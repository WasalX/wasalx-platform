"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  actionItems,
  botItems,
  eventItems,
  LIBRARY_KINDS,
  readLibraryPages,
  routingItems,
  ruleItems,
  type LibraryItem,
  type LibraryKind,
} from "../lib/automation-library";
import type { TriggerRule } from "../lib/domain";
import { formatList, formatNumber, isolate } from "../lib/i18n/format.ts";
import type { Locale } from "../lib/i18n/locales.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import {
  Card,
  EmptyNote,
  IconTile,
  Segmented,
  Tag,
  type Hue,
} from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { MarketingIcon, type IconName } from "./MarketingIcon";
import { PageActions } from "./PageActions";
import type { RecordRow, TenantTranslator } from "./tenant-ui";
import {
  isCurrentUrlView,
  readUrlEnumParam,
  readUrlQueryParam,
  readWindowSearch,
  syncUrlViewParams,
} from "./url-view-state";
import { useVisibleRefresh } from "./use-visible-refresh";
import styles from "./AutomationLibrary.module.css";

export type AutomationView = "automation" | "rules" | "routing" | "plugins";
type Open = (
  view: AutomationView,
  target?: { tab?: string; id?: string },
) => void;

const KINDS: Record<
  LibraryKind,
  {
    icon: IconName;
    hue: Hue;
    create: { view: AutomationView; tab?: string };
  }
> = {
  bot: { icon: "bot", hue: "violet", create: { view: "automation" } },
  rule: { icon: "tag", hue: "sky", create: { view: "rules", tab: "new" } },
  client: { icon: "user", hue: "pink", create: { view: "routing" } },
  message: {
    icon: "message",
    hue: "teal",
    create: { view: "automation", tab: "ticket-events" },
  },
  action: { icon: "file", hue: "lime", create: { view: "plugins" } },
};

type Filter = LibraryKind | "all";
const FILTERS: readonly Filter[] = ["all", ...LIBRARY_KINDS];

type Source = "flows" | "events" | "routing" | "actions";
/** null: still loading. A failed refresh keeps the rows that were read before. */
type Loaded = { rows: RecordRow[] | null; failed: boolean };
type Sources = Record<Source, Loaded> & { clients: number | null };
const nothing: Loaded = { rows: null, failed: false };

async function readJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

const readers: Record<Source, (signal?: AbortSignal) => Promise<RecordRow[]>> =
  {
    flows: (signal) => readLibraryPages("/api/bot-flows/catalog", signal),
    events: async (signal) =>
      (
        await readJson<{ bindings: RecordRow[] }>(
          "/api/bot-flows/ticket-events",
          signal,
        )
      ).bindings,
    routing: (signal) =>
      readLibraryPages("/api/client-routing/catalog", signal),
    actions: (signal) =>
      readLibraryPages("/api/bot-flows/actions/catalog", signal),
  };

export function librarySentence(
  { sentence }: Pick<LibraryItem, "sentence">,
  locale: Locale,
  t: TenantTranslator,
) {
  return t(sentence.key, {
    ...(sentence.values?.text === undefined
      ? {}
      : { text: isolate(sentence.values.text) }),
    ...(sentence.digits === undefined
      ? {}
      : { digits: formatNumber(sentence.digits, locale) }),
  });
}

export function counted(
  of: "numbers" | "groups" | "clients",
  count: number,
  locale: Locale,
  t: TenantTranslator,
) {
  return t(`library.count.${of}.${pluralCategory(locale, count)}`, {
    count: formatNumber(count, locale),
  });
}

export function AutomationLibrary({
  canWrite,
  groups,
  open,
  rules,
  views,
}: {
  canWrite: boolean;
  connections: RecordRow[];
  rules: TriggerRule[];
  /** Adds "3 groups" to each case rule. */
  groups?: RecordRow[];
  open: Open;
  /** The sections this person may open; each keeps its own tools. */
  views: readonly string[];
}) {
  const { locale, t } = useI18n();
  const [sources, setSources] = useState<Sources>({
    flows: nothing,
    events: nothing,
    routing: nothing,
    actions: nothing,
    clients: null,
  });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const load = useCallback(async (signal?: AbortSignal) => {
    const clients = async (versions: RecordRow[]) => {
      const active = versions.find((row) => row.state === "ACTIVE");
      if (!active) return null;
      const detail = await readJson<{ definition?: { clients?: unknown } }>(
        `/api/client-routing/${encodeURIComponent(String(active.id))}`,
        signal,
      ).catch(() => null);
      const list = detail?.definition?.clients;
      return Array.isArray(list) ? list.length : null;
    };
    await Promise.all(
      (Object.keys(readers) as Source[]).map(async (source) => {
        try {
          const rows = await readers[source](signal);
          const count = source === "routing" ? await clients(rows) : null;
          if (signal?.aborted) return;
          setSources((current) => ({
            ...current,
            [source]: { rows, failed: false },
            ...(source === "routing" ? { clients: count } : {}),
          }));
        } catch {
          if (signal?.aborted) return;
          setSources((current) => ({
            ...current,
            [source]: { rows: current[source].rows, failed: true },
          }));
        }
      }),
    );
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load(controller.signal);
    });
    return () => controller.abort();
  }, [load]);
  useVisibleRefresh(load);

  useEffect(() => {
    const restore = () => {
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "library")) return;
      setQuery(readUrlQueryParam(search));
      setFilter(readUrlEnumParam(search, "filter", FILTERS, "all"));
    };
    queueMicrotask(restore);
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  const items = useMemo(() => {
    const { actions, clients, events, flows, routing } = sources;
    return [
      ...botItems(flows.rows ?? []),
      ...ruleItems(rules, groups),
      ...routingItems(routing.rows ?? [], clients),
      ...eventItems(flows.rows ?? [], events.rows),
      ...actionItems(actions.rows ?? []),
    ].map((item) => ({
      ...item,
      title: item.name ?? t("library.clientTeams"),
      line: librarySentence(item, locale, t),
    }));
  }, [groups, locale, rules, sources, t]);
  const words = query.trim().toLocaleLowerCase(locale);
  const shown = items.filter(
    (item) =>
      (filter === "all" || item.kind === filter) &&
      `${item.title}\n${item.line}\n${t(`library.kind.${item.kind}`)}`
        .toLocaleLowerCase(locale)
        .includes(words),
  );
  const section =
    filter === "all"
      ? null
      : filter === "message"
        ? KINDS.message.create
        : { view: KINDS[filter].create.view };
  const names = Object.keys(readers) as Source[];
  const loading = names.some(
    (source) => sources[source].rows === null && !sources[source].failed,
  );
  // Group settings only matter once there is a message to switch on or off.
  const failed = names.filter(
    (source) =>
      sources[source].failed &&
      (source !== "events" || items.some((item) => item.kind === "message")),
  );

  return (
    <div className={styles.library}>
      {canWrite ? (
        <PageActions>
          <NewMenu open={open} />
        </PageActions>
      ) : null}
      <div className={styles.bar}>
        <label className={styles.search}>
          <MarketingIcon name="search" />
          <input
            aria-label={t("library.search")}
            onChange={(event) => {
              setQuery(event.target.value);
              syncUrlViewParams({ q: event.target.value.trim() }, "library");
            }}
            placeholder={t("library.search")}
            type="search"
            value={query}
          />
        </label>
        <Segmented<Filter>
          className={styles.filters}
          label={t("library.filter")}
          onChange={(value) => {
            setFilter(value);
            syncUrlViewParams(
              { filter: value === "all" ? null : value },
              "library",
              "push",
            );
          }}
          options={FILTERS.map((value) => ({
            value,
            label: t(`library.filter.${value}`),
          }))}
          value={filter}
        />
      </div>
      {section && filter !== "all" && views.includes(section.view) ? (
        <button
          className={`text-button ${styles.manage}`}
          onClick={() =>
            open(
              section.view,
              "tab" in section ? { tab: section.tab } : undefined,
            )
          }
          type="button"
        >
          {t(`library.manage.${filter}`)}
          <MarketingIcon name="chevronend" />
        </button>
      ) : null}
      {failed.length ? (
        <div className="settings-feedback error" role="alert">
          <span>!</span>
          <p>
            {t("library.sourceFailed", {
              sources: formatList(
                failed.map((source) => t(`library.source.${source}`)),
                locale,
              ),
            })}
          </p>
          <button
            className="button small"
            onClick={() => void load()}
            type="button"
          >
            {t("common.actions.retry")}
          </button>
        </div>
      ) : null}
      <Card aria-label={t("library.list")} className={styles.card} flush>
        {shown.length ? (
          <>
            <div aria-hidden="true" className={styles.head}>
              <span>{t("library.column.name")}</span>
              <span>{t("library.column.type")}</span>
              <span>{t("library.column.usedIn")}</span>
              <span>{t("library.column.status")}</span>
            </div>
            <ul className={styles.list}>
              {shown.map((item) => (
                <li className={styles.item} key={item.id}>
                  <span className={styles.name}>
                    <IconTile icon={KINDS[item.kind].icon} />
                    <button
                      className={styles.open}
                      onClick={() =>
                        open(item.target.view, {
                          ...(item.target.tab ? { tab: item.target.tab } : {}),
                          ...(item.target.id ? { id: item.target.id } : {}),
                        })
                      }
                      type="button"
                    >
                      <bdi>{item.title}</bdi>
                    </button>
                  </span>
                  <span>
                    <Tag
                      hue={KINDS[item.kind].hue}
                      icon={KINDS[item.kind].icon}
                    >
                      {t(`library.kind.${item.kind}`)}
                    </Tag>
                  </span>
                  <span className={styles.used}>
                    {item.used === null
                      ? null
                      : item.used.of === "allGroups"
                        ? t("library.allGroups")
                        : counted(item.used.of, item.used.count, locale, t)}
                  </span>
                  <span className={styles.status}>
                    {item.state === "on" ? (
                      <span className={styles.on}>
                        <MarketingIcon name="check" />
                        {t("library.state.on")}
                      </span>
                    ) : item.state === "off" ? (
                      <Tag className={styles.off}>{t("library.state.off")}</Tag>
                    ) : null}
                    {item.draft || item.state === "draft" ? (
                      <Tag filled hue="amber">
                        {t("library.state.draft")}
                      </Tag>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : loading ? null : items.length ? (
          <EmptyNote icon="search" title={t("library.noMatch")} />
        ) : failed.length ? null : (
          <EmptyNote icon="bolt" title={t("library.empty")} />
        )}
        {loading ? (
          <p className={styles.loading} role="status">
            {t("library.loading")}
          </p>
        ) : null}
      </Card>
    </div>
  );
}

function NewMenu({ open }: { open: Open }) {
  const { t } = useI18n();
  const [shown, setShown] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!shown) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setShown(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [shown]);
  const move = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      setShown(false);
      trigger.current?.focus();
      return;
    }
    if (event.key === "Tab") return setShown(false);
    const entries = [
      ...root.current!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: (at + 1) % entries.length,
      ArrowUp: (at - 1 + entries.length) % entries.length,
      Home: 0,
      End: entries.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    entries[next]?.focus();
  };
  return (
    <div className={styles.new} ref={root}>
      <button
        aria-expanded={shown}
        aria-haspopup="menu"
        className="button primary icon-action"
        onClick={() => setShown(!shown)}
        ref={trigger}
        type="button"
      >
        <MarketingIcon name="plus" />
        <span className={styles.newLabel}>{t("library.new")}</span>
      </button>
      {shown ? (
        <div
          aria-label={t("library.new")}
          className={styles.menu}
          onKeyDown={move}
          role="menu"
          tabIndex={-1}
        >
          {LIBRARY_KINDS.map((kind) => (
            <button
              key={kind}
              onClick={() => {
                setShown(false);
                const { tab, view } = KINDS[kind].create;
                open(view, tab ? { tab } : undefined);
              }}
              role="menuitem"
              tabIndex={-1}
              type="button"
            >
              <IconTile hue={KINDS[kind].hue} icon={KINDS[kind].icon} />
              {t(`library.create.${kind}`)}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
