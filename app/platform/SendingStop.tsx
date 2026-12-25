"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { formatDateTime } from "../../lib/i18n/format.ts";
import {
  platformFailureStatus,
  platformRequest,
} from "../../lib/platform-client";
import { useI18n } from "../I18nProvider";
import { Tag } from "../design-system/kit";
import { Dialog, DialogActions } from "./PlatformDialog";
import styles from "./PlatformConsole.module.css";
import type { SendingControl } from "./platform-types";

const PATH = "waha-outbound-safety";

/** Stops or resumes sending from linked phones in every workspace. The official WhatsApp API does not pass this control. */
export function SendingStop({
  operator,
  mayChange,
}: {
  operator: { csrfToken: string };
  mayChange: boolean;
}) {
  const { locale, t } = useI18n();
  const [control, setControl] = useState<SendingControl | null>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const { csrfToken } = operator;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const value = await platformRequest<SendingControl>(
          { csrfToken },
          PATH,
          { signal },
        );
        if (!signal?.aborted) setControl(value);
      } catch {
        if (!signal?.aborted) setControl(null);
      }
    },
    [csrfToken],
  );
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!control || busy) return;
    const reason = String(
      new FormData(event.currentTarget).get("reason"),
    ).trim();
    setBusy(true);
    setFeedback(undefined);
    try {
      await platformRequest(operator, PATH, {
        method: "PATCH",
        body: {
          expectedVersion: Number(control.version),
          enabled: !control.enabled,
          reason,
        },
      });
      setOpen(false);
      await load();
    } catch (failure) {
      const conflict = platformFailureStatus(failure) === 409;
      setFeedback(
        t(conflict ? "platform.feedback.conflict" : "platform.feedback.failed"),
      );
      if (conflict) await load();
    } finally {
      setBusy(false);
    }
  }

  if (control === undefined) return null;
  if (control === null)
    return (
      <section
        className={`${styles.panel} ${styles.closeWorkspace}`}
        role="alert"
      >
        <div>
          <h2>{t("operator.sending.title")}</h2>
          <p>{t("operator.sending.unavailable")}</p>
        </div>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => void load()}
        >
          {t("platform.error.retry")}
        </button>
      </section>
    );
  const stopping = control.enabled;
  return (
    <>
      <section
        className={`${styles.panel} ${styles.closeWorkspace}`}
        aria-labelledby="platform-sending-title"
      >
        <div>
          <h2 id="platform-sending-title">
            {t("operator.sending.title")}{" "}
            {control.enabled ? (
              <Tag className={styles.statusOk} hue="teal" icon="check">
                {t("operator.sending.on")}
              </Tag>
            ) : (
              <Tag filled hue="coral" icon="alert">
                {t("operator.sending.stopped")}
              </Tag>
            )}
          </h2>
          <p>{t("operator.sending.scope")}</p>
          {control.enabled ? null : (
            <p>
              <bdi>{control.reason}</bdi> ·{" "}
              <time dateTime={control.updatedAt}>
                {formatDateTime(control.updatedAt, locale, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </time>
            </p>
          )}
        </div>
        {mayChange ? (
          <button
            type="button"
            className={`${styles.secondaryButton} ${stopping ? styles.dangerAction : ""}`}
            onClick={() => {
              setFeedback(undefined);
              setOpen(true);
            }}
          >
            {t(stopping ? "operator.sending.stop" : "operator.sending.resume")}
          </button>
        ) : null}
      </section>
      {open ? (
        <Dialog
          title={t(
            stopping
              ? "operator.sending.stopTitle"
              : "operator.sending.resumeTitle",
          )}
          busy={busy}
          feedback={feedback}
          close={() => setOpen(false)}
        >
          {(requestClose) => (
            <form onSubmit={(event) => void submit(event)}>
              <div className={styles.warningBox}>
                <span aria-hidden="true">{stopping ? "!" : "i"}</span>
                <p>
                  <b>
                    {t(
                      stopping
                        ? "operator.sending.stopWarning"
                        : "operator.sending.resumeWarning",
                    )}
                  </b>
                  <small>{t("operator.sending.scope")}</small>
                </p>
              </div>
              <div className={styles.formGrid}>
                <label className={styles.wide}>
                  {t("platform.form.operationalReason")}
                  <textarea
                    name="reason"
                    required
                    minLength={3}
                    maxLength={500}
                  />
                </label>
              </div>
              <DialogActions
                busy={busy}
                close={requestClose}
                action={t(
                  stopping
                    ? "operator.sending.stop"
                    : "operator.sending.resume",
                )}
                danger={stopping}
              />
            </form>
          )}
        </Dialog>
      ) : null}
    </>
  );
}
