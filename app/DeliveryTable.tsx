"use client";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { isAbortError } from "../lib/bot-conversations";
import { useI18n } from "./I18nProvider";
import { MessageStatus, messageStatusView } from "./MessageStatus";
import { IconButton } from "./design-system/kit";
import deliveryStyles from "./Deliveries.module.css";
import {
  createAbortableRequestFence,
  spacerCellStyle,
  spacerRowStyle,
  useTableWindow,
} from "./table-window";
import {
  type RecordRow,
  RelativeTime,
  type TenantTranslator,
  apiError,
  WideTable,
  safeNavigationTarget,
} from "./tenant-ui";

export function DeliveryNote({
  state,
  children,
}: {
  state: unknown;
  children: React.ReactNode;
}) {
  return (
    <small
      className={`delivery-note ${deliveryStyles.note}`}
      data-hue={messageStatusView(state).hue}
    >
      {children}
    </small>
  );
}

export function deliveryDestination(row: RecordRow, t: TenantTranslator) {
  return row.destination_kind === "DIRECT"
    ? t("activity.privateChat")
    : String(row.group_name);
}

export function deliveryRetriesAutomatically(value: unknown) {
  return ["QUEUED", "FAILED_RETRYABLE"].includes(
    String(value ?? "").toUpperCase(),
  );
}

const DELIVERY_HOLD_REASONS = new Set([
  "waiting_for_earlier_delivery",
  "waiting_for_inbound",
  "rate_limited",
  "policy_paused",
  "connection_not_ready",
  "destination_unavailable",
  "waiting",
]);
export function deliveryHoldReason(row: RecordRow, t: TenantTranslator) {
  const reason = String(
    row.hold_reason ?? row.delivery_hold_reason ?? "",
  ).toLowerCase();
  return t(
    DELIVERY_HOLD_REASONS.has(reason)
      ? `tenant.deliveries.hold.reason.${reason}`
      : "tenant.deliveries.hold.reason.waiting",
  );
}

export function DeliveryTable({
  rows,
  compact = false,
  retry,
  retryPending,
  reviewUnknown,
  inspect,
  openCase,
  canReadContent = false,
  mutationHeaders,
  connectionName,
}: {
  rows: RecordRow[];
  compact?: boolean;
  retry?: (id: string, outcomeUnknown: boolean, revision: string) => void;
  retryPending?: (id: string) => boolean;
  reviewUnknown?: (id: string | null) => void;
  inspect?: (id: string) => void;
  openCase?: (ticket: string) => void;
  canReadContent?: boolean;
  mutationHeaders?: Record<string, string>;
  /** The number a message was sent from, when the caller knows it. */
  connectionName?: (row: RecordRow) => string | null;
}) {
  const { t } = useI18n();
  const [revealId, setRevealId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<
    Record<string, { body: string; expiresAt: number }>
  >({});
  const revealTimers = useRef(new Map<string, number>());
  const revealFence = useRef(createAbortableRequestFence());
  const visibleRowIds = useRef(new Set<string>());
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const {
    bindContainer,
    startIndex,
    endIndex,
    topHeight,
    bottomHeight,
    virtualized,
    ariaRowCount,
    rowIndex,
  } = useTableWindow<HTMLTableElement>({
    count: rows.length,
    rowHeight: 60,
    mobileRowHeight: 152,
    overscan: 8,
    threshold: 50,
  });
  const colSpan = compact ? 5 : 6;
  const hideRevealed = useCallback((id: string) => {
    const timer = revealTimers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    revealTimers.current.delete(id);
    setRevealed((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);
  const requestReveal = useCallback((id: string) => {
    setRevealError(null);
    setRevealId(id);
  }, []);
  const closeReveal = useCallback(() => {
    revealFence.current.invalidate();
    setRevealing(false);
    setRevealId(null);
  }, []);
  useEffect(() => {
    const timers = revealTimers.current;
    const fence = revealFence.current;
    return () => {
      fence.invalidate();
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);
  useEffect(() => {
    const currentIds = new Set(rows.map((row) => String(row.id)));
    visibleRowIds.current = currentIds;
    for (const id of revealTimers.current.keys())
      if (!currentIds.has(id)) hideRevealed(id);
  }, [hideRevealed, rows]);
  const reveal = async () => {
    if (!canReadContent || !revealId || revealing || !mutationHeaders) return;
    const id = revealId;
    const request = revealFence.current.begin();
    setRevealing(true);
    setRevealError(null);
    try {
      const response = await fetch(
        `/api/deliveries/${encodeURIComponent(id)}/content`,
        {
          method: "POST",
          headers: mutationHeaders,
          signal: request.signal,
          body: JSON.stringify({
            purpose: "OPERATIONAL_REVIEW",
            confirmation: "REVEAL",
          }),
        },
      );
      if (!request.isCurrent()) return;
      if (response.status === 403) {
        const failure = (await response
          .clone()
          .json()
          .catch(() => null)) as { code?: unknown } | null;
        if (failure?.code === "DELIVERY_ACCESS_DENIED")
          throw operatorLocalFailure(
            t("tenant.deliveries.errors.revealAccess"),
          );
      }
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const result = (await response.json()) as {
        body?: string;
        expires_in_seconds?: number;
      };
      if (!request.isCurrent()) return;
      const seconds = Number(result.expires_in_seconds);
      if (!Number.isFinite(seconds) || seconds <= 0)
        throw operatorLocalFailure(t("tenant.deliveries.errors.reveal"));
      if (!visibleRowIds.current.has(id)) {
        setRevealId(null);
        return;
      }
      const ttl = Math.min(Math.floor(seconds), 60) * 1_000;
      hideRevealed(id);
      setRevealed((current) => ({
        ...current,
        [id]: { body: String(result.body ?? ""), expiresAt: Date.now() + ttl },
      }));
      revealTimers.current.set(
        id,
        window.setTimeout(() => hideRevealed(id), ttl),
      );
      setRevealId(null);
    } catch (problem) {
      if (!request.isCurrent() || isAbortError(problem)) return;
      setRevealError(
        operatorFailureMessage(problem, t("tenant.deliveries.errors.reveal")),
      );
    } finally {
      if (request.isCurrent()) setRevealing(false);
    }
  };
  const visibleRows = virtualized ? rows.slice(startIndex, endIndex) : rows;
  return (
    <>
      <WideTable>
        <table
          ref={bindContainer}
          className={`stacked-table delivery-table ${deliveryStyles.messages}`}
          aria-rowcount={ariaRowCount}
        >
          <thead>
            <tr aria-rowindex={virtualized ? 1 : undefined}>
              <th>{t("tenant.deliveries.table.group")}</th>
              <th>{t("tenant.deliveries.table.message")}</th>
              <th>{t("tenant.deliveries.table.status")}</th>
              <th>{t("tenant.deliveries.table.case")}</th>
              <th>{t("tenant.deliveries.table.updated")}</th>
              {!compact && (
                <th>
                  <span className="sr-only">{t("cases.table.actions")}</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {topHeight > 0 ? (
              <tr
                aria-hidden="true"
                data-table-window-spacer="top"
                style={spacerRowStyle(topHeight)}
              >
                <td colSpan={colSpan} style={spacerCellStyle(topHeight)} />
              </tr>
            ) : null}
            {visibleRows.map((row, offset) => {
              const rowId = String(row.id);
              const sentFrom = connectionName?.(row) ?? null;
              return (
                <DeliveryRow
                  key={rowId}
                  row={row}
                  rowId={rowId}
                  ariaRowIndex={rowIndex(startIndex + offset)}
                  compact={compact}
                  sentFrom={sentFrom}
                  canReadContent={canReadContent}
                  hasMutationHeaders={Boolean(mutationHeaders)}
                  revealedBody={revealed[rowId]?.body}
                  hideRevealed={hideRevealed}
                  requestReveal={requestReveal}
                  openCase={openCase}
                  reviewUnknown={reviewUnknown}
                  retry={retry}
                  isRetryPending={retryPending?.(rowId) ?? false}
                  inspect={inspect}
                />
              );
            })}
            {bottomHeight > 0 ? (
              <tr
                aria-hidden="true"
                data-table-window-spacer="bottom"
                style={spacerRowStyle(bottomHeight)}
              >
                <td colSpan={colSpan} style={spacerCellStyle(bottomHeight)} />
              </tr>
            ) : null}
          </tbody>
        </table>
      </WideTable>
      {canReadContent && revealId ? (
        <ModalDialog
          close={closeReveal}
          className="modal-backdrop"
          aria-labelledby="reveal-message-title"
        >
          <div className="modal reveal-message-dialog">
            <div className="modal-head">
              <div>
                <h2 id="reveal-message-title">
                  {t("tenant.deliveries.reveal.title")}
                </h2>
                <p>{t("tenant.deliveries.reveal.body")}</p>
              </div>
              <button
                aria-label={t("tenant.deliveries.reveal.cancelLabel")}
                onClick={closeReveal}
              >
                ×
              </button>
            </div>
            {revealError ? (
              <div className="settings-feedback error" role="alert">
                <span>!</span>
                <p>{revealError}</p>
              </div>
            ) : null}
            <div className="modal-actions">
              <button
                className="button secondary"
                disabled={revealing}
                onClick={closeReveal}
              >
                {t("tenant.deliveries.actions.cancel")}
              </button>
              <button
                className="button primary"
                disabled={revealing}
                onClick={() => void reveal()}
              >
                {t(
                  revealing
                    ? "tenant.deliveries.actions.revealing"
                    : "tenant.deliveries.actions.revealAndAudit",
                )}
              </button>
            </div>
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}

const DeliveryRow = memo(function DeliveryRow({
  row,
  rowId,
  ariaRowIndex,
  compact,
  sentFrom,
  canReadContent,
  hasMutationHeaders,
  revealedBody,
  hideRevealed,
  requestReveal,
  openCase,
  reviewUnknown,
  retry,
  isRetryPending,
  inspect,
}: {
  row: RecordRow;
  rowId: string;
  ariaRowIndex?: number;
  compact: boolean;
  sentFrom: string | null;
  canReadContent: boolean;
  hasMutationHeaders: boolean;
  revealedBody?: string;
  hideRevealed: (id: string) => void;
  requestReveal: (id: string) => void;
  openCase?: (ticket: string) => void;
  reviewUnknown?: (id: string | null) => void;
  retry?: (id: string, outcomeUnknown: boolean, revision: string) => void;
  isRetryPending: boolean;
  inspect?: (id: string) => void;
}) {
  const { t } = useI18n();
  const ticketNumber =
    typeof row.ticket_number === "string" && row.ticket_number
      ? row.ticket_number
      : null;
  const outcomeReviewId = safeNavigationTarget(
    typeof row.outcome_review_id === "string" ? row.outcome_review_id : null,
    "review",
  );
  return (
    <tr aria-rowindex={ariaRowIndex}>
      <td>
        <b>
          <bdi>{deliveryDestination(row, t)}</bdi>
        </b>
        {sentFrom ? (
          <small>
            <bdi>{sentFrom}</bdi>
          </small>
        ) : null}
      </td>
      <td>
        {canReadContent && revealedBody !== undefined ? (
          <span className="revealed-message">
            <span className="excerpt">
              <bdi>{revealedBody}</bdi>
            </span>
            <button className="text-button" onClick={() => hideRevealed(rowId)}>
              {t("tenant.deliveries.actions.hide")}
            </button>
          </span>
        ) : (
          <span className="redacted-message">
            <span className="excerpt">
              {t("tenant.deliveries.contentRedacted")}
            </span>
            {canReadContent &&
            !compact &&
            row.body_available === true &&
            hasMutationHeaders ? (
              <button
                className="text-button"
                onClick={() => requestReveal(rowId)}
              >
                {t("tenant.deliveries.actions.revealEllipsis")}
              </button>
            ) : null}
          </span>
        )}
        {row.error_message ? (
          <DeliveryNote state={row.state}>
            {t(
              deliveryRetriesAutomatically(row.state)
                ? "tenant.deliveries.automaticRetry"
                : "tenant.errors.deliveryReview",
            )}
          </DeliveryNote>
        ) : null}
        {row.hold_reason ? <DeliveryHoldSummary row={row} /> : null}
      </td>
      <td>
        <MessageStatus state={row.state} />
      </td>
      <td>
        {ticketNumber ? (
          openCase ? (
            <button
              className="ticket"
              onClick={() => openCase(ticketNumber)}
              aria-label={t("tenant.deliveries.table.openCase", {
                reference: ticketNumber,
              })}
            >
              <bdi>{ticketNumber}</bdi>
            </button>
          ) : (
            <span className="ticket">
              <bdi>{ticketNumber}</bdi>
            </span>
          )
        ) : (
          <span className="muted">{t("tenant.deliveries.table.noCase")}</span>
        )}
      </td>
      <td>
        <RelativeTime value={row.updated_at} pastOnly />
      </td>
      {!compact && (
        <td>
          <div className="delivery-row-actions">
            {String(row.state) === "OUTCOME_UNKNOWN" && reviewUnknown ? (
              <button
                className="button small"
                onClick={() => reviewUnknown(outcomeReviewId)}
              >
                {t("tenant.deliveries.actions.reviewOutcome")}
              </button>
            ) : retry &&
              (String(row.state) === "FAILED_RETRYABLE" ||
                (String(row.state) === "FAILED_TERMINAL" &&
                  row.manual_retry_allowed === true)) ? (
              <button
                className="button small"
                disabled={isRetryPending}
                onClick={() =>
                  retry(rowId, false, String(row.revision ?? row.updated_at))
                }
              >
                {t(
                  isRetryPending
                    ? "tenant.deliveries.actions.retrying"
                    : "tenant.deliveries.actions.retry",
                )}
              </button>
            ) : String(row.state) === "FAILED_TERMINAL" ? (
              <small title={t("tenant.deliveries.terminalFailureHelp")}>
                {t("tenant.deliveries.correctedReply")}
              </small>
            ) : String(row.state) === "BLOCKED" ? (
              <small>{t("tenant.deliveries.resolveEarlierPart")}</small>
            ) : null}
            {inspect ? (
              <IconButton
                className={deliveryStyles.open}
                data-delivery-action={rowId}
                icon="chevronend"
                label={t("tenant.deliveries.actions.inspect")}
                onClick={() => inspect(String(row.id))}
              />
            ) : null}
          </div>
        </td>
      )}
    </tr>
  );
});

function DeliveryHoldSummary({ row }: { row: RecordRow }) {
  const { t } = useI18n();
  const ordering =
    (row.hold_reason ?? row.delivery_hold_reason) ===
    "WAITING_FOR_EARLIER_DELIVERY";
  const nextAttempt = ordering
    ? null
    : (row.available_at ?? row.delivery_next_attempt_at);
  const expires = ordering
    ? null
    : (row.hold_expires_at ?? row.delivery_hold_expires_at);
  return (
    <span className="delivery-hold-summary" role="status">
      <b>{deliveryHoldReason(row, t)}</b>
      {nextAttempt ? (
        <small>
          {t("tenant.deliveries.hold.nextAttempt")}{" "}
          <RelativeTime value={nextAttempt} />
        </small>
      ) : null}
      {expires ? (
        <small>
          {t("tenant.deliveries.hold.expires")} <RelativeTime value={expires} />
        </small>
      ) : null}
    </span>
  );
}
