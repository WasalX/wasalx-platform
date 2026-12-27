"use client";

import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { Button } from "../design-system/primitives";
import { IconButton } from "../design-system/kit";
import { formatNumber } from "../../lib/i18n/format";
import styles from "./AdminPages.module.css";

/** Says what stops and what stays before a team is turned off. The server moves nothing by itself. */
export function TeamTurnOff({
  emails,
  name,
  onClose,
  onConfirm,
  open,
}: {
  emails: readonly string[];
  name: string;
  onClose: () => void;
  onConfirm: () => void;
  /** Undefined when the number of open conversations is not known. */
  open: number | undefined;
}) {
  const { locale, t } = useI18n();
  return (
    <ModalDialog
      aria-labelledby="team-off-heading"
      className="modal-backdrop"
      close={onClose}
    >
      <div className="modal">
        <div className="modal-head">
          <h2 id="team-off-heading">{t("teams.turnOffTitle", { name })}</h2>
          <IconButton icon="close" label={t("teams.close")} onClick={onClose} />
        </div>
        <div className={styles.dialogBody}>
          <p>{t("teams.turnOffNew", { name })}</p>
          {open === 0 ? null : (
            <p>
              {open === undefined
                ? t("teams.turnOffOpenUnknown")
                : t("teams.turnOffOpen", { count: formatNumber(open, locale) })}
            </p>
          )}
          {emails.length ? (
            <div>
              <p>{t("teams.turnOffEmail")}</p>
              <ul>
                {emails.map((email) => (
                  <li key={email}>
                    <bdi dir="ltr">{email}</bdi>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        <div className={`modal-actions ${styles.dialogActions}`}>
          <Button data-modal-cancel onClick={onClose}>
            {t("teams.keepOn")}
          </Button>
          <Button onClick={onConfirm} variant="primary">
            {t("teams.turnOff")}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
