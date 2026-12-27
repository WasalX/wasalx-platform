"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./AccountPanel.module.css";
import {
  createAvailability,
  HIDDEN_AVAILABILITY,
  type AvailabilityView,
} from "./availability";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import type { WorkspaceExecutor } from "./settings/workspace-executor";

/** The person's own switch for new cases, on the account page and on an agent's Home. */
export function AvailabilityRow({ execute }: { execute: WorkspaceExecutor }) {
  const { t } = useI18n();
  const [view, setView] = useState<AvailabilityView>(HIDDEN_AVAILABILITY);
  const control = useRef<ReturnType<typeof createAvailability> | null>(null);
  useEffect(() => {
    const next = createAvailability(execute, setView);
    control.current = next;
    void next.load();
    return next.stop;
  }, [execute]);
  if (view.available === null) return null;
  const unknown = view.problem === "unknown";
  return (
    <div className={styles.setting}>
      <span id="account-available">{t("account.available")}</span>
      <button
        aria-busy={view.saving || undefined}
        aria-checked={view.available}
        aria-describedby={view.problem ? "account-availability" : undefined}
        aria-disabled={view.saving || unknown || undefined}
        aria-labelledby="account-available"
        className={styles.switch}
        onClick={() => void control.current?.toggle()}
        role="switch"
        type="button"
      >
        <span aria-hidden="true" />
      </button>
      {view.problem ? (
        <div className={styles.problem}>
          <p id="account-availability" role="alert">
            {t(
              unknown
                ? "account.availabilityUnknown"
                : "account.availabilityFailed",
            )}
          </p>
          {unknown ? (
            <Button onClick={() => void control.current?.checkAgain()}>
              {t("account.checkAgain")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
