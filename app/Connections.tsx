"use client";
import { lazy, Suspense, useState } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { PageActions } from "./PageActions";
import { Card, EmptyNote, IconTile, Tag, type Hue } from "./design-system/kit";
import { formatNumber } from "../lib/i18n/format.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import { channelState, type ChannelTone } from "../lib/channel-state.ts";
import {
  type RecordRow,
  connectionNotReadyReasonKey,
  isDuplicateIdentityRejection,
  RelativeTime,
  SectionLoading,
} from "./tenant-ui";
import styles from "./Connections.module.css";

const ConnectedDataServices = lazy(async () => ({
  default: (await import("./ClientRouting")).ConnectedDataServices,
}));

/** Search and the state filter appear only when the numbers no longer fit at a glance. */
const FILTERS_FROM = 6;
const HUES: Record<ChannelTone, Hue> = {
  success: "teal",
  warning: "amber",
  danger: "coral",
  neutral: "gray",
};
const isOfficial = (row: RecordRow) =>
  String(row.provider).toLowerCase() === "meta";
const stateOf = (row: RecordRow) =>
  channelState(row, isDuplicateIdentityRejection(row.action_reason));

export function Connections({
  rows,
  query,
  setQuery,
  open,
  onConnect,
  canConfigure,
  mutationHeaders,
}: {
  rows: RecordRow[];
  query: string;
  setQuery: (q: string) => void;
  open: (id: string) => void;
  onConnect?: () => void;
  canConfigure: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { t } = useI18n();
  const [state, setState] = useState("ALL");
  const filterable = rows.length >= FILTERS_FROM;
  const states = [...new Set(rows.map((row) => stateOf(row).id))].sort();
  // A filter whose option disappeared after a state change falls back to "All" instead of hiding every row.
  const activeState = filterable && states.includes(state) ? state : "ALL";
  const search = filterable ? query.trim().toLowerCase() : "";
  const kind = (row: RecordRow) =>
    t(isOfficial(row) ? "channels.kind.official" : "channels.kind.phone");
  const filtered = rows.filter(
    (row) =>
      (activeState === "ALL" || stateOf(row).id === activeState) &&
      `${row.name} ${row.phone ?? ""} ${kind(row)}`
        .toLowerCase()
        .includes(search),
  );
  return (
    <div className={styles.page}>
      {canConfigure && onConnect ? (
        <PageActions>
          <button
            className="button primary icon-action connect-number-action"
            type="button"
            aria-label={t("tenant.connections.connect")}
            title={t("tenant.connections.connect")}
            onClick={onConnect}
          >
            <MarketingIcon name="plus" />
            <span className="connect-number-action-label">
              {t("tenant.connections.connect")}
            </span>
          </button>
        </PageActions>
      ) : null}
      <section
        className={styles.numbers}
        aria-labelledby="messaging-connections-title"
      >
        <h2 id="messaging-connections-title" className="sr-only">
          {t("tenant.connections.messagingTitle")}
        </h2>
        {filterable ? (
          <div className={styles.filters}>
            <div className="search">
              <MarketingIcon name="search" />
              <input
                aria-label={t("tenant.connections.search")}
                placeholder={t("tenant.connections.search")}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <select
              aria-label={t("tenant.connections.filterState")}
              className="filter-button"
              value={activeState}
              onChange={(event) => setState(event.target.value)}
            >
              <option value="ALL">{t("tenant.connections.allStates")}</option>
              {states.map((value) => (
                <option key={value} value={value}>
                  {t(`channels.state.${value}`)}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {filtered.length ? (
          <ul className={styles.list}>
            {filtered.map((row) => (
              <NumberCard
                key={String(row.id)}
                row={row}
                kind={kind(row)}
                canConfigure={canConfigure}
                open={() => open(String(row.id))}
              />
            ))}
          </ul>
        ) : (
          <Card as="div">
            <EmptyNote
              icon={rows.length ? "search" : "phone"}
              title={t(rows.length ? "channels.noMatch" : "channels.empty")}
            />
          </Card>
        )}
      </section>
      <Suspense fallback={<SectionLoading />}>
        <ConnectedDataServices
          canWrite={canConfigure}
          mutationHeaders={mutationHeaders}
        />
      </Suspense>
    </div>
  );
}

function NumberCard({
  row,
  kind,
  canConfigure,
  open,
}: {
  row: RecordRow;
  kind: string;
  canConfigure: boolean;
  open: () => void;
}) {
  const { t, locale } = useI18n();
  const id = String(row.id);
  const name = String(row.name);
  const state = stateOf(row);
  const action = canConfigure ? state.action : null;
  const groups = Number(row.group_count ?? 0);
  const duplicate = isDuplicateIdentityRejection(row.action_reason);
  const note = duplicate
    ? t("tenant.connection.guidance.duplicateRemoved.body")
    : state.id === "notReady"
      ? t(connectionNotReadyReasonKey(row))
      : state.action === "reconnect" && !canConfigure
        ? t("tenant.connections.actionRequiredBody")
        : null;
  return (
    <Card as="li" className={styles.card}>
      <IconTile filled hue={HUES[state.tone]} icon="phone" />
      <div className={styles.text}>
        <button
          className={styles.name}
          type="button"
          data-connection-action={id}
          aria-label={t("tenant.connections.viewNamed", { name })}
          onClick={open}
        >
          <bdi>{name}</bdi>
        </button>
        <p className={styles.meta}>
          <bdi dir={row.phone ? "ltr" : undefined}>
            {row.phone
              ? String(row.phone)
              : t("tenant.connection.numberPending")}
          </bdi>
          {groups > 0 || !isOfficial(row) ? (
            <span>
              {t(`channels.groups.${pluralCategory(locale, groups)}`, {
                count: formatNumber(groups, locale),
              })}
            </span>
          ) : null}
          <span>
            {row.last_event_at ? (
              <>
                {t("channels.lastActivity")}{" "}
                <RelativeTime value={row.last_event_at} pastOnly />
              </>
            ) : (
              t("channels.noActivity")
            )}
          </span>
        </p>
        {note ? (
          <p className={styles.note} data-tone={state.tone}>
            {note}
          </p>
        ) : null}
      </div>
      <div className={styles.end}>
        <Tag
          className={state.tone === "success" ? styles.working : undefined}
          filled
          hue={HUES[state.tone]}
          icon={
            state.tone === "success"
              ? "check"
              : state.tone === "neutral"
                ? undefined
                : "info"
          }
        >
          {t(`channels.state.${state.id}`)}
        </Tag>
        <Tag className={styles.kind} hue={isOfficial(row) ? "sky" : "teal"}>
          {kind}
        </Tag>
        {action ? (
          <button
            className="button primary"
            type="button"
            aria-label={t(`channels.action.${action}Named`, { name })}
            onClick={open}
          >
            {t(`channels.action.${action}`)}
          </button>
        ) : null}
      </div>
    </Card>
  );
}
