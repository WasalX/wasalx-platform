"use client";

import { useEffect, useMemo, useState } from "react";
import {
  availableInboxChannels,
  channelText,
} from "../../lib/channels-catalog";
import {
  DEFAULT_CONVERSATION_FILTERS,
  activeFilterCount,
  type ConversationFilters,
} from "../../lib/conversation-list";
import type { Conversation } from "../../lib/conversations-contract";
import type { WaitingSummary } from "../../lib/reports-contract";
import type { StartConversationOptions } from "../../lib/start-conversation-contract";
import type { TagList } from "../../lib/tags-contract";
import { useI18n } from "../I18nProvider";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import styles from "./ConversationList.module.css";

type Option = { id: string; name: string };
type Options = { teams: Option[]; numbers: Option[]; tags: Option[] };

function merged(...lists: Option[][]) {
  const known = new Map<string, Option>();
  for (const item of lists.flat())
    if (!known.has(item.id)) known.set(item.id, item);
  return [...known.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function ConversationFilterPanel({
  basic,
  channels,
  execute,
  filters,
  id,
  onChange,
  rows,
}: {
  /** The server lists cases only: channel and closed still work. */
  basic: boolean;
  channels: ReturnType<typeof availableInboxChannels>;
  execute: WorkspaceExecutor;
  filters: ConversationFilters;
  id: string;
  onChange: (filters: ConversationFilters) => void;
  rows: readonly Conversation[];
}) {
  const { t, locale } = useI18n();
  const [loaded, setLoaded] = useState<Options>({
    teams: [],
    numbers: [],
    tags: [],
  });
  useEffect(() => {
    if (basic) return;
    const controller = new AbortController();
    const load = <T,>(operation: string, use: (value: T) => Partial<Options>) =>
      void execute<T>(operation, {}, controller.signal)
        .then((value) => {
          const next = use(value);
          if (!controller.signal.aborted)
            setLoaded((current) => ({ ...current, ...next }));
        })
        // The loaded conversations still offer their own teams, numbers and tags.
        .catch(() => undefined);
    load<WaitingSummary>("WAITING_SUMMARY", (value) => ({
      teams: value.teams.map(({ id, name }) => ({ id, name })),
    }));
    load<StartConversationOptions>("CONVERSATION_START_OPTIONS", (value) => ({
      numbers: value.connections.map(({ id, name }) => ({ id, name })),
    }));
    load<TagList>("TAG_LIST", (value) => ({
      tags: value.items.map(({ name }) => ({ id: name, name })),
    }));
    return () => controller.abort();
  }, [basic, execute]);
  const options = useMemo<Options>(
    () => ({
      teams: merged(
        loaded.teams,
        rows.flatMap((row) =>
          row.team_id && row.team ? [{ id: row.team_id, name: row.team }] : [],
        ),
      ),
      numbers: merged(
        loaded.numbers,
        rows.flatMap((row) =>
          row.connection_id && row.connection_name
            ? [{ id: row.connection_id, name: row.connection_name }]
            : [],
        ),
      ),
      tags: merged(
        loaded.tags,
        rows.flatMap((row) => row.tags.map((tag) => ({ id: tag, name: tag }))),
        filters.tag ? [{ id: filters.tag, name: filters.tag }] : [],
      ),
    }),
    [filters.tag, loaded, rows],
  );

  const channelOptions = useMemo<Option[]>(
    () =>
      availableInboxChannels([], filters.channel, channels).map((id) => ({
        id,
        name: channelText[locale](`channels.type.${id}`),
      })),
    [channels, filters.channel, locale],
  );

  const chip = (label: string, on: boolean, next: ConversationFilters) => (
    <button
      aria-pressed={on}
      className={styles.chip}
      onClick={() => onChange(next)}
      type="button"
    >
      {label}
    </button>
  );
  const kind = (value: NonNullable<ConversationFilters["kind"]>) => ({
    ...filters,
    kind: filters.kind === value ? null : value,
  });
  const select = (
    label: string,
    key: "channel" | "team" | "number" | "tag",
    list: Option[],
  ) => (
    <label className={styles.field}>
      <span>{label}</span>
      <select
        onChange={(event) =>
          onChange({ ...filters, [key]: event.target.value || null })
        }
        value={filters[key] ?? ""}
      >
        <option value="">{t("inboxList.any")}</option>
        {filters[key] && !list.some((item) => item.id === filters[key]) ? (
          <option value={filters[key]}>{t("inboxList.chosen")}</option>
        ) : null}
        {list.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <section
      aria-label={t("inboxList.filter")}
      className={styles.filterPanel}
      id={id}
    >
      <div className={styles.chips}>
        {basic ? null : (
          <>
            {chip(t("inboxList.unassigned"), filters.unassigned, {
              ...filters,
              unassigned: !filters.unassigned,
            })}
            {chip(
              t("inboxList.private"),
              filters.kind === "private",
              kind("private"),
            )}
            {chip(
              t("inboxList.groups"),
              filters.kind === "group",
              kind("group"),
            )}
            {chip(
              t("inboxList.email"),
              filters.kind === "email",
              kind("email"),
            )}
          </>
        )}
        {chip(t("inboxList.closed"), filters.closed, {
          ...filters,
          closed: !filters.closed,
        })}
      </div>
      <div className={styles.fields}>
        {select(
          channelText[locale]("inboxList.channel"),
          "channel",
          channelOptions,
        )}
        {basic ? null : (
          <>
            {select(t("inboxList.team"), "team", options.teams)}
            {select(t("inboxList.number"), "number", options.numbers)}
            {select(t("inboxList.tag"), "tag", options.tags)}
          </>
        )}
      </div>
      {activeFilterCount(filters) ? (
        <button
          className="text-button"
          onClick={() =>
            onChange({ ...DEFAULT_CONVERSATION_FILTERS, view: filters.view })
          }
          type="button"
        >
          {t("inboxList.clearFilters")}
        </button>
      ) : null}
    </section>
  );
}
