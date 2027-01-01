"use client";
import {
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useDeferredValue,
  useMemo,
  useState,
} from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { PageActions } from "./PageActions";
import {
  Card,
  EmptyNote,
  hueFor,
  IconTile,
  Tag,
  type Hue,
} from "./design-system/kit";
import { ChannelsCatalog, type ChannelSetup } from "./channels/ChannelsCatalog";
import { groupDestination, groupHasRule, groupHasTeam } from "./groups/model";
import {
  activeBots,
  type GroupsTarget,
  phoneNumberText,
  useBotAssignments,
  useTeamNames,
} from "./number/number-sources";
import { formatNumber } from "../lib/i18n/format.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import { channelState, type ChannelTone } from "../lib/channel-state.ts";
import {
  type RecordRow,
  connectionNotReadyReasonKey,
  isDuplicateIdentityRejection,
  SectionLoading,
  Toolbar,
} from "./tenant-ui";
import styles from "./Connections.module.css";
import type { WorkspaceHealthState } from "./shell-waiting";

const ConnectedDataServices = lazy(async () => ({
  default: (await import("./customers/ConnectedDataServices"))
    .ConnectedDataServices,
}));

/** Search and the state filter appear only when the numbers no longer fit at a glance. */
const FILTERS_FROM = 6;
/** A number with more groups than this shows the rest on the groups screen. */
const GROUPS_SHOWN = 6;
const EMPTY_GROUPS: RecordRow[] = [];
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

type ConnectionPage = { rows: RecordRow[]; nextCursor: string | null };

export function Connections({
  workspaceKey,
  setups,
  rows,
  query,
  setQuery,
  open,
  onConnect,
  canConfigure,
  mutationHeaders,
  groups = EMPTY_GROUPS,
  canReadBots = false,
  openBots,
  openGroups,
  workspaceHealth = "working",
  nextCursor = null,
  loadPage,
}: {
  workspaceKey: string;
  setups?: readonly ChannelSetup[];
  rows: RecordRow[];
  query: string;
  setQuery: (q: string) => void;
  open: (id: string) => void;
  onConnect?: () => void;
  canConfigure: boolean;
  mutationHeaders: Record<string, string>;
  /** The groups the workspace already loaded. */
  groups?: RecordRow[];
  /** Names the bot that answers private chats. */
  canReadBots?: boolean;
  openBots?: () => void;
  /** Opens one group, the "Add a group" step, or the groups of one number. */
  openGroups?: (target: GroupsTarget) => void;
  workspaceHealth?: WorkspaceHealthState;
  nextCursor?: string | null;
  loadPage?: (cursor: string | null) => Promise<ConnectionPage>;
}) {
  const { t } = useI18n();
  const [pageState, setPageState] = useState<{
    source: RecordRow[];
    rows: RecordRow[];
    cursor: string | null;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const currentPage = pageState?.source === rows ? pageState : null;
  const displayedRows = loadPage && currentPage ? currentPage.rows : rows;
  const cursor = loadPage && currentPage ? currentPage.cursor : nextCursor;
  const loadMore = useCallback(async () => {
    if (!loadPage || !cursor || loadingMore) return;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const page = await loadPage(cursor);
      setPageState((current) => {
        const currentRows = current?.source === rows ? current.rows : rows;
        const known = new Set(currentRows.map((row) => String(row.id)));
        return {
          source: rows,
          rows: [
            ...currentRows,
            ...page.rows.filter((row) => !known.has(String(row.id))),
          ],
          cursor: page.nextCursor,
        };
      });
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadPage, loadingMore, rows]);
  const bots = useBotAssignments(canReadBots);
  const teamNames = useTeamNames(
    groups.some((row) => /^\d+$/u.test(String(row.zammad_group ?? ""))) ||
      Boolean(bots?.length),
    workspaceHealth,
  );
  const [state, setState] = useState("ALL");
  const deferredQuery = useDeferredValue(query);
  const filterable = displayedRows.length >= FILTERS_FROM;
  const states = useMemo(
    () => [...new Set(displayedRows.map((row) => stateOf(row).id))].sort(),
    [displayedRows],
  );
  // A filter whose option disappeared after a state change falls back to "All" instead of hiding every row.
  const activeState = filterable && states.includes(state) ? state : "ALL";
  const search = filterable ? deferredQuery.trim().toLowerCase() : "";
  const kind = useCallback(
    (row: RecordRow) =>
      t(isOfficial(row) ? "channels.kind.official" : "channels.kind.phone"),
    [t],
  );
  const groupsByConnection = useMemo(() => {
    const grouped = new Map<string, RecordRow[]>();
    for (const group of groups) {
      const key = String(group.connection_id ?? "");
      const existing = grouped.get(key);
      if (existing) existing.push(group);
      else grouped.set(key, [group]);
    }
    return grouped;
  }, [groups]);
  const botsByConnection = useMemo(
    () =>
      new Map(
        displayedRows.map((row) => [
          String(row.id),
          activeBots(bots, String(row.id)),
        ]),
      ),
    [bots, displayedRows],
  );
  const filtered = useMemo(
    () =>
      displayedRows.filter(
        (row) =>
          (activeState === "ALL" || stateOf(row).id === activeState) &&
          `${row.name} ${row.phone ?? ""} ${phoneNumberText(row.phone)} ${kind(row)}`
            .toLowerCase()
            .includes(search),
      ),
    [activeState, displayedRows, kind, search],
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
          <Toolbar
            query={query}
            setQuery={setQuery}
            placeholder={t("tenant.connections.search")}
          >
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
          </Toolbar>
        ) : null}
        {filtered.length ? (
          <>
            <div aria-hidden="true" className={styles.columns}>
              <span>{t("channels.columns.conversations")}</span>
              <span>{t("channels.columns.handledBy")}</span>
              <span>{t("channels.columns.team")}</span>
            </div>
            <ul className={styles.list}>
              {filtered.map((row) => {
                const rowId = String(row.id);
                return (
                  <NumberCard
                    key={rowId}
                    row={row}
                    kind={kind(row)}
                    canConfigure={canConfigure}
                    open={open}
                    groups={groupsByConnection.get(rowId) ?? EMPTY_GROUPS}
                    bots={botsByConnection.get(rowId) ?? null}
                    teamNames={teamNames}
                    openBots={openBots}
                    openGroups={openGroups}
                  />
                );
              })}
            </ul>
            {loadPage && cursor ? (
              <div className={styles.pagination}>
                <button
                  className="button secondary"
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {t(
                    loadingMore
                      ? "tenant.connections.loadingMore"
                      : "tenant.connections.loadMore",
                  )}
                </button>
                {loadError ? (
                  <p className={styles.loadError} role="alert">
                    {t("common.errors.generic")}
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <Card as="div">
            <EmptyNote
              icon={displayedRows.length ? "search" : "phone"}
              title={t(
                displayedRows.length ? "channels.noMatch" : "channels.empty",
              )}
            />
          </Card>
        )}
      </section>
      <ChannelsCatalog
        key={workspaceKey}
        workspaceKey={workspaceKey}
        canConfigure={canConfigure}
        setups={setups}
        refreshKey={rows}
      />
      <Suspense fallback={<SectionLoading />}>
        <ConnectedDataServices
          canWrite={canConfigure}
          mutationHeaders={mutationHeaders}
        />
      </Suspense>
    </div>
  );
}

const NumberCard = memo(function NumberCard({
  row,
  kind,
  canConfigure,
  open,
  groups,
  bots,
  teamNames,
  openBots,
  openGroups,
}: {
  row: RecordRow;
  kind: string;
  canConfigure: boolean;
  open: (id: string) => void;
  groups: RecordRow[];
  bots: RecordRow[] | null;
  teamNames: ReadonlyMap<string, string>;
  openBots?: () => void;
  openGroups?: (target: GroupsTarget) => void;
}) {
  const { t, locale } = useI18n();
  const id = String(row.id);
  const openSelf = useCallback(() => open(id), [id, open]);
  const name = String(row.name);
  const state = stateOf(row);
  const action = canConfigure ? state.action : null;
  const groupCount = Number(row.group_count ?? 0);
  const duplicate = isDuplicateIdentityRejection(row.action_reason);
  const note = duplicate
    ? t("tenant.connection.guidance.duplicateRemoved.body")
    : state.id === "notReady"
      ? t(connectionNotReadyReasonKey(row))
      : state.action === "reconnect" && !canConfigure
        ? t("tenant.connections.actionRequiredBody")
        : null;
  const team = (value: unknown) => {
    const label = groupDestination(value, t, teamNames);
    return <Tag hue={hueFor(label)}>{label}</Tag>;
  };
  const bot = bots?.[0];
  return (
    <Card as="li" className={styles.card} flush>
      <div className={styles.head}>
        <IconTile filled hue={HUES[state.tone]} icon="phone" />
        <div className={styles.text}>
          <button
            className={styles.name}
            type="button"
            data-connection-action={id}
            aria-label={t("tenant.connections.viewNamed", { name })}
            onClick={openSelf}
          >
            <bdi>{name}</bdi>
          </button>
          <p className={styles.meta}>
            <bdi dir={row.phone ? "ltr" : undefined}>
              {row.phone
                ? phoneNumberText(row.phone)
                : t("tenant.connection.numberPending")}
            </bdi>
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
                  : "alert"
            }
          >
            {t(`channels.state.${state.id}`)}
          </Tag>
          {isOfficial(row) ? <span className={styles.kind}>{kind}</span> : null}
          {action ? (
            <button
              className="button primary"
              type="button"
              aria-label={t(`channels.action.${action}Named`, { name })}
              onClick={openSelf}
            >
              {t(`channels.action.${action}`)}
            </button>
          ) : canConfigure &&
            openGroups &&
            state.id === "working" &&
            !isOfficial(row) ? (
            <button
              className={`button icon-action ${styles.add}`}
              type="button"
              aria-label={t("channels.addGroupNamed", { name })}
              onClick={() => openGroups({ connection: id, add: true })}
            >
              <MarketingIcon name="plus" />
              {t("groupSetup.add.title")}
            </button>
          ) : null}
        </div>
      </div>
      <Route
        icon="user"
        label={t("number.privateChats")}
        name={t("channels.privateChatsNamed", { name })}
        open={openBots ?? openSelf}
        handledBy={
          bot ? (
            <Tag hue="violet" icon="bot">
              {String(bot.flow_name ?? "")}
            </Tag>
          ) : bots ? (
            <Tag>{t("number.noBot")}</Tag>
          ) : null
        }
        team={bot?.zammad_group_id ? team(bot.zammad_group_id) : null}
      />
      {groups.slice(0, GROUPS_SHOWN).map((group) => (
        <Route
          key={String(group.id)}
          icon="people"
          label={<bdi dir="auto">{String(group.name)}</bdi>}
          open={
            openGroups &&
            (() =>
              openGroups({
                connection: id,
                group: String(group.id),
                focusTeam: !groupHasTeam(group),
              }))
          }
          handledBy={
            groupHasRule(group) ? (
              <Tag icon="tag">{String(group.rule_name)}</Tag>
            ) : (
              <Tag>{t("tenant.group.destinationNotConfigured")}</Tag>
            )
          }
          team={
            groupHasTeam(group) ? (
              team(group.zammad_group)
            ) : (
              <Tag filled hue="amber" icon="alert">
                {t(
                  canConfigure ? "groupSetup.chooseTeam" : "groupSetup.noTeam",
                )}
              </Tag>
            )
          }
        />
      ))}
      {groupCount > Math.min(groups.length, GROUPS_SHOWN) && openGroups ? (
        <button
          className={styles.all}
          type="button"
          onClick={() => openGroups({ connection: id })}
        >
          {t(`channels.allGroups.${pluralCategory(locale, groupCount)}`, {
            count: formatNumber(groupCount, locale),
          })}
        </button>
      ) : null}
    </Card>
  );
});

/** One kind of conversation on a number: what it is, what handles it, and the team it goes to. */
function Route({
  handledBy,
  icon,
  label,
  name,
  open,
  team,
}: {
  handledBy: ReactNode;
  icon: "user" | "people";
  label: ReactNode;
  /** The accessible name where the visible label repeats on every number. */
  name?: string;
  open?: () => void;
  team: ReactNode;
}) {
  return (
    <div className={styles.route}>
      <IconTile icon={icon} />
      {open ? (
        <button
          aria-label={name}
          className={styles.routeName}
          onClick={open}
          type="button"
        >
          {label}
        </button>
      ) : (
        <b className={styles.routeName}>{label}</b>
      )}
      <span className={styles.tags}>
        <i aria-hidden="true" className={styles.line} />
        <span className={styles.handled}>{handledBy}</span>
        <i aria-hidden="true" className={styles.line} />
        <span className={styles.team}>{team}</span>
      </span>
      {open ? <MarketingIcon name="chevronend" /> : null}
    </div>
  );
}
