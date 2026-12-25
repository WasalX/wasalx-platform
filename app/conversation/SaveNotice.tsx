import { useState } from "react";
import { useI18n } from "../I18nProvider";
import styles from "./ConversationDetails.module.css";

/** One short line under what was being saved, with its single way forward. */
export function SaveNotice({
  status,
  onCheck,
  onRetry,
}: {
  status: "idle" | "saving" | "unknown" | "failed";
  onCheck: () => Promise<void>;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [checking, setChecking] = useState(false);
  if (status !== "unknown" && status !== "failed") return null;
  return (
    <p className={styles.notice} role="alert">
      {status === "unknown"
        ? t("details.saveUnknown")
        : t("details.saveFailed")}
      {status === "unknown" ? (
        <button
          disabled={checking}
          onClick={async () => {
            setChecking(true);
            await onCheck();
            setChecking(false);
          }}
          type="button"
        >
          {t("details.checkAgain")}
        </button>
      ) : onRetry ? (
        <button onClick={onRetry} type="button">
          {t("details.tryAgain")}
        </button>
      ) : null}
    </p>
  );
}
