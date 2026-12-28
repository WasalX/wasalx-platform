"use client";

import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import type {
  AssignmentOutcome,
  AssignmentTarget,
} from "../../lib/conversation-assignment";
import { formatInitials, formatNumber } from "../../lib/i18n/format";
import { NOBODY, type InboxDetail } from "../../lib/inbox-contract";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import { Avatar, IconButton, IconTile, Row } from "../design-system/kit";
import { busyButton, Button } from "../design-system/primitives";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import styles from "./cases.module.css";

/** The native owner id that means "nobody". */

export function AssignDialog({
  assign,
  busy,
  close,
  execute,
  name,
  onDenied,
  ticketId,
}: {
  assign: (
    detail: InboxDetail,
    target: AssignmentTarget,
  ) => Promise<AssignmentOutcome>;
  busy: boolean;
  close: () => void;
  execute: WorkspaceExecutor;
  name: string;
  onDenied: () => void;
  ticketId: string;
}) {
  const { locale, t } = useI18n();
  const titleId = useId();
  const [detail, setDetail] = useState<InboxDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState<"conflict" | "refused" | null>(null);
  const [query, setQuery] = useState("");
  const [waiting, setWaiting] = useState<Map<string, number> | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const value = await execute<InboxDetail>(
          "SHOW",
          { ticket_id: ticketId },
          signal,
        );
        if (signal?.aborted) return;
        setDetail(value);
        setFailed(false);
      } catch (cause) {
        if (signal?.aborted) return;
        const status = (cause as { status?: number } | null)?.status;
        if (status === 401 || status === 403) onDenied();
        else {
          setDetail(null);
          setFailed(true);
        }
      }
    },
    [execute, onDenied, ticketId],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    // Waiting numbers help to choose a team; the choice works without them.
    void execute<{ teams?: { id: string; waiting: number }[] }>(
      "WAITING_SUMMARY",
      {},
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted && Array.isArray(value.teams))
          setWaiting(new Map(value.teams.map((row) => [row.id, row.waiting])));
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [execute, load]);

  const choose = async (target: AssignmentTarget) => {
    if (!detail || busy) return;
    setProblem(null);
    const outcome = await assign(detail, target);
    if (outcome !== "CONFLICT" && outcome !== "REFUSED") return;
    setProblem(outcome === "CONFLICT" ? "conflict" : "refused");
    await load();
  };

  const needle = query.trim().toLocaleLowerCase(locale);
  const matches = (row: { name: string }) =>
    row.name.toLocaleLowerCase(locale).includes(needle);
  const people =
    detail?.owners.filter(
      (row) => row.id !== NOBODY && row.id !== detail.owner_id && matches(row),
    ) ?? [];
  const teams =
    detail?.teams.filter((row) => row.id !== detail.team_id && matches(row)) ??
    [];
  const option = (
    row: { id: string; name: string },
    lead: ReactNode,
    target: AssignmentTarget,
    note?: string,
  ) => (
    <Row
      detail={note}
      end={
        <Button
          aria-label={t("caseList.assign.actionFor", {
            name: `\u2068${row.name}\u2069`,
          })}
          disabled={busy}
          {...busyButton(busy)}
          onClick={() => void choose(target)}
        >
          {t("caseList.assign.action")}
        </Button>
      }
      key={row.id}
      lead={lead}
      title={<bdi>{row.name}</bdi>}
    />
  );

  return (
    <ModalDialog
      aria-labelledby={titleId}
      className={`modal-backdrop ${styles.sheet}`}
      close={close}
    >
      <section aria-busy={busy || undefined} className={styles.dialog}>
        <div className={styles.dialogHead}>
          <h2 id={titleId}>
            {t("caseList.assign.actionFor", { name: `\u2068${name}\u2069` })}
          </h2>
          <IconButton
            disabled={busy}
            icon="close"
            label={t("caseList.close")}
            onClick={close}
          />
        </div>
        <label className={styles.search}>
          <MarketingIcon name="search" />
          <input
            aria-label={t("caseList.assign.search")}
            data-modal-initial-focus
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("caseList.assign.search")}
            type="search"
            value={query}
          />
        </label>
        {problem ? (
          <div className={styles.banner} data-tone="danger" role="alert">
            <p>{t(`caseList.assign.${problem}`)}</p>
          </div>
        ) : null}
        {busy ? (
          <p className={styles.note} role="status">
            {t("caseList.assign.saving")}
          </p>
        ) : null}
        {!detail && !failed ? (
          <p className={styles.note} role="status">
            {t("caseList.assign.loading")}
          </p>
        ) : null}
        {failed ? (
          <div className={styles.banner} data-tone="danger" role="alert">
            <p>{t("caseList.assign.detailFailed")}</p>
            <Button onClick={() => void load()}>
              {t("caseList.assign.retry")}
            </Button>
          </div>
        ) : null}
        {detail?.owner && detail.owner_id !== NOBODY ? (
          <p className={styles.note}>
            {t("caseList.assign.now", { name: `\u2068${detail.owner}\u2069` })}
          </p>
        ) : null}
        {detail && !detail.can_update ? (
          <p className={styles.note}>{t("caseList.assign.readOnly")}</p>
        ) : null}
        {detail?.can_update ? (
          <div className={styles.options}>
            {people.length ? (
              <section>
                <h3>{t("caseList.assign.people")}</h3>
                {people.map((row) =>
                  option(
                    row,
                    <Avatar
                      initials={formatInitials(row.name, locale)}
                      name={row.name}
                    />,
                    { owner_id: row.id },
                  ),
                )}
              </section>
            ) : null}
            {teams.length ? (
              <section>
                <h3>{t("caseList.assign.teams")}</h3>
                {teams.map((row) => {
                  const count = waiting?.get(row.id);
                  return option(
                    row,
                    <IconTile icon="people" />,
                    { group_id: row.id },
                    count === undefined
                      ? undefined
                      : count
                        ? t("caseList.assign.teamWaiting", {
                            count: formatNumber(count, locale),
                          })
                        : t("caseList.assign.teamClear"),
                  );
                })}
              </section>
            ) : null}
            {!people.length && !teams.length ? (
              <p className={styles.note}>{t("caseList.assign.noMatch")}</p>
            ) : null}
          </div>
        ) : null}
      </section>
    </ModalDialog>
  );
}
