"use client";

import { useState, type ReactNode } from "react";
import { guardBusyButton } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { InlineConfirmation, ModalDialog } from "../ModalDialog";
import styles from "./PlatformConsole.module.css";

/** The console's dialog frame: it asks before discarding typed values. */
export function Dialog({
  title,
  context,
  close,
  feedback,
  busy,
  children,
}: {
  title: ReactNode;
  context?: string;
  close: () => void;
  feedback?: string;
  busy: boolean;
  children: (requestClose: () => void) => ReactNode;
}) {
  const { t } = useI18n();
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const requestClose = () => {
    if (busy) return;
    if (dirty) setConfirmClose(true);
    else close();
  };
  return (
    <ModalDialog
      close={requestClose}
      className={styles.backdrop}
      aria-labelledby="platform-dialog-title"
    >
      <section
        className={styles.dialog}
        data-unsaved={dirty || undefined}
        onChangeCapture={(event) => {
          if (
            event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLSelectElement ||
            event.target instanceof HTMLTextAreaElement
          )
            setDirty(true);
        }}
      >
        <header>
          <div>
            {context ? (
              <p className={styles.eyebrow} dir="auto">
                {context}
              </p>
            ) : null}
            <h2 id="platform-dialog-title">{title}</h2>
          </div>
          <button
            type="button"
            disabled={busy}
            aria-label={t("platform.actions.closeDialog")}
            onClick={requestClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>
        {feedback ? (
          <div className={styles.dialogFeedback} role="alert">
            {feedback}
          </div>
        ) : null}
        {children(requestClose)}
        {confirmClose ? (
          <InlineConfirmation
            className={styles.discardConfirmation}
            aria-labelledby="platform-discard-title"
            cancel={() => setConfirmClose(false)}
          >
            <div>
              <b id="platform-discard-title">
                {t("platform.dialog.discard.title")}
              </b>
              <p>{t("platform.dialog.discard.body")}</p>
            </div>
            <div>
              <button
                type="button"
                className={styles.secondaryButton}
                data-inline-confirm-initial-focus
                onClick={() => setConfirmClose(false)}
              >
                {t("platform.dialog.discard.keepEditing")}
              </button>
              <button
                type="button"
                className={styles.dangerButton}
                onClick={close}
              >
                {t("platform.dialog.discard.discard")}
              </button>
            </div>
          </InlineConfirmation>
        ) : null}
      </section>
    </ModalDialog>
  );
}
export type DialogProps = {
  busy: boolean;
  feedback?: string;
  close: () => void;
  submit: (body: Record<string, unknown>) => void;
};
export function DialogActions({
  busy,
  close,
  action,
  danger = false,
}: {
  busy: boolean;
  close: () => void;
  action: string;
  danger?: boolean;
}) {
  const { t } = useI18n();
  return (
    <footer className={styles.dialogActions}>
      <button
        type="button"
        className={styles.secondaryButton}
        disabled={busy}
        onClick={close}
      >
        {t("platform.actions.cancel")}
      </button>
      <button
        type="submit"
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        onClickCapture={guardBusyButton}
        className={danger ? styles.dangerButton : styles.primaryButton}
      >
        {busy ? t("platform.actions.submitting") : action}
      </button>
    </footer>
  );
}
