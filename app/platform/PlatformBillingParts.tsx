"use client";
import { busyButton } from "../design-system/primitives";
import { useState, type FormEvent, type ReactNode } from "react";
import type { ZatcaMessage } from "../../packages/core/src/billing.ts";
import billingStyles from "../billing/Billing.module.css";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import styles from "./PlatformConsole.module.css";

export type Save = (
  path: string,
  body: Record<string, unknown>,
) => Promise<void>;

export function failureStatus(problem: unknown) {
  return problem && typeof problem === "object" && "status" in problem
    ? problem.status
    : undefined;
}

export function Panel({
  action,
  children,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  title: string;
}) {
  return (
    <section aria-label={title} className={styles.panel}>
      <div className={styles.panelHeader}>
        <h2>{title}</h2>
        {action}
      </div>
      <div className={billingStyles.panelBody}>{children}</div>
    </section>
  );
}

export function useSave(save: Save) {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refusal = (problem: unknown) => {
    const { code, details } = Object(problem) as {
      code?: string;
      details?: ZatcaMessage[];
    };
    if (
      code !== "ZATCA_REFUSED" &&
      code !== "ZATCA_UNREACHABLE" &&
      code !== "ZATCA_SELLER_INCOMPLETE" &&
      code !== "ZATCA_CONFORMANCE_REQUIRED"
    )
      return null;
    return [
      t(`operatorBilling.zatca.error.${code}`),
      ...(details ?? []).map((item) => item.text || item.code),
    ].join(" ");
  };
  const submit: Save = async (path, body) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await save(path, body);
    } catch (problem) {
      setError(refusal(problem) ?? t("operatorBilling.errors.save"));
    } finally {
      setSaving(false);
    }
  };
  return { error, saving, submit };
}

export function FormDialog({
  action,
  busy,
  children,
  close,
  danger = false,
  error,
  submit,
  title,
}: {
  action: string;
  busy: boolean;
  children: ReactNode;
  close: () => void;
  danger?: boolean;
  error: string | null;
  submit: (form: FormData) => void;
  title: string;
}) {
  const { t } = useI18n();
  const guard = useDialogCloseGuard(close, busy);
  return (
    <ModalDialog
      aria-labelledby="platform-billing-dialog"
      className={styles.backdrop}
      close={guard.requestClose}
    >
      <form
        className={styles.dialog}
        data-unsaved={guard.dirty || undefined}
        onChangeCapture={guard.markDirty}
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          submit(new FormData(event.currentTarget));
        }}
      >
        <header>
          <h2 id="platform-billing-dialog">{title}</h2>
          <button
            aria-label={t("platform.actions.closeDialog")}
            onClick={guard.requestClose}
            type="button"
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>
        {error ? (
          <div className={styles.dialogFeedback} role="alert">
            {error}
          </div>
        ) : null}
        <DirtyCloseConfirmation guard={guard} />
        {children}
        <footer className={styles.dialogActions}>
          <button
            className={styles.secondaryButton}
            disabled={busy}
            {...busyButton(busy)}
            onClick={guard.requestClose}
            type="button"
          >
            {t("platform.actions.cancel")}
          </button>
          <button
            className={danger ? styles.dangerButton : styles.primaryButton}
            disabled={busy}
            {...busyButton(busy)}
          >
            {action}
          </button>
        </footer>
      </form>
    </ModalDialog>
  );
}
