"use client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { isAbortError } from "../../lib/bot-conversations";
import { formatNumber } from "../../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { busyButton } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { focusResult } from "../ModalDialog";
import { apiError, type TenantTranslator } from "../tenant-ui";
import { useVisibleRefresh } from "../use-visible-refresh";
import styles from "./number.module.css";

type WahaOutboundPolicy = {
  connection_id: string;
  enabled: boolean;
  inbound_response_only: boolean;
  allow_human_group_workspace_initiation: boolean;
  response_window_seconds: number;
  connection_capacity: number;
  connection_refill_tokens: number;
  connection_refill_seconds: number;
  number_capacity: number;
  number_refill_tokens: number;
  number_refill_seconds: number;
  minimum_spacing_seconds: number;
  version: number;
};

/** The slower of the number's two sending limits. */
function sendingLimit(
  policy: WahaOutboundPolicy,
  t: TenantTranslator,
  locale: Parameters<typeof formatNumber>[1],
) {
  if (!policy.enabled) return t("number.limitOff");
  const perHour = Math.min(
    (policy.connection_refill_tokens * 3_600) /
      policy.connection_refill_seconds,
    (policy.number_refill_tokens * 3_600) / policy.number_refill_seconds,
  );
  const minutes = perHour >= 60;
  return t(minutes ? "number.limitMinute" : "number.limitHour", {
    count: formatNumber(perHour / (minutes ? 60 : 1), locale, {
      maximumFractionDigits: 1,
    }),
  });
}

export function WahaGroupInitiationPolicy({
  connectionId,
  canWrite,
  mutationHeaders,
  draftChanged,
}: {
  connectionId: string;
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
  draftChanged: (dirty: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [policy, setPolicy] = useState<WahaOutboundPolicy | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [reason, setReason] = useState("");
  const [showReasonError, setShowReasonError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const reasonInput = useRef<HTMLInputElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const loadGeneration = useRef(0);
  const saveAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const dirty = Boolean(
    policy && enabled !== policy.allow_human_group_workspace_initiation,
  );
  const trimmedReason = reason.trim();
  const reasonError =
    trimmedReason.length < 3
      ? t("tenant.connection.sendPolicy.reasonTooShort", {
          min: formatNumber(3, locale),
        })
      : trimmedReason.length > 500
        ? t("common.forms.tooLong", { max: formatNumber(500, locale) })
        : /[\p{Cc}\p{Cf}]/u.test(trimmedReason)
          ? t("common.forms.controlCharacters")
          : null;
  const shownReasonError = showReasonError ? reasonError : null;
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      const generation = ++loadGeneration.current;
      if (!background) setLoading(true);
      try {
        const response = await fetch("/api/waha-outbound-safety", {
          cache: "no-store",
          signal,
        });
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const body = (await response.json()) as {
          policies?: WahaOutboundPolicy[];
        };
        const next = body.policies?.find(
          (item) => item.connection_id === connectionId,
        );
        if (!next)
          throw operatorLocalFailure(
            t("tenant.connection.sendPolicy.unavailable"),
          );
        if (signal?.aborted || generation !== loadGeneration.current) return;
        setPolicy(next);
        setEnabled(next.allow_human_group_workspace_initiation);
        setReason("");
        setShowReasonError(false);
        setError(null);
      } catch (loadError) {
        if (
          isAbortError(loadError) ||
          signal?.aborted ||
          generation !== loadGeneration.current
        )
          return;
        setError(
          operatorFailureMessage(
            loadError,
            t("tenant.connection.sendPolicy.errors.load"),
          ),
        );
      } finally {
        if (!background && generation === loadGeneration.current)
          setLoading(false);
      }
    },
    [connectionId, t],
  );
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => void load(false, controller.signal),
      0,
    );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [load]);
  useVisibleRefresh((signal) => load(true, signal), !dirty && !pending);
  useEffect(() => {
    draftChanged(dirty);
    return () => draftChanged(false);
  }, [dirty, draftChanged]);
  const focusAfterSave = useRef(false);
  useLayoutEffect(() => {
    if (!pending && !dirty && focusAfterSave.current) {
      focusAfterSave.current = false;
      focusResult(toggleRef.current);
    }
  }, [pending, dirty]);
  const restoreToggleFocus = () =>
    window.requestAnimationFrame(() =>
      toggleRef.current?.focus({ preventScroll: true }),
    );
  const discard = () => {
    setEnabled(policy?.allow_human_group_workspace_initiation ?? false);
    setReason("");
    setShowReasonError(false);
    setError(null);
    setNotice(null);
    saveAttempt.current = null;
    restoreToggleFocus();
  };
  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!policy || !dirty || !canWrite || pending) return;
    if (reasonError) {
      // Render the field error and its description before focus lands on the reason field (WCAG 3.3.1).
      flushSync(() => setShowReasonError(true));
      reasonInput.current?.focus();
      return;
    }
    setShowReasonError(false);
    // Enter in the reason field submits too; move focus to the busy Save button while saving.
    (
      (event.nativeEvent as SubmitEvent | undefined)?.submitter ??
      saveButtonRef.current
    )?.focus();
    const body = {
      connectionId,
      expectedVersion: policy.version,
      enabled: policy.enabled,
      inboundResponseOnly: policy.inbound_response_only,
      allowHumanGroupWorkspaceInitiation: enabled,
      responseWindowSeconds: policy.response_window_seconds,
      connectionCapacity: policy.connection_capacity,
      connectionRefillTokens: policy.connection_refill_tokens,
      connectionRefillSeconds: policy.connection_refill_seconds,
      numberCapacity: policy.number_capacity,
      numberRefillTokens: policy.number_refill_tokens,
      numberRefillSeconds: policy.number_refill_seconds,
      minimumSpacingSeconds: policy.minimum_spacing_seconds,
      reason: trimmedReason,
    };
    const fingerprint = JSON.stringify(body);
    if (saveAttempt.current?.fingerprint !== fingerprint)
      saveAttempt.current = { fingerprint, key: crypto.randomUUID() };
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/waha-outbound-safety", {
        method: "PATCH",
        headers: {
          ...mutationHeaders,
          "idempotency-key": saveAttempt.current.key,
        },
        body: fingerprint,
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as WahaOutboundPolicy;
      saveAttempt.current = null;
      setPolicy(next);
      setEnabled(next.allow_human_group_workspace_initiation);
      setReason("");
      setShowReasonError(false);
      setNotice(t("tenant.connection.sendPolicy.saved"));
      focusAfterSave.current = true;
    } catch (saveError) {
      setError(
        operatorFailureMessage(
          saveError,
          t("tenant.connection.sendPolicy.errors.save"),
        ),
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <section
      className="connection-detail-section"
      aria-labelledby="waha-send-policy-title"
    >
      <div className="connection-detail-section-head">
        <div>
          <h3 id="waha-send-policy-title">
            {t("tenant.connection.sendPolicy.title")}
          </h3>
        </div>
      </div>
      {loading ? (
        <p className="connection-detail-note" role="status">
          {t("tenant.connection.sendPolicy.loading")}
        </p>
      ) : policy ? (
        <>
          <dl className={styles.facts}>
            <div>
              <dt>{t("number.limit")}</dt>
              <dd>{sendingLimit(policy, t, locale)}</dd>
            </div>
          </dl>
          <form data-unsaved={dirty || undefined} noValidate onSubmit={save}>
            <div className="setting-row">
              <span>
                <b>{t("tenant.connection.sendPolicy.initiationTitle")}</b>
                <small id="waha-group-initiation-help">
                  {t("tenant.connection.sendPolicy.initiationBody")}
                </small>
              </span>
              <button
                ref={toggleRef}
                type="button"
                className={`switch ${enabled ? "on" : ""}`}
                aria-pressed={enabled}
                aria-expanded={dirty}
                aria-controls="waha-send-policy-change"
                aria-describedby="waha-group-initiation-help"
                aria-label={t("tenant.connection.sendPolicy.initiationToggle")}
                disabled={!canWrite || pending}
                onClick={() => {
                  setEnabled((value) => !value);
                  setReason("");
                  setShowReasonError(false);
                  setError(null);
                  setNotice(null);
                }}
              >
                <span />
              </button>
            </div>
            {dirty ? (
              <div
                id="waha-send-policy-change"
                className={styles.policyChange}
                role="status"
                aria-live="polite"
              >
                <label htmlFor="waha-send-policy-reason">
                  <span id="waha-send-policy-reason-label">
                    {t("tenant.connection.sendPolicy.reason")}{" "}
                    <small aria-hidden="true">
                      {t("common.forms.required")}
                    </small>
                  </span>
                  <input
                    ref={reasonInput}
                    id="waha-send-policy-reason"
                    value={reason}
                    required
                    dir="auto"
                    aria-labelledby="waha-send-policy-reason-label"
                    aria-invalid={Boolean(shownReasonError) || undefined}
                    aria-describedby={
                      shownReasonError
                        ? "waha-send-policy-reason-error waha-send-policy-reason-help"
                        : "waha-send-policy-reason-help"
                    }
                    onChange={(event) => setReason(event.target.value)}
                  />
                  {shownReasonError ? (
                    <small
                      id="waha-send-policy-reason-error"
                      className="field-error"
                    >
                      {shownReasonError}
                    </small>
                  ) : null}
                  <small id="waha-send-policy-reason-help">
                    {t("tenant.connection.sendPolicy.reasonHelp")}
                  </small>
                </label>
              </div>
            ) : null}
            {!canWrite ? (
              <p className="connection-detail-note">
                {t("tenant.connection.sendPolicy.readOnly")}
              </p>
            ) : null}
            {error ? (
              <div
                className="connection-detail-alert connection-detail-alert-danger"
                role="alert"
              >
                <span aria-hidden="true">!</span>
                <p>{error}</p>
              </div>
            ) : null}
            {notice ? (
              <div
                className="connection-detail-alert connection-detail-alert-success"
                role="status"
                aria-live="polite"
              >
                <span aria-hidden="true">✓</span>
                <p>{notice}</p>
              </div>
            ) : null}
            {dirty ? (
              <div
                className={`connection-detail-inline-actions ${styles.policyActions}`}
              >
                <button
                  type="button"
                  className="button secondary"
                  disabled={pending}
                  {...busyButton(pending)}
                  onClick={discard}
                >
                  {t("tenant.settings.actions.discard")}
                </button>
                <button
                  ref={saveButtonRef}
                  className="button primary"
                  type="submit"
                  {...busyButton(pending)}
                >
                  {t(
                    pending
                      ? "tenant.settings.actions.saving"
                      : "tenant.settings.actions.save",
                  )}
                </button>
              </div>
            ) : null}
          </form>
        </>
      ) : (
        <div
          className="connection-detail-alert connection-detail-alert-danger"
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.connection.sendPolicy.unavailableTitle")}</b>
            <p>{error}</p>
            <button
              type="button"
              className="button small"
              onClick={() => void load()}
            >
              {t("common.actions.retry")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
