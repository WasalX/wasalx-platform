"use client";

import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { Card, EmptyNote, Tag, hueFor } from "../design-system/kit";
import type { MailboxRow } from "../../lib/mailbox-contract";
import styles from "../teams/AdminPages.module.css";

type Team = { id: string; name: string };

export function MailboxList({
  disabled,
  loading,
  onOpen,
  rows,
  teams,
}: {
  disabled: boolean;
  loading: boolean;
  onOpen: (row: MailboxRow) => void;
  rows: MailboxRow[];
  teams: readonly Team[];
}) {
  const { t } = useI18n();
  if (!rows.length)
    return (
      <Card>
        {loading ? (
          <p className="workspace-access-state" role="status">
            {t("mailboxes.loading")}
          </p>
        ) : (
          <EmptyNote icon="email" title={t("mailboxes.empty")} />
        )}
      </Card>
    );
  return (
    <Card className={styles.listCard} flush>
      <div aria-hidden="true" className={styles.head}>
        <span className={styles.main}>{t("mailboxes.address")}</span>
        <span className={styles.cell}>{t("mailboxes.team")}</span>
        <span className={styles.cell}>{t("teams.status")}</span>
      </div>
      <ul className={styles.list} role="list">
        {rows.map((row) => {
          const team =
            row.team_name ||
            teams.find((item) => item.id === row.config.team_id)?.name;
          return (
            <li className={styles.line} key={row.id}>
              <span className={styles.main}>
                <button
                  className={styles.name}
                  data-mailbox={row.id}
                  disabled={disabled}
                  onClick={() => onOpen(row)}
                  type="button"
                >
                  <bdi dir="ltr">{row.config.email}</bdi>
                </button>
              </span>
              <span className={styles.cell}>
                {team ? <Tag hue={hueFor(team)}>{team}</Tag> : null}
              </span>
              <span className={styles.cell}>
                <MailboxState row={row} />
              </span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function MailboxState({ row }: { row: MailboxRow }) {
  const { t } = useI18n();
  if (row.active)
    return (
      <span className={styles.ok}>
        <MarketingIcon name="check" />
        {t("mailboxes.active")}
      </span>
    );
  if (row.verification === "VERIFIED")
    return <span className={styles.plain}>{t("mailboxes.paused")}</span>;
  if (row.verification === "NOT_VERIFIED")
    return (
      <span className={styles.plain}>
        {t("mailboxes.verification.NOT_VERIFIED")}
      </span>
    );
  return (
    <Tag
      filled
      hue={row.verification === "FAILED" ? "coral" : "amber"}
      icon={row.verification === "RUNNING" ? "clock" : "alert"}
    >
      {t(`mailboxes.verification.${row.verification}`)}
    </Tag>
  );
}
