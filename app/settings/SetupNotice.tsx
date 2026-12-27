"use client";

import type { FormEvent, ReactNode } from "react";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { EmptyNote, IconButton } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { privilegedStepUpHref } from "../tenant-ui";
import type { SetupOutcome, SetupProblem, SetupState } from "./setup-records";
import styles from "./setup.module.css";
import type { SetupRecordsHandle } from "./use-setup-records";

const problemText = {
  reauthenticate: "workspaceSetup.problem.reauthenticate",
  conflict: "workspaceSetup.problem.conflict",
  invalid: "workspaceSetup.problem.invalid",
  refused: "workspaceSetup.problem.refused",
  storage: "workspaceSetup.problem.storage",
  check_failed: "workspaceSetup.problem.checkFailed",
} as const satisfies Record<SetupProblem, string>;

/** Failures and unknown outcomes of one setup screen. Shows nothing while all is well. */
export function SetupNotice({
  conflict,
  onSettled,
  records,
  returnTo,
  state,
}: {
  /** What the person can do about a conflict. Replaces the general text. */
  conflict?: ReactNode;
  /** The unknown write was found, or stopped before it arrived. */
  onSettled: (outcome: SetupOutcome) => void;
  records: SetupRecordsHandle;
  /** Where the person comes back to after signing in again, such as `/app?view=settings&tab=hours`. */
  returnTo: string;
  state: SetupState<unknown>;
}) {
  const { t } = useI18n();
  const check = async (cancel: boolean) => {
    const outcome = await records.check(cancel);
    if (outcome.state === "applied" || outcome.state === "cancelled")
      onSettled(outcome);
  };
  const signIn = (
    <a className="wx-button" href={privilegedStepUpHref(returnTo)}>
      {t("tenant.session.signIn")}
    </a>
  );
  if (state.corrupt)
    return (
      <div className={styles.notice} role="alert">
        <p>{t("workspaceSetup.recovery.corrupt")}</p>
        <Button onClick={() => records.clearRecovery()}>
          {t("workspaceSetup.recovery.continue")}
        </Button>
      </div>
    );
  if (state.pending && state.busy !== "write")
    return (
      <div className={styles.notice} role="alert">
        <p>
          {t("workspaceSetup.recovery.unknown")}
          {state.problem ? ` ${t(problemText[state.problem])}` : null}
        </p>
        {state.problem === "reauthenticate" ? signIn : null}
        <Button
          disabled={state.busy !== null}
          onClick={() => void check(false)}
        >
          {t("workspaceSetup.recovery.check")}
        </Button>
        <Button disabled={state.busy !== null} onClick={() => void check(true)}>
          {t("workspaceSetup.recovery.cancel")}
        </Button>
      </div>
    );
  if (!state.problem) return null;
  return (
    <div className={styles.notice} data-tone="danger" role="alert">
      {state.problem === "conflict" && conflict ? (
        conflict
      ) : (
        <p>{t(problemText[state.problem])}</p>
      )}
      {state.problem === "reauthenticate" ? signIn : null}
    </div>
  );
}

/** Loading, no access, unavailable and failed. Null when the list can be shown. */
export function SetupListState({
  records,
  state,
}: {
  records: SetupRecordsHandle;
  state: SetupState<unknown>;
}) {
  const { t } = useI18n();
  if (state.load === "ready" && state.page) return null;
  if (state.load === "loading" || state.load === "ready")
    return (
      <div aria-busy="true" className={styles.loading} role="status">
        <span className="sr-only">{t("workspaceSetup.state.loading")}</span>
        <span aria-hidden="true" className="wx-skeleton-stack">
          <span />
          <span />
          <span />
        </span>
      </div>
    );
  if (state.load === "failed")
    return (
      <EmptyNote
        action={
          <Button onClick={() => void records.reload()}>
            {t("common.actions.retry")}
          </Button>
        }
        icon="alert"
        title={t("workspaceSetup.state.failed")}
      />
    );
  return (
    <EmptyNote
      icon={state.load === "denied" ? "lock" : "info"}
      title={t(
        state.load === "denied"
          ? "workspaceSetup.state.denied"
          : "workspaceSetup.state.unavailable",
      )}
    />
  );
}

/** A small form in a dialog. Asks before unsaved changes are lost. */
export function SetupDialog({
  busy = false,
  children,
  close,
  dirty = false,
  footer,
  onSubmit,
  title,
}: {
  busy?: boolean;
  children: ReactNode;
  close: () => void;
  dirty?: boolean;
  /** The buttons. The cancel button gets its guarded close from here. */
  footer: (requestClose: () => void) => ReactNode;
  onSubmit?: () => void;
  title: string;
}) {
  const { t } = useI18n();
  const guard = useDialogCloseGuard(close, busy, dirty, "form");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // The dialog is inside the page, so its submit must not reach a form around it.
    event.stopPropagation();
    if (!busy) onSubmit?.();
  };
  return (
    <ModalDialog
      aria-labelledby="setup-dialog-title"
      className="modal-backdrop"
      close={guard.requestClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) guard.requestClose();
      }}
    >
      <form
        className={`modal ${styles.dialog}`}
        data-unsaved={dirty || undefined}
        noValidate
        onSubmit={submit}
      >
        <div className={styles.dialogHead}>
          <h2 id="setup-dialog-title">{title}</h2>
          <IconButton
            disabled={busy}
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </div>
        <DirtyCloseConfirmation guard={guard} />
        <div className={styles.dialogBody}>{children}</div>
        <div className={styles.dialogFoot}>{footer(guard.requestClose)}</div>
      </form>
    </ModalDialog>
  );
}
