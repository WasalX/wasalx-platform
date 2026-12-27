"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { formatDateTime, formatNumber } from "../../lib/i18n/format.ts";
import {
  platformFailureStatus,
  platformRequest,
} from "../../lib/platform-client";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { Dialog, DialogActions } from "./PlatformDialog";
import styles from "./PlatformConsole.module.css";
import type { TenantOperation, WorkspaceClosure } from "./platform-types";

type Operator = { csrfToken: string };
type Closing = ReturnType<typeof useWorkspaceClosing>;
const STEPS = [
  "EXPORTING",
  "GRACE",
  "DELETING",
  "STOPPING",
  "REMOVING",
] as const;

/** The closing of one open workspace. Each read is audited, so it is read on opening and after a change. */
export function useWorkspaceClosing(
  operator: Operator,
  tenantId: string | undefined,
  changed: () => Promise<void>,
) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<{
    tenantId: string;
    closure?: WorkspaceClosure | null;
  }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const request = useRef<{ body: string; key: string } | null>(null);
  const { csrfToken } = operator;

  const load = useCallback(
    async (id: string, signal?: AbortSignal) => {
      try {
        const { closure } = await platformRequest<{
          closure: WorkspaceClosure | null;
        }>({ csrfToken }, `tenants/${id}/closure`, { signal });
        if (!signal?.aborted) setLoaded({ tenantId: id, closure });
      } catch {
        if (!signal?.aborted) setLoaded({ tenantId: id });
      }
    },
    [csrfToken],
  );

  useEffect(() => {
    if (!tenantId) return;
    const controller = new AbortController();
    void Promise.resolve().then(() => {
      setFeedback(undefined);
      return load(tenantId, controller.signal);
    });
    return () => controller.abort();
  }, [load, tenantId]);

  async function send(
    action: "" | "/cancel" | "/retry",
    body: Record<string, unknown>,
  ) {
    if (!tenantId || busy) return false;
    const text = JSON.stringify([tenantId, action, body]);
    // An unanswered request is repeated under its first key, so it can never close twice.
    if (request.current?.body !== text)
      request.current = { body: text, key: crypto.randomUUID() };
    setBusy(true);
    setFeedback(undefined);
    try {
      const { closure } = await platformRequest<{ closure: WorkspaceClosure }>(
        operator,
        `tenants/${tenantId}/closure${action}`,
        {
          method: "POST",
          body,
          idempotencyKey: request.current.key,
        },
      );
      request.current = null;
      setLoaded({
        tenantId,
        closure: closure.state === "CANCELLED" ? null : closure,
      });
      setFeedback(
        t(
          action === "/cancel"
            ? "operator.closing.cancelled"
            : action === "/retry"
              ? "operator.closing.retried"
              : "operator.closing.started",
        ),
      );
      await changed().catch(() => undefined);
      return true;
    } catch (failure) {
      const status = platformFailureStatus(failure);
      if (status && status < 500) request.current = null;
      setFeedback(
        t(
          status === 409
            ? "platform.feedback.conflict"
            : status === 400
              ? "operator.closing.rejected"
              : "platform.feedback.failed",
        ),
      );
      if (status === 409) await load(tenantId);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const current =
    tenantId && loaded?.tenantId === tenantId ? loaded : undefined;
  return {
    closure: current?.closure,
    unavailable: Boolean(current) && current?.closure === undefined,
    reload: () => {
      if (tenantId) void load(tenantId);
    },
    busy,
    feedback,
    clearFeedback: () => setFeedback(undefined),
    send,
  };
}

export function ClosingProgress({
  closing,
  mayClose,
}: {
  closing: Closing;
  mayClose: boolean;
}) {
  const { locale, t } = useI18n();
  const [cancelling, setCancelling] = useState(false);
  const { closure, busy, feedback } = closing;
  const message =
    feedback && !cancelling ? (
      <div className={styles.feedback} role="status">
        {feedback}
      </div>
    ) : null;
  if (closing.unavailable)
    return (
      <div className={styles.alert} role="alert">
        <MarketingIcon name="alert" />
        <span>
          <b>{t("operator.closing.unavailable")}</b>
        </span>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={closing.reload}
        >
          {t("platform.error.retry")}
        </button>
      </div>
    );
  if (!closure) return message;
  const date = (value: string) =>
    formatDateTime(value, locale, { dateStyle: "medium", timeStyle: "short" });
  const steps = STEPS.filter(
    (step) => step !== "REMOVING" || closure.storage_removal,
  );
  const reached =
    closure.state === "CLOSED"
      ? steps.length
      : steps.findIndex((step) => step === closure.state);
  const detail = (index: number) => {
    if (steps[index] === "EXPORTING" && index < reached)
      return closure.export_downloaded_at
        ? t("operator.closing.downloaded", {
            time: date(closure.export_downloaded_at),
          })
        : t("operator.closing.notDownloaded");
    if (steps[index] === "GRACE" && closure.delete_after && index >= reached)
      return t("operator.closing.until", { time: date(closure.delete_after) });
    return t(
      `operator.step.${index < reached ? "done" : index > reached ? "waiting" : closure.attention ? "failed" : "current"}`,
    );
  };
  return (
    <>
      {message}
      <section
        className={`${styles.panel} ${styles.closing}`}
        aria-labelledby="platform-closing-title"
      >
        <div className={styles.panelHeader}>
          <div>
            <h2 id="platform-closing-title">
              {t(
                closure.state === "CLOSED"
                  ? "operator.closing.closedTitle"
                  : "operator.closing.title",
              )}
            </h2>
            <p>
              {closure.state === "CLOSED" && closure.closed_at
                ? t("operator.closing.closedAt", {
                    time: date(closure.closed_at),
                  })
                : closure.state === "GRACE" && Number(closure.export_parts) > 1
                  ? t("operator.closing.explain.graceParts", {
                      count: Number(closure.export_parts),
                    })
                  : t(`operator.closing.explain.${closure.state}`)}
            </p>
          </div>
          {mayClose && (closure.can_retry || closure.can_cancel) ? (
            <span className={styles.supportActions}>
              {closure.can_retry ? (
                <button
                  type="button"
                  className={styles.primaryButton}
                  disabled={busy}
                  onClick={() =>
                    void closing.send("/retry", {
                      expectedVersion: Number(closure.version),
                    })
                  }
                >
                  {t("operator.closing.retry")}
                </button>
              ) : null}
              {closure.can_cancel ? (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  disabled={busy}
                  onClick={() => {
                    closing.clearFeedback();
                    setCancelling(true);
                  }}
                >
                  {t("operator.closing.cancel")}
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
        {closure.attention ? (
          <p className={styles.closingAttention} role="alert">
            <MarketingIcon name="alert" />
            {t(`operator.closing.attention.${closure.attention}`)}
          </p>
        ) : null}
        <ol className={styles.steps}>
          {steps.map((step, index) => (
            <li
              key={step}
              data-progress={
                index < reached
                  ? "done"
                  : index > reached
                    ? "waiting"
                    : closure.attention
                      ? "failed"
                      : "current"
              }
            >
              <i aria-hidden="true" />
              <span>{t(`operator.closing.step.${step}`)}</span>
              <small>{detail(index)}</small>
            </li>
          ))}
        </ol>
      </section>
      {cancelling ? (
        <Dialog
          title={t("operator.closing.cancelTitle")}
          busy={busy}
          feedback={feedback}
          close={() => setCancelling(false)}
        >
          {(requestClose) => (
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                if (
                  await closing.send("/cancel", {
                    expectedVersion: Number(closure.version),
                  })
                )
                  setCancelling(false);
              }}
            >
              <div className={styles.warningBox}>
                <span aria-hidden="true">i</span>
                <p>
                  <b>{t("operator.closing.cancelKeeps")}</b>
                  <small>{t("operator.closing.cancelDescription")}</small>
                </p>
              </div>
              <DialogActions
                busy={busy}
                close={requestClose}
                action={t("operator.closing.cancel")}
              />
            </form>
          )}
        </Dialog>
      ) : null}
    </>
  );
}

export function CloseWorkspace({
  tenant,
  closing,
}: {
  tenant: TenantOperation;
  closing: Closing;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (
      await closing.send("", {
        confirmation: String(data.get("confirmation")).trim(),
        graceDays: Number(data.get("graceDays")),
        reason: String(data.get("reason")).trim(),
      })
    ) {
      setOpen(false);
      // The progress appears at the top of the page, above this section.
      window.scrollTo(0, 0);
    }
  }
  // Undefined means the closing is still loading or could not be read.
  if (closing.closure !== null) return null;
  return (
    <>
      <section
        className={`${styles.panel} ${styles.closeWorkspace}`}
        aria-labelledby="platform-close-title"
      >
        <div>
          <h2 id="platform-close-title">{t("operator.closing.offer")}</h2>
          <p>{t("operator.closing.offerDescription")}</p>
        </div>
        <button
          type="button"
          className={`${styles.secondaryButton} ${styles.dangerAction}`}
          disabled={closing.busy}
          onClick={() => {
            closing.clearFeedback();
            setOpen(true);
          }}
        >
          {t("operator.closing.open")}
        </button>
      </section>
      {open ? (
        <Dialog
          title={t("operator.closing.dialogTitle", { workspace: tenant.name })}
          busy={closing.busy}
          feedback={closing.feedback}
          close={() => {
            closing.clearFeedback();
            setOpen(false);
          }}
        >
          {(requestClose) => (
            <form onSubmit={(event) => void submit(event)}>
              <div className={styles.warningBox}>
                <span aria-hidden="true">!</span>
                <p>
                  <b>{t("operator.closing.warningTitle")}</b>
                  <small>{t("operator.closing.warning")}</small>
                </p>
              </div>
              <div className={styles.formGrid}>
                <label className={styles.wide}>
                  {t("operator.closing.graceDays")}
                  <select name="graceDays" defaultValue="30">
                    {[7, 14, 30, 60, 90].map((days) => (
                      <option key={days} value={days}>
                        {formatNumber(days, locale, {
                          style: "unit",
                          unit: "day",
                          unitDisplay: "long",
                        })}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.wide}>
                  {t("operator.closing.reason")}
                  <textarea
                    name="reason"
                    required
                    minLength={3}
                    maxLength={500}
                  />
                </label>
                <label className={styles.wide}>
                  <span>
                    {t("operator.closing.confirm")}{" "}
                    <bdi dir="ltr">{tenant.slug}</bdi>
                  </span>
                  <input
                    name="confirmation"
                    dir="ltr"
                    required
                    maxLength={63}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </label>
              </div>
              <DialogActions
                busy={closing.busy}
                close={requestClose}
                action={t("operator.closing.submit")}
                danger
              />
            </form>
          )}
        </Dialog>
      ) : null}
    </>
  );
}
