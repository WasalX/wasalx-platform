"use client";

import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  appendBotConversationEventPage,
  botConversationTicketNumber,
  fetchBotConversationEventPage,
  isAbortError,
  refreshBotConversationEventPage,
  type BotConversationEventPage,
} from "../../lib/bot-conversations";
import { formatNumber, formatPastRelativeTime } from "../../lib/i18n/format";
import { Card, EmptyNote, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { RecordHead, RecordPage, RecordSheet } from "../RecordPage";
import { ScrollRegion, SectionLoading } from "../tenant-ui";
import { useVisibleRefresh } from "../use-visible-refresh";
import { flowDefinition, workflowEventLabel } from "./bot-text";
import { workflowStepLabel } from "./editor/flow-model";
import { formatTime, isolate, type Row } from "./shared";
import styles from "./bots.module.css";

const MetaThreadControl = lazy(async () => ({
  default: (await import("../MetaRouting")).MetaThreadControl,
}));

const CHAT_WINDOW_STEP = 60;

export type BotCommand =
  "RESUME_BOT" | "RETRY_ACTION" | "HANDOFF_TO_HUMAN" | "CLOSE";

const failedEvents = new Set(["ACTION_FAILED", "ACTION_OUTCOME_UNKNOWN"]);

/** What an operator may do now; the server fences and checks each command again. */
export function conversationNeeds(row: Row) {
  const failed =
    row.state === "HANDOFF_PENDING" && row.handoff_state === "FAILED_TERMINAL";
  const retryable =
    failed ||
    (row.state === "HANDOFF_PENDING" &&
      row.handoff_state === "FAILED_RETRYABLE");
  const unknown =
    row.state === "ACTION_PENDING" && row.action_state === "OUTCOME_UNKNOWN";
  const operable = row.state === "HUMAN" || failed || unknown;
  return { operable, retryable, unknown };
}

function ConversationState({ row }: { row: Row }) {
  const { t } = useI18n();
  const { retryable, unknown } = conversationNeeds(row);
  if (retryable || unknown)
    return (
      <Tag filled hue="coral" icon="alert">
        {t(
          retryable
            ? "botList.chat.state.handoverFailed"
            : "botList.chat.state.actionUnclear",
        )}
      </Tag>
    );
  if (row.state === "HUMAN")
    return <Tag hue="pink">{t("botList.chat.state.person")}</Tag>;
  if (row.state === "BOT")
    return (
      <Tag hue="violet" icon="bot">
        {t("botList.chat.state.bot")}
      </Tag>
    );
  if (row.state === "HANDOFF_PENDING" || row.state === "ACTION_PENDING")
    return (
      <Tag hue="amber">
        {t(
          row.state === "HANDOFF_PENDING"
            ? "botList.chat.state.handingOver"
            : "botList.chat.state.actionRunning",
        )}
      </Tag>
    );
  return (
    <Tag filled hue="gray">
      {t("botList.chat.state.closed")}
    </Tag>
  );
}

export function BotChats({
  workspaceId,
  openTicket,
  mutationHeaders,
  rows,
  flows,
  now,
  nextCursor,
  loadingMore,
  paginationError,
  paginationNotice,
  loadMore,
  canOperate,
  saving,
  mutate,
  confirm,
}: {
  workspaceId: string;
  openTicket?: (ticket: string) => void;
  mutationHeaders: Record<string, string>;
  rows: Row[];
  flows: Row[];
  /** When the rows were read; relative times count from here. */
  now: number;
  nextCursor: string | null;
  loadingMore: boolean;
  paginationError: string | null;
  paginationNotice: string | null;
  loadMore: () => Promise<void>;
  canOperate: boolean;
  saving: boolean;
  mutate: (
    url: string,
    body: unknown,
    success: string,
    idempotent?: boolean,
  ) => Promise<boolean>;
  confirm: (target: { row: Row; action: BotCommand }) => void;
}) {
  const { locale, t } = useI18n();
  const [executionTarget, setExecutionTarget] = useState<Row | null>(null);
  const [eventPage, setEventPage] = useState<BotConversationEventPage>({
    items: [],
    next_cursor: null,
    overlay_events: [],
  });
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsLoadingMore, setEventsLoadingMore] = useState(false);
  const [eventsError, setEventsError] = useState(false);
  const [eventsMoreError, setEventsMoreError] = useState(false);
  const eventPagesExtended = useRef(false);
  const eventController = useRef<AbortController | null>(null);
  const activeExecutionId = useRef("");
  const activeExecutionVersion = useRef("");
  const [executionFlow, setExecutionFlow] = useState<Row | null>(null);
  const executionId = String(executionTarget?.id ?? "");
  const currentExecutionTarget =
    rows.find((row) => String(row.id) === executionId) ?? executionTarget;
  const executionDefinition = currentExecutionTarget
    ? flowDefinition(
        executionFlow &&
          executionFlow.flow_version_id ===
            currentExecutionTarget.flow_version_id
          ? executionFlow.definition
          : flows.find(
              (flow) =>
                String(flow.flow_version_id) ===
                String(currentExecutionTarget.flow_version_id),
            )?.definition,
      )
    : null;
  const loadEvents = useCallback(
    async (
      conversationId: string,
      cursor?: string,
      mode: "open" | "refresh" | "append" = "open",
      signal?: AbortSignal,
    ) => {
      if (!conversationId) return;
      const controller = signal ? null : new AbortController();
      if (controller) {
        eventController.current?.abort();
        eventController.current = controller;
      }
      if (mode === "append") setEventsLoadingMore(true);
      else if (mode === "open") setEventsLoading(true);
      if (mode === "open") setEventsError(false);
      if (mode === "append") setEventsMoreError(false);
      try {
        const requestSignal = signal ?? controller!.signal;
        const requestedVersion = activeExecutionVersion.current;
        const [page, detail] = await Promise.all([
          fetchBotConversationEventPage({
            conversationId,
            cursor,
            signal: requestSignal,
          }),
          mode === "open"
            ? fetch(`/api/bot-flows/${encodeURIComponent(requestedVersion)}`, {
                cache: "no-store",
                signal: requestSignal,
              }).then(async (response) => {
                if (!response.ok)
                  throw new Error("Execution workflow unavailable");
                const detail = (await response.json()) as Row;
                if (
                  String(detail.flow_version_id) !== requestedVersion ||
                  !flowDefinition(detail.definition)
                )
                  throw new Error("Execution workflow unavailable");
                return detail;
              })
            : Promise.resolve(null),
        ]);
        if (
          requestSignal.aborted ||
          activeExecutionId.current !== conversationId
        )
          return;
        if (detail) setExecutionFlow(detail);
        setEventPage((current) =>
          mode === "append"
            ? appendBotConversationEventPage(current, page)
            : refreshBotConversationEventPage(
                current,
                page,
                mode === "refresh" && eventPagesExtended.current,
              ),
        );
      } catch (problem) {
        if (
          !(signal ?? controller?.signal)?.aborted &&
          activeExecutionId.current === conversationId &&
          !isAbortError(problem)
        ) {
          if (mode === "open") setEventsError(true);
          else if (mode === "append") setEventsMoreError(true);
        }
      } finally {
        if (!signal && eventController.current === controller)
          eventController.current = null;
        if (
          !(signal ?? controller?.signal)?.aborted &&
          activeExecutionId.current === conversationId
        ) {
          if (mode === "append") setEventsLoadingMore(false);
          else if (mode === "open") setEventsLoading(false);
        }
      }
    },
    [],
  );
  useEffect(
    () => () => {
      activeExecutionId.current = "";
      eventController.current?.abort();
    },
    [],
  );
  useVisibleRefresh(
    (signal) =>
      executionId
        ? loadEvents(executionId, undefined, "refresh", signal)
        : undefined,
    Boolean(executionId) && !eventsLoading && !eventsLoadingMore,
  );
  const [renderLimit, setRenderLimit] = useState(CHAT_WINDOW_STEP);
  const windowSentinel = useRef<HTMLDivElement | null>(null);
  const flowDefByVersionId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof flowDefinition>>();
    for (const flow of flows) {
      map.set(String(flow.flow_version_id), flowDefinition(flow.definition));
    }
    return map;
  }, [flows]);
  useEffect(() => {
    if (rows.length <= renderLimit) return;
    const node = windowSentinel.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setRenderLimit((current) => Math.min(rows.length, current + CHAT_WINDOW_STEP));
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [renderLimit, rows.length]);
  const windowedRows = useMemo(
    () => (rows.length > renderLimit ? rows.slice(0, renderLimit) : rows),
    [renderLimit, rows],
  );
  const openExecution = useCallback(
    (row: Row) => {
      eventController.current?.abort();
      activeExecutionId.current = String(row.id);
      activeExecutionVersion.current = String(row.flow_version_id);
      setExecutionFlow(null);
      eventPagesExtended.current = false;
      setEventPage({ items: [], next_cursor: null, overlay_events: [] });
      setExecutionTarget(row);
      setEventsMoreError(false);
      void loadEvents(String(row.id));
    },
    [loadEvents],
  );
  const closeExecution = useCallback(() => {
    eventController.current?.abort();
    eventController.current = null;
    activeExecutionId.current = "";
    setExecutionTarget(null);
    setExecutionFlow(null);
    setEventsError(false);
    setEventsMoreError(false);
  }, []);
  const caseTitle = useCallback(
    (row: Row) =>
      t("bot.conversations.case", {
        ticket: isolate(
          `#${String(row.zammad_ticket_number ?? t("bot.conversations.pending"))}`,
        ),
      }),
    [t],
  );
  const retry = useCallback(
    (row: Row) =>
      void mutate(
        `/api/bot-flows/conversations/${encodeURIComponent(String(row.id))}/command`,
        {
          action: "RETRY_HANDOFF",
          expectedFencingToken: Number(row.fencing_token),
        },
        t("bot.conversations.retryNotice"),
        true,
      ),
    [mutate, t],
  );
  const nowAt = useCallback(
    (row: Row) => {
      if (row.state === "HUMAN") return t("botList.chat.handedOver");
      if (row.state === "RESOLVED" || row.resolved_at)
        return t("botList.chat.finished");
      const definition = flowDefByVersionId.get(String(row.flow_version_id));
      return definition?.nodes.some((node) => node.id === row.current_node_id)
        ? workflowStepLabel(row.current_node_id, definition, "start", locale, t)
        : t(
            Number(row.step_count) === 1
              ? "botList.chat.stepsOne"
              : "botList.chat.steps",
            { count: formatNumber(Number(row.step_count), locale) },
          );
    },
    [flowDefByVersionId, locale, t],
  );
  const lastMessage = useCallback(
    (row: Row) => {
      const at = new Date(String(row.last_activity_at ?? ""));
      return Number.isNaN(at.getTime())
        ? t("automation.common.notRecorded")
        : formatPastRelativeTime(at, locale, now);
    },
    [locale, now, t],
  );
  const needs = currentExecutionTarget
    ? conversationNeeds(currentExecutionTarget)
    : null;
  const ticketNumber =
    currentExecutionTarget && openTicket
      ? botConversationTicketNumber(currentExecutionTarget.zammad_ticket_number)
      : null;
  return (
    <div className={`bot-conversations ${styles.stack}`}>
      {canOperate ? null : (
        <div className={styles.toolbar}>
          <Tag>{t("automation.common.readOnly")}</Tag>
        </div>
      )}
      <Card
        aria-label={t("bot.tabs.conversations")}
        className={`${styles.list} ${styles.chats}`}
        flush
      >
        {rows.length ? (
          <>
            <div aria-hidden="true" className={styles.listHead}>
              <span>{t("botList.chat.case")}</span>
              <span>{t("botList.chat.nowAt")}</span>
              <span>{t("botList.column.status")}</span>
              <span>{t("botList.chat.lastMessage")}</span>
              <span />
              <span />
            </div>
            <div className="bot-conversation-list">
              {windowedRows.map((row) => (
                <BotChatRow
                  key={String(row.id)}
                  row={row}
                  title={caseTitle(row)}
                  stepText={nowAt(row)}
                  lastMessageText={lastMessage(row)}
                  canOperate={canOperate}
                  saving={saving}
                  retry={retry}
                  openExecution={openExecution}
                  retryLabel={t("bot.conversations.retryHandoff")}
                  viewLabel={t("bot.conversations.viewExecution")}
                />
              ))}
              {rows.length > windowedRows.length ? (
                <div ref={windowSentinel} aria-hidden="true" />
              ) : null}
            </div>
          </>
        ) : (
          <EmptyNote icon="chat" title={t("bot.conversations.emptyTitle")} />
        )}
      </Card>
      {paginationError ? (
        <p className="bot-conversation-pagination-error" role="alert">
          {paginationError}
        </p>
      ) : null}
      {nextCursor ? (
        <div className={styles.more}>
          <button
            type="button"
            className="button secondary"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {t(
              loadingMore
                ? "bot.conversations.loadingMore"
                : "bot.conversations.loadMore",
            )}
          </button>
        </div>
      ) : null}
      <p className="sr-only" role="status" aria-live="polite">
        {paginationNotice}
      </p>
      {currentExecutionTarget && needs ? (
        <RecordPage
          close={closeExecution}
          aria-labelledby="bot-execution-title"
        >
          <RecordSheet>
            <RecordHead
              back={t("bot.tabs.conversations")}
              onBack={closeExecution}
              title={
                <>
                  <h2 id="bot-execution-title">
                    {caseTitle(currentExecutionTarget)}
                  </h2>
                  <p>
                    <bdi>{String(currentExecutionTarget.flow_name)}</bdi> ·{" "}
                    {t("bot.versionShort", {
                      version: formatNumber(
                        Number(currentExecutionTarget.version),
                        locale,
                      ),
                    })}{" "}
                    ·{" "}
                    <bdi>{String(currentExecutionTarget.connection_name)}</bdi>
                  </p>
                </>
              }
            >
              {needs.unknown || needs.retryable ? null : (
                <ConversationState row={currentExecutionTarget} />
              )}
              {ticketNumber ? (
                <a
                  className={`button secondary small ${styles.chatLink}`}
                  href={`/app?view=inbox&ticket=${encodeURIComponent(ticketNumber)}`}
                  onClick={(event) => {
                    if (
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    openTicket?.(ticketNumber);
                  }}
                >
                  {t("botList.chat.open")}
                </a>
              ) : null}
            </RecordHead>
            <ScrollRegion
              aria-labelledby="bot-execution-title"
              className={styles.chatBody}
            >
              {needs.unknown ||
              currentExecutionTarget.handoff_safe_error ||
              needs.retryable ? (
                <div className={styles.alert} data-hue="coral">
                  <MarketingIcon name="alert" />
                  <span className={styles.rowText}>
                    <b>
                      {t(
                        needs.unknown
                          ? "botList.chat.state.actionUnclear"
                          : "botList.chat.state.handoverFailed",
                      )}
                    </b>
                    <small>
                      {t(
                        needs.unknown
                          ? "bot.conversations.unknownAction"
                          : "bot.conversations.handoffFailed",
                      )}
                    </small>
                  </span>
                  {canOperate ? (
                    <span className={styles.actions}>
                      {needs.unknown ? (
                        <>
                          <button
                            className="button secondary small"
                            disabled={saving}
                            onClick={() =>
                              confirm({
                                row: currentExecutionTarget,
                                action: "HANDOFF_TO_HUMAN",
                              })
                            }
                            type="button"
                          >
                            {t("bot.command.handoff")}
                          </button>
                          <button
                            className="button primary small"
                            disabled={saving}
                            onClick={() =>
                              confirm({
                                row: currentExecutionTarget,
                                action: "RETRY_ACTION",
                              })
                            }
                            type="button"
                          >
                            {t("bot.command.retry")}
                          </button>
                        </>
                      ) : null}
                      {needs.retryable ? (
                        <button
                          className="button primary small"
                          disabled={saving}
                          onClick={() => retry(currentExecutionTarget)}
                          type="button"
                        >
                          {t("bot.conversations.retryHandoff")}
                        </button>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <Card className="bot-history">
                <h3>{t("botList.chat.happened")}</h3>
                {eventsLoading ? (
                  <section className="bot-loading" aria-busy="true">
                    <p
                      className="sr-only"
                      role="status"
                      aria-label={t("bot.conversations.loadingExecution")}
                    >
                      {t("bot.conversations.loadingExecution")}
                    </p>
                    <span aria-hidden="true" />
                    <span aria-hidden="true" />
                    <span aria-hidden="true" />
                  </section>
                ) : eventsError ? (
                  <div className="settings-feedback error" role="alert">
                    <span>!</span>
                    <p>{t("bot.conversations.executionFailed")}</p>
                    <button
                      type="button"
                      className="button small"
                      onClick={() => void loadEvents(executionId)}
                    >
                      {t("automation.common.reload")}
                    </button>
                  </div>
                ) : eventPage.items.length ? (
                  <ol className={`bot-timeline ${styles.timeline}`}>
                    {[...eventPage.items].reverse().map((event) => (
                      <li
                        data-failed={
                          failedEvents.has(String(event.kind).toUpperCase()) ||
                          undefined
                        }
                        key={event.id}
                      >
                        <span className={styles.rowText}>
                          <b>{workflowEventLabel(event.kind, t)}</b>
                          <small>
                            {workflowStepLabel(
                              event.from,
                              executionDefinition,
                              "start",
                              locale,
                              t,
                            )}{" "}
                            <span className="reading-arrow" aria-hidden="true">
                              <MarketingIcon name="arrow" />
                            </span>{" "}
                            {workflowStepLabel(
                              event.to,
                              executionDefinition,
                              "end",
                              locale,
                              t,
                            )}
                          </small>
                        </span>
                        <time dateTime={event.at}>
                          {formatTime(event.at, locale, t)}
                        </time>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className={styles.blocker}>
                    {t("bot.conversations.noTimeline")}
                  </p>
                )}
                {eventsMoreError ? (
                  <p className="bot-inline-error" role="alert">
                    {t("bot.conversations.olderEventsFailed")}
                  </p>
                ) : null}
                {eventPage.next_cursor ? (
                  <div className={styles.more}>
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={eventsLoadingMore}
                      onClick={() => {
                        eventPagesExtended.current = true;
                        void loadEvents(
                          executionId,
                          eventPage.next_cursor!,
                          "append",
                        );
                      }}
                    >
                      {t(
                        eventsLoadingMore
                          ? "bot.conversations.loadingOlderEvents"
                          : "bot.conversations.loadOlderEvents",
                      )}
                    </button>
                  </div>
                ) : null}
              </Card>
              <div className={styles.actions}>
                {canOperate && needs.operable && !needs.unknown ? (
                  <button
                    className="button primary small"
                    disabled={saving}
                    onClick={() =>
                      confirm({
                        row: currentExecutionTarget,
                        action: "RESUME_BOT",
                      })
                    }
                    type="button"
                  >
                    {t("bot.command.resume")}
                  </button>
                ) : null}
                {canOperate && needs.operable ? (
                  <button
                    className="button secondary small"
                    disabled={saving}
                    onClick={() =>
                      confirm({ row: currentExecutionTarget, action: "CLOSE" })
                    }
                    type="button"
                  >
                    {t("bot.command.close")}
                  </button>
                ) : null}
                {currentExecutionTarget.connection_provider === "META" ? (
                  <Suspense fallback={<SectionLoading />}>
                    <MetaThreadControl
                      conversationId={String(currentExecutionTarget.id)}
                      connectionId={String(currentExecutionTarget.connection_id)}
                      workspaceId={workspaceId}
                      label={`${String(currentExecutionTarget.connection_name)} · ${caseTitle(currentExecutionTarget)}`}
                      mutationHeaders={mutationHeaders}
                    />
                  </Suspense>
                ) : null}
              </div>
            </ScrollRegion>
          </RecordSheet>
        </RecordPage>
      ) : null}
    </div>
  );
}

const BotChatRow = memo(function BotChatRow({
  row,
  title,
  stepText,
  lastMessageText,
  canOperate,
  saving,
  retry,
  openExecution,
  retryLabel,
  viewLabel,
}: {
  row: Row;
  title: string;
  stepText: string;
  lastMessageText: string;
  canOperate: boolean;
  saving: boolean;
  retry: (row: Row) => void;
  openExecution: (row: Row) => void;
  retryLabel: string;
  viewLabel: string;
}) {
  return (
    <article className={styles.item} data-conversation-id={String(row.id)}>
      <div className={styles.name}>
        <span>
          <b>{title}</b>
          <small>
            <bdi>{String(row.flow_name)}</bdi> ·{" "}
            <bdi>{String(row.connection_name)}</bdi>
          </small>
        </span>
      </div>
      <span className={styles.cell}>{stepText}</span>
      <ConversationState row={row} />
      <span className={styles.quiet}>{lastMessageText}</span>
      <span className={styles.above}>
        {canOperate && conversationNeeds(row).retryable ? (
          <button
            className="button secondary small"
            disabled={saving}
            onClick={() => retry(row)}
            type="button"
          >
            {retryLabel}
          </button>
        ) : null}
      </span>
      <button
        aria-label={viewLabel}
        className={styles.open}
        onClick={() => openExecution(row)}
        type="button"
      >
        <MarketingIcon name="chevronend" />
      </button>
    </article>
  );
});
