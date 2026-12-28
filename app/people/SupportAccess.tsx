"use client";
import { flushSync } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import { isAbortError } from "../../lib/bot-conversations";
import {
  formatDuration,
  formatInitials,
  formatNumber,
} from "../../lib/i18n/format.ts";
import { listAccessDenied } from "../../lib/list-page.ts";
import { hasControlCharacters } from "../../packages/core/src/operator-field-rules.ts";
import {
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { Avatar, Card, EmptyNote, IconTile, Tag } from "../design-system/kit";
import { busyButton, Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { ListPagingControl, useListPaging } from "../list-paging";
import { InlineConfirmation } from "../ModalDialog";
import {
  apiError,
  privilegedStepUpHref,
  type RecordRow,
  RelativeTime,
  requiresPrivilegedReauthentication,
  Status,
} from "../tenant-ui";
import { useVisibleRefresh } from "../use-visible-refresh";
import styles from "./People.module.css";

type SupportAccessRequest = RecordRow & {
  id: string;
  operator_email: string;
  operator_display_name: string;
  reason: string;
  scope: string;
  requested_duration_seconds: number;
  state: string;
  requested_at: string;
  request_expires_at: string;
  access_expires_at?: string | null;
  decision_reason?: string | null;
  version: number;
};

export function SupportAccess({
  canApprove,
  mutationHeaders,
}: {
  canApprove: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { t } = useI18n();
  const pages = useListPaging<SupportAccessRequest>(
    "/api/support-access",
    t("tenant.support.errors.load"),
  );
  const { read, replace, pending: paginationPending, clear } = pages;
  const [loaded, setLoaded] = useState(false);
  const rows = loaded ? pages.items : null;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // While one decision is open, the list is not refreshed under it.
  const [deciding, setDeciding] = useState<string | null>(null);
  const loadFence = useRef(createLatestRequestFence());
  const accessDenied = useCallback(
    (problem: unknown) => {
      loadFence.current.invalidate();
      clear();
      setDeciding(null);
      setNotice(null);
      setLoaded(false);
      setLoading(false);
      setError(
        operatorFailureMessage(problem, t("tenant.support.errors.load")),
      );
    },
    [clear, t],
  );
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      if (paginationPending()) return;
      const request = loadFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && loadFence.current.isCurrent(request);
      if (!background) setLoading(true);
      setError(null);
      try {
        const page = await read(signal);
        if (!isCurrent()) return;
        replace(page);
        setLoaded(true);
      } catch (problem) {
        if (!isCurrent() || isAbortError(problem)) return;
        if (listAccessDenied(problem)) accessDenied(problem);
        else
          setError(
            operatorFailureMessage(problem, t("tenant.support.errors.load")),
          );
      } finally {
        if (!background && isCurrent()) setLoading(false);
      }
    },
    [accessDenied, paginationPending, read, replace, t],
  );
  useEffect(() => {
    const fence = loadFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => void load(false, controller.signal),
      0,
    );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      fence.invalidate();
    };
  }, [load]);
  useVisibleRefresh((signal) => load(true, signal), deciding === null);
  const requests = rows ?? [];
  const open = requests.filter((item) =>
    ["PENDING", "APPROVED"].includes(item.state),
  );
  const earlier = requests.filter((item) => !open.includes(item));
  return (
    <div className={`support-layout ${styles.layout}`}>
      {notice ? (
        <div className="settings-feedback success team-feedback" role="status">
          <span aria-hidden="true">✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {loading && rows === null ? (
        <div className="review-loading" role="status">
          <span />
          <span />
          <b>{t("tenant.support.loading")}</b>
        </div>
      ) : error && rows === null ? (
        <div className="connection-detail-error" role="alert">
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.support.unavailable")}</b>
            <p>{error}</p>
            <button className="button small" onClick={() => void load()}>
              {t("tenant.support.actions.retry")}
            </button>
          </div>
        </div>
      ) : (
        <>
          {error ? (
            <div className="review-inline-error" role="alert">
              <span>{t("tenant.data.refreshFailed")}</span>
              <button className="text-button" onClick={() => void load()}>
                {t("tenant.support.actions.retry")}
              </button>
            </div>
          ) : null}
          {open.map((item) => (
            <SupportRequestCard
              canApprove={canApprove}
              changed={async (value) => {
                setDeciding(null);
                setNotice(
                  t(
                    value.state === "APPROVED"
                      ? "people.support.allowed"
                      : value.state === "DENIED"
                        ? "people.support.denied"
                        : "people.support.ended",
                    { name: `\u2068${item.operator_display_name}\u2069` },
                  ),
                );
                await load();
              }}
              key={item.id}
              mutationHeaders={mutationHeaders}
              request={item}
              setDeciding={(active) => {
                setDeciding(active ? item.id : null);
                if (active) setNotice(null);
              }}
            />
          ))}
          {!open.length && !pages.cursor ? (
            <Card as="div">
              <EmptyNote icon="support" title={t("people.support.none")} />
            </Card>
          ) : null}
          {earlier.length ? (
            <Card aria-labelledby="support-earlier-title" flush>
              <h2
                className={`${styles.cardTitle} ${styles.cardHead}`}
                id="support-earlier-title"
              >
                {t("people.support.earlier")}
              </h2>
              <ul className={styles.earlier}>
                {earlier.map((item) => (
                  <EarlierRequest key={item.id} request={item} />
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      )}
      <ListPagingControl
        {...pages}
        onLoad={() =>
          void pages.loadMore(() => {
            loadFence.current.invalidate();
            setLoading(false);
          }, accessDenied)
        }
      />
    </div>
  );
}

function EarlierRequest({ request }: { request: SupportAccessRequest }) {
  const { locale, t } = useI18n();
  return (
    <li>
      <Avatar
        initials={formatInitials(request.operator_display_name, locale) || "OP"}
        name={request.operator_display_name}
      />
      <div>
        <b>
          <bdi>{request.operator_display_name}</bdi>
        </b>
        <span>
          <bdi>{request.reason}</bdi>
        </span>
        <small>
          <RelativeTime pastOnly value={request.requested_at} />
          {" · "}
          {formatDuration(Number(request.requested_duration_seconds), locale)}
        </small>
        {request.decision_reason ? (
          <small>
            {t("tenant.support.drawer.decisionReason")}:{" "}
            <bdi>{request.decision_reason}</bdi>
          </small>
        ) : null}
      </div>
      <Status value={request.state} />
    </li>
  );
}

// The control API's own limits for a decision (support-access.controller.ts).
const decisionMinutes = { min: 5, max: 60 } as const;
const decisionReasonLength = { min: 3, max: 500 } as const;

function SupportRequestCard({
  request,
  canApprove,
  mutationHeaders,
  setDeciding,
  changed,
}: {
  request: SupportAccessRequest;
  canApprove: boolean;
  mutationHeaders: Record<string, string>;
  setDeciding: (active: boolean) => void;
  changed: (value: SupportAccessRequest) => Promise<void>;
}) {
  const { locale, t } = useI18n();
  const requestedMinutes = Math.floor(
    Number(request.requested_duration_seconds) / 60,
  );
  const [action, setActionState] = useState<
    "approve" | "deny" | "revoke" | null
  >(null);
  const [minutes, setMinutes] = useState(
    String(Math.max(decisionMinutes.min, requestedMinutes)),
  );
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showFieldError, setShowFieldError] = useState(false);
  const minutesInput = useRef<HTMLInputElement>(null);
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const approving = action === "approve";
  const maximumMinutes = Math.min(requestedMinutes, decisionMinutes.max);
  const grantedMinutes = Number(minutes);
  const decisionReason = reason.trim();
  const fieldProblem = () => {
    if (approving)
      return Number.isInteger(grantedMinutes) &&
        grantedMinutes >= decisionMinutes.min &&
        grantedMinutes <= maximumMinutes
        ? null
        : t("tenant.support.drawer.minutesRange", {
            min: formatNumber(decisionMinutes.min, locale),
            max: formatNumber(maximumMinutes, locale),
          });
    if (decisionReason.length < decisionReasonLength.min)
      return t("tenant.support.drawer.reasonShort", {
        min: formatNumber(decisionReasonLength.min, locale),
      });
    if (decisionReason.length > decisionReasonLength.max)
      return t("common.forms.tooLong", {
        max: formatNumber(decisionReasonLength.max, locale),
      });
    return hasControlCharacters(decisionReason)
      ? t("tenant.support.drawer.reasonControl")
      : null;
  };
  const fieldError = showFieldError ? fieldProblem() : null;
  const setAction = (next: typeof action) => {
    setActionState(next);
    setError(null);
    setShowFieldError(false);
    setDeciding(next !== null);
  };
  const decide = async () => {
    if (!action || pending) return;
    if (fieldProblem()) {
      flushSync(() => setShowFieldError(true));
      (approving ? minutesInput : reasonInput).current?.focus();
      return;
    }
    setPending(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/support-access/${encodeURIComponent(request.id)}/${action}`,
        {
          method: "POST",
          headers: mutationHeaders,
          body: JSON.stringify({
            expectedVersion: Number(request.version),
            ...(approving
              ? { durationSeconds: grantedMinutes * 60 }
              : { reason: decisionReason }),
          }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const value = (await response.json()) as SupportAccessRequest;
      setActionState(null);
      await changed(value);
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("tenant.support.errors.decision")),
      );
    } finally {
      setPending(false);
    }
  };
  const active = request.state === "APPROVED";
  const titleId = `support-request-${request.id}`;
  const fieldId = `${titleId}-field`;
  const field = {
    id: fieldId,
    required: true,
    "aria-labelledby": `${fieldId}-label`,
    "aria-invalid": Boolean(fieldError) || undefined,
    "aria-describedby": `${fieldError ? `${fieldId}-error ` : ""}${fieldId}-help`,
  };
  return (
    <Card aria-labelledby={titleId} as="article">
      <div className={styles.requestHead}>
        <IconTile filled hue={active ? "violet" : "amber"} icon="support" />
        <div>
          <h2 id={titleId}>
            {active
              ? t("people.support.canLookIn", {
                  name: `\u2068${request.operator_display_name}\u2069`,
                })
              : t("people.support.asks", {
                  name: `\u2068${request.operator_display_name}\u2069`,
                  duration: formatDuration(
                    Number(request.requested_duration_seconds),
                    locale,
                  ),
                })}
          </h2>
          <p>
            <bdi>{request.reason}</bdi>
          </p>
        </div>
        <Tag filled hue={active ? "violet" : "amber"} icon="clock">
          {t(active ? "people.support.ends" : "people.support.requestExpires")}{" "}
          <RelativeTime
            value={
              active ? request.access_expires_at : request.request_expires_at
            }
          />
        </Tag>
      </div>
      <dl className={styles.facts}>
        <div>
          <dt>{t("people.support.person")}</dt>
          <dd>
            <bdi dir="ltr">{request.operator_email}</bdi>
          </dd>
        </div>
        <div>
          <dt>{t("people.support.sees")}</dt>
          <dd>{t(`people.support.scope.${request.scope.toLowerCase()}`)}</dd>
        </div>
        <div>
          <dt>{t("people.support.neverSees")}</dt>
          <dd>{t("people.support.neverSeesList")}</dd>
        </div>
      </dl>
      {error && !action ? <DecisionError error={error} /> : null}
      {action ? (
        <InlineConfirmation
          aria-labelledby={`${titleId}-decision`}
          busy={pending}
          cancel={() => setAction(null)}
          className={`${styles.confirm} ${approving ? styles.calm : ""}`}
        >
          <h3 id={`${titleId}-decision`}>
            {t(
              action === "approve"
                ? "tenant.support.drawer.approveTitle"
                : action === "deny"
                  ? "tenant.support.drawer.denyTitle"
                  : "tenant.support.drawer.revokeTitle",
            )}
          </h3>
          <p id={`${fieldId}-help`}>
            {t(
              action === "approve"
                ? "tenant.support.drawer.approveBody"
                : "tenant.support.drawer.reasonBody",
            )}
          </p>
          <label htmlFor={fieldId}>
            <span id={`${fieldId}-label`}>
              {t(
                approving
                  ? "tenant.support.drawer.grantedMinutes"
                  : "tenant.support.drawer.decisionReason",
              )}{" "}
              <small aria-hidden="true">{t("common.forms.required")}</small>
            </span>
            {approving ? (
              <input
                {...field}
                max={maximumMinutes}
                min={decisionMinutes.min}
                onChange={(event) => setMinutes(event.target.value)}
                ref={minutesInput}
                type="number"
                value={minutes}
              />
            ) : (
              <textarea
                {...field}
                maxLength={decisionReasonLength.max}
                onChange={(event) => setReason(event.target.value)}
                placeholder={t("tenant.support.drawer.reasonPlaceholder")}
                ref={reasonInput}
                value={reason}
              />
            )}
            {fieldError ? (
              <small className="field-error" id={`${fieldId}-error`}>
                {fieldError}
              </small>
            ) : null}
          </label>
          {error ? <DecisionError error={error} /> : null}
          <div className={styles.actions}>
            <Button
              data-inline-confirm-initial-focus
              disabled={pending}
              {...busyButton(pending)}
              onClick={() => setAction(null)}
            >
              {t("tenant.support.actions.cancel")}
            </Button>
            <Button
              disabled={pending}
              {...busyButton(pending)}
              loading={pending}
              onClick={() => void decide()}
              variant={action === "approve" ? "primary" : "danger"}
            >
              {t(
                pending
                  ? "tenant.support.actions.recording"
                  : action === "approve"
                    ? "tenant.support.actions.approve"
                    : action === "deny"
                      ? "tenant.support.actions.deny"
                      : "tenant.support.actions.revoke",
              )}
            </Button>
          </div>
        </InlineConfirmation>
      ) : canApprove ? (
        <div className={styles.actions}>
          {active ? (
            <Button onClick={() => setAction("revoke")} variant="danger">
              {t("tenant.support.actions.revokeEllipsis")}
            </Button>
          ) : (
            <>
              <Button onClick={() => setAction("deny")}>
                {t("tenant.support.actions.denyEllipsis")}
              </Button>
              <Button onClick={() => setAction("approve")} variant="primary">
                {t("tenant.support.actions.approveEllipsis")}
              </Button>
            </>
          )}
        </div>
      ) : (
        <p className={styles.note}>{t("people.support.ownerOnly")}</p>
      )}
    </Card>
  );
}

function DecisionError({ error }: { error: string }) {
  const { t } = useI18n();
  return (
    <div
      className="connection-detail-alert connection-detail-alert-danger"
      role="alert"
    >
      <span aria-hidden="true">!</span>
      <div>
        <b>{t("tenant.support.drawer.decisionUnconfirmed")}</b>
        <p>{error}</p>
        {requiresPrivilegedReauthentication(error) ? (
          <a
            className="button small secondary"
            href={privilegedStepUpHref("/app?view=support")}
          >
            {t("tenant.support.actions.reauthenticate")}
          </a>
        ) : null}
      </div>
    </div>
  );
}
