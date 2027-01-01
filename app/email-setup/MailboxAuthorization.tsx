"use client";

import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { Button } from "../design-system/primitives";
import {
  mailboxProvider,
  type MailboxProvider,
  type MailboxRow,
} from "../../lib/mailbox-contract";
import { mailboxOAuthMessages } from "./oauth";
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
  const { locale, t } = useI18n();
  const oauth = mailboxOAuthMessages[locale];
  const provider = mailboxProvider(row);
  const available = provider && providers.includes(provider);
  return (
    <div className={styles.band} data-hue={row.active ? "teal" : "gray"}>
      <MarketingIcon name="email" />
      <div className={styles.bandText}>
        <b>{row.active ? t("mailboxes.active") : oauth.inactive}</b>
        {provider ? (
          <p>
            <bdi>{oauth[provider]}</bdi>
          </p>
        ) : null}
        {!available ? <p role="status">{oauth.unavailable}</p> : null}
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
            {row.active || row.verification === "VERIFIED"
              ? oauth.reauthorize
              : oauth.authorize}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
