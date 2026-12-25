"use client";

import { useEffect, useId, useState } from "react";
import type { InboxDetail } from "../../lib/inbox-contract";
import { formatPastRelativeTime } from "../../lib/i18n/format";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { IconButton } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { caseHistory, type CaseHistoryRow } from "./case-history";
import styles from "./cases.module.css";

const TICKET_ID = /^[1-9][0-9]{0,15}$/u;

export function CaseDetails({
  close,
  execute,
  openTicket,
  row,
  rows,
  startNext,
  status,
}: {
  close: () => void;
  /** Loads team, owner and customer. Without it the panel shows only the link. */
  execute?: WorkspaceExecutor;
  openTicket?: (ticket: string) => void;
  row: CaseHistoryRow & { group_name: string };
  rows: readonly CaseHistoryRow[];
  /** Left out for read-only roles and ended links. */
  startNext?: () => void;
  status: React.ReactNode;
}) {
  const { locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  const titleId = useId();
  const [context, setContext] = useState<InboxDetail | "failed" | null>(null);
  const ticketId = row.zammad_ticket_id;
  const readable = Boolean(execute && openTicket && TICKET_ID.test(ticketId));

  useEffect(() => {
    if (!readable || !execute) return;
    const controller = new AbortController();
    void execute<InboxDetail>(
      "SHOW",
      { ticket_id: ticketId },
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) setContext(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setContext("failed");
      });
    return () => controller.abort();
  }, [execute, readable, ticketId]);

  const detail = context === "failed" ? null : context;
  const facts: [string, React.ReactNode][] = [
    [t("cases.table.ticket"), `#${row.zammad_ticket_number}`],
    [t("cases.table.group"), row.group_name],
    ...(detail?.customer
      ? [[t("caseList.customer"), detail.customer] as [string, string]]
      : []),
    ...(detail
      ? ([
          [t("caseList.team"), detail.team],
          [
            t("caseList.owner"),
            detail.owner_id === "1" || !detail.owner
              ? t("caseList.nobody")
              : detail.owner,
          ],
        ] as [string, string][])
      : []),
  ];

  return (
    <ModalDialog
      aria-labelledby={titleId}
      className={`modal-backdrop ${styles.sheet}`}
      close={close}
    >
      <section className={styles.dialog}>
        <div className={styles.dialogHead}>
          <h2 id={titleId}>
            <bdi>{row.normalized_reference}</bdi>
          </h2>
          {status}
          <IconButton
            icon="close"
            label={t("caseList.close")}
            onClick={close}
          />
        </div>
        <dl className={styles.facts}>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <bdi>{value}</bdi>
              </dd>
            </div>
          ))}
        </dl>
        {readable && !detail ? (
          <p className={styles.note} role="status">
            {t(
              context === "failed"
                ? "caseList.contextUnavailable"
                : "caseList.contextLoading",
            )}
          </p>
        ) : null}
        <h3>{t("caseList.history")}</h3>
        <ol className={styles.history}>
          {caseHistory(row, rows).map((event) => (
            <li key={`${event.kind}:${event.ticket ?? ""}`}>
              <span>
                {t(`caseList.event.${event.kind}`, {
                  ticket: `\u2068#${event.ticket ?? ""}\u2069`,
                })}
              </span>
              {event.at ? (
                <time dateTime={event.at}>
                  {formatPastRelativeTime(event.at, locale, renderedAt)}
                </time>
              ) : null}
            </li>
          ))}
        </ol>
        {openTicket || startNext ? (
          <div className={styles.dialogActions}>
            {startNext ? (
              <Button onClick={startNext}>{t("cases.action.start")}</Button>
            ) : null}
            {openTicket ? (
              <Button
                onClick={() => openTicket(row.zammad_ticket_number)}
                variant="primary"
              >
                {t("caseList.openInbox")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
    </ModalDialog>
  );
}
