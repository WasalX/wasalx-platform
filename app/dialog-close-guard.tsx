"use client";
import { useEffect, useState } from "react";
import { InlineConfirmation } from "./ModalDialog";
import { useI18n } from "./I18nProvider";

// Only on-demand dialogs use the guard, so it stays out of the /app first load (#1429).
export function useDialogCloseGuard(
  close: () => void,
  busy = false,
  controlledDirty?: boolean,
  controlledDirtyToken?: unknown,
) {
  const [localDirty, setLocalDirty] = useState(false);
  const dirty = controlledDirty ?? localDirty;
  const dirtyToken =
    controlledDirty === undefined ? "local" : controlledDirtyToken;
  const [confirmToken, setConfirmToken] = useState<unknown>(null);
  useEffect(() => {
    if (!dirty) return;
    const protectDraft = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [dirty]);
  const requestClose = () => {
    if (busy) return;
    if (dirty) setConfirmToken(dirtyToken);
    else close();
  };
  return {
    dirty,
    confirmClose: dirty && confirmToken === dirtyToken,
    markDirty: () => setLocalDirty(true),
    resetDirty: () => {
      setLocalDirty(false);
      setConfirmToken(null);
    },
    requestClose,
    keepEditing: () => setConfirmToken(null),
    discard: () => {
      if (!busy) close();
    },
  };
}

export function DirtyCloseConfirmation({
  guard,
}: {
  guard: ReturnType<typeof useDialogCloseGuard>;
}) {
  const { t } = useI18n();
  if (!guard.confirmClose) return null;
  return (
    <InlineConfirmation
      className="inline-warning dialog-discard-confirm"
      aria-labelledby="dialog-discard-title"
      cancel={guard.keepEditing}
    >
      <strong id="dialog-discard-title">
        {t("tenant.dialog.discard.title")}
      </strong>
      <p>{t("tenant.dialog.discard.body")}</p>
      <div className="modal-actions">
        <button
          type="button"
          className="button secondary"
          data-inline-confirm-initial-focus
          onClick={guard.keepEditing}
        >
          {t("tenant.dialog.discard.keepEditing")}
        </button>
        <button
          type="button"
          className="button connection-detail-danger-button"
          onClick={guard.discard}
        >
          {t("tenant.dialog.discard.confirm")}
        </button>
      </div>
    </InlineConfirmation>
  );
}
