"use client";

import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { Button } from "../design-system/primitives";
import {
  mailboxProvider,
  type MailboxProvider,
  type MailboxRow,
} from "../../lib/mailbox-contract";
import styles from "../teams/AdminPages.module.css";

export function MailboxAuthorization({
  row,
  providers,
  disabled,
  authorizing,
  onAuthorize,
  onPause,
}: {
  row: MailboxRow;
  providers: MailboxProvider[];
  disabled: boolean;
  authorizing: boolean;
  onAuthorize: () => void;
  onPause: () => void;
}) {
  const { t } = useI18n();
  const provider = mailboxProvider(row);
  const available = provider && providers.includes(provider);
  return (
    <div className={styles.band} data-hue={row.active ? "teal" : "gray"}>
      <MarketingIcon name="email" />
      <div className={styles.bandText}>
        <b>{row.active ? t("mailboxes.active") : t("emailSetup.inactive")}</b>
        {provider ? (
          <p>
            <bdi>{t(`emailSetup.${provider}`)}</bdi>
          </p>
        ) : null}
        {!available ? <p role="status">{t("emailSetup.unavailable")}</p> : null}
      </div>
      <div className={styles.actions}>
        {row.active ? (
          <Button disabled={disabled} onClick={onPause}>
            {t("mailboxes.pause")}
          </Button>
        ) : null}
        {available ? (
          <Button
            disabled={disabled}
            loading={authorizing}
            onClick={onAuthorize}
            variant="primary"
          >
            {t(
              row.active || row.verification === "VERIFIED"
                ? "emailSetup.reauthorize"
                : "emailSetup.authorize",
            )}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
