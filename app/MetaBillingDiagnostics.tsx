"use client";
import { busyButton, guardBusyButton } from "./design-system/primitives";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { createLatestRequestFence } from "../lib/operator-ui";
import type { MetaBillingDiagnosticView } from "../lib/control-plane-data";
import { localizedUiError, type UiErrorCode } from "../lib/ui-error";
import { formatDateTime } from "../lib/i18n/format";
import { Card } from "./design-system/kit";
import { MarketingIcon } from "./MarketingIcon";
import styles from "./MetaAdmin.module.css";

export function MetaBillingDiagnostics({
  connectionId,
  canConfigure,
  mutationHeaders,
  refreshKey,
  observed: report,
}: {
  connectionId: string;
  canConfigure: boolean;
  mutationHeaders: Record<string, string>;
  refreshKey: number;
  /** Says whether the last check found a payment method; null while unknown. */
  observed?: (payment: "PRESENT" | "NONE" | null) => void;
}) {
  const { t, locale } = useI18n();
  const scope = `${connectionId}:${refreshKey}:${locale}`;
  const [read, setRead] = useState<{
    scope: string;
    view: MetaBillingDiagnosticView | null;
    error: { code: UiErrorCode; message: string } | null;
  }>({ scope: "", view: null, error: null });
  const [sendingScope, setSendingScope] = useState<string | null>(null);
  const loading = read.scope !== scope,
    view = loading ? null : read.view,
    error = loading ? null : read.error,
    sending = sendingScope === scope;
  const fence = useRef(createLatestRequestFence()),
    intent = useRef<{ connectionId: string; key: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  const path = `/api/connections/${encodeURIComponent(connectionId)}/meta/billing-diagnostic`;
  const load = useCallback(async () => {
    const request = fence.current.begin();
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    try {
      const response = await fetch(path, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw await requestFailure(response);
      const next = (await response.json()) as MetaBillingDiagnosticView;
      if (!fence.current.isCurrent(request)) return;
      setRead({ scope, view: next, error: null });
    } catch (failure) {
      if (fence.current.isCurrent(request))
        setRead({
          scope,
          view: null,
          error: localizedUiError(locale, failure),
        });
    } finally {
      if (fence.current.isCurrent(request)) setSendingScope(null);
    }
  }, [path, locale, scope]);
  useEffect(() => {
    const ownedFence = fence.current;
    void load();
    return () => {
      ownedFence.invalidate();
      active.current?.abort();
    };
  }, [load]);
  const pending =
    sending ||
    ["QUEUED", "RUNNING", "FAILED_RETRYABLE"].includes(view?.state ?? "");
  useEffect(() => {
    if (!pending || sending) return;
    const timer = setTimeout(() => void load(), 2000);
    return () => clearTimeout(timer);
  }, [pending, sending, load, view]);
  async function check() {
    if (intent.current?.connectionId !== connectionId)
      intent.current = { connectionId, key: crypto.randomUUID() };
    setSendingScope(scope);
    setRead((previous) => ({ ...previous, error: null }));
    const request = fence.current.begin();
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    try {
      const response = await fetch(path, {
        method: "POST",
        signal: controller.signal,
        headers: {
          ...mutationHeaders,
          "content-type": "application/json",
          "idempotency-key": intent.current.key,
        },
        body: "{}",
      });
      if (!response.ok) throw await requestFailure(response);
      if (!fence.current.isCurrent(request)) return;
      intent.current = null;
      setSendingScope(null);
      await load();
    } catch (failure) {
      if (fence.current.isCurrent(request))
        setRead((previous) => ({
          ...previous,
          error: localizedUiError(locale, failure),
        }));
    } finally {
      if (fence.current.isCurrent(request)) setSendingScope(null);
    }
  }
  const diagnostic = view?.diagnostic;
  const failed = ["FAILED_TERMINAL", "CANCELLED"].includes(view?.state ?? "");
  const observed = diagnostic?.reason === "OBSERVED";
  const present = observed && diagnostic.paymentMethod === "PRESENT";
  const missing = observed && diagnostic.paymentMethod === "NONE";
  const payment = present ? "PRESENT" : missing ? "NONE" : null;
  useEffect(() => report?.(payment), [payment, report]);
  const outcome = loading
    ? "loading"
    : pending
      ? "checking"
      : diagnostic
        ? diagnostic.reason === "READ_UNAVAILABLE"
          ? "unavailable"
          : !observed
            ? "held"
            : present
              ? "present"
              : missing
                ? "none"
                : "unavailable"
        : view
          ? failed
            ? "unavailable"
            : "empty"
          : null;
  return (
    <Card className={styles.card} aria-labelledby="meta-payment-title">
      <div className={styles.head}>
        <h3 id="meta-payment-title">{t("tenant.connection.payment.title")}</h3>
        {canConfigure ? (
          <button
            type="button"
            className="button small secondary"
            disabled={loading}
            {...busyButton(loading)}
            aria-busy={pending || undefined}
            aria-disabled={pending || undefined}
            onClickCapture={guardBusyButton}
            onClick={() => void check()}
          >
            {t(
              pending
                ? "tenant.connection.payment.checking"
                : "tenant.connection.payment.check",
            )}
          </button>
        ) : null}
      </div>
      <div role="status" aria-live="polite">
        {outcome ? (
          <div
            className={styles.status}
            data-hue={present ? "teal" : missing ? "amber" : "gray"}
          >
            <MarketingIcon name={present ? "check" : "info"} />
            <div>
              <p>{t(`tenant.connection.payment.${outcome}`)}</p>
              {observed && diagnostic.accountOwner === "REPORTED" ? (
                <p className={styles.note}>
                  {t("tenant.connection.payment.ownerReported")}
                </p>
              ) : null}
              {diagnostic ? (
                <p className={styles.note}>
                  {t("tenant.connection.payment.checkedAt")}{" "}
                  <time dateTime={diagnostic.checkedAt}>
                    {formatDateTime(diagnostic.checkedAt, locale)}
                  </time>
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      <p className={styles.note}>{t("tenant.connection.payment.limits")}</p>
      {error ? (
        <div role="alert" className={`${styles.alert} ${styles.alertRow}`}>
          <div>
            <p>{error.message}</p>
            {error.code === "REAUTHENTICATION_REQUIRED" ? (
              <a
                className="button small secondary"
                href={`/auth/login?step_up=privileged&return_to=${encodeURIComponent(`/app?view=connections&connection=${connectionId}`)}`}
              >
                {t("tenant.connection.reauthenticate")}
              </a>
            ) : null}
          </div>
          <button
            type="button"
            className="button small"
            disabled={sending}
            {...busyButton(sending)}
            onClick={() => void load()}
          >
            {t("common.actions.retry")}
          </button>
        </div>
      ) : null}
    </Card>
  );
}

async function requestFailure(response: Response) {
  const body = (await response.json().catch(() => null)) as {
    code?: unknown;
  } | null;
  return Object.assign(new Error("Request unavailable"), {
    status: response.status,
    code: typeof body?.code === "string" ? body.code : undefined,
  });
}
