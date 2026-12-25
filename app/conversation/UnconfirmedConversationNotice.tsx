"use client";

import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { useUnconfirmedStart } from "./new-conversation-pending";
import styles from "./NewConversation.module.css";

/** Stands in the Inbox while the dialog is closed and a result is still unknown. */
export function UnconfirmedConversationNotice({
  onReview,
  recoveryScope,
}: {
  onReview: () => void;
  recoveryScope: string;
}) {
  const { t } = useI18n();
  const unconfirmed = useUnconfirmedStart(recoveryScope);
  if (!unconfirmed) return null;
  return (
    <div className={styles.notice} data-unsaved role="status">
      <p>{t("newConversation.pending")}</p>
      <Button onClick={onReview}>{t("newConversation.review")}</Button>
    </div>
  );
}
