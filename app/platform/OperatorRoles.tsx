"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  platformRoles,
  type PlatformRole,
} from "../../packages/core/src/platform-permissions.ts";
import { formatRelativeTime } from "../../lib/i18n/format.ts";
import {
  platformFailureStatus,
  platformRequest,
} from "../../lib/platform-client";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { EmptyNote, IconTile, Tag } from "../design-system/kit";
import { Dialog, DialogActions } from "./PlatformDialog";
import styles from "./PlatformConsole.module.css";
import type {
  PlatformOperatorAccount,
  PlatformOperatorsPage,
} from "./platform-types";

export function OperatorRoles({
  operator,
}: {
  operator: { csrfToken: string; subject: string };
}) {
  const { locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  const [page, setPage] = useState<PlatformOperatorsPage>();
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<PlatformOperatorAccount>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const { csrfToken } = operator;

  // Someone who worked here before roles existed has no name until they sign in again.
  const nameOf = (account: PlatformOperatorAccount) =>
    account.display_name ?? t("operator.roles.earlier");

  const load = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      try {
        const next = await platformRequest<PlatformOperatorsPage>(
          { csrfToken },
          `operators${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`,
          { signal },
        );
        if (signal?.aborted) return;
        setFailed(false);
        setPage((current) =>
          cursor && current
            ? {
                ...next,
                items: [
                  ...current.items,
                  ...next.items.filter(
                    ({ subject }) =>
                      !current.items.some((item) => item.subject === subject),
                  ),
                ],
              }
            : next,
        );
      } catch {
        if (!signal?.aborted) setFailed(true);
      }
    },
    [csrfToken],
  );
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(undefined, controller.signal));
    return () => controller.abort();
  }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || busy) return;
    const roles = new FormData(event.currentTarget).getAll("roles");
    setBusy(true);
    setFeedback(undefined);
    try {
      await platformRequest(
        operator,
        `operators/${encodeURIComponent(editing.subject)}/roles`,
        {
          method: "PUT",
          body: { expectedVersion: Number(editing.version), roles },
        },
      );
      // The console was opened with the old roles, so changing your own starts it again.
      if (editing.subject === operator.subject) {
        window.location.reload();
        return;
      }
      setEditing(undefined);
      setFeedback(t("operator.roles.saved"));
      await load();
    } catch (failure) {
      const conflict = platformFailureStatus(failure) === 409;
      if (conflict) {
        setEditing(undefined);
        await load();
      }
      setFeedback(
        t(conflict ? "operator.roles.conflict" : "platform.feedback.failed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className={styles.stack}
      id="operators"
      aria-label={t("operator.navigation.operators")}
    >
      {feedback && !editing ? (
        <div className={styles.feedback} role="status">
          {feedback}
        </div>
      ) : null}
      <p className={styles.count}>{t("operator.roles.help")}</p>
      <div
        className={`${styles.panel} ${styles.supportList} ${styles.operatorList}`}
      >
        {page?.items.map((account) => (
          <article key={account.subject}>
            <IconTile
              icon="user"
              hue={account.roles.length ? "violet" : "amber"}
            />
            <span>
              <b dir="auto">{nameOf(account)}</b>
              <small>
                {account.email ? (
                  <>
                    <bdi dir="ltr">{account.email}</bdi> ·{" "}
                  </>
                ) : null}
                {t("operator.roles.lastSeen", {
                  time: formatRelativeTime(
                    account.last_seen_at,
                    locale,
                    renderedAt,
                  ),
                })}
              </small>
              <span className={styles.workerStates}>
                {account.roles.length ? (
                  account.roles.map((role) => (
                    <Tag key={role}>{t(`operator.role.${role}`)}</Tag>
                  ))
                ) : (
                  <Tag filled hue="amber" icon="clock">
                    {t("operator.roles.none")}
                  </Tag>
                )}
              </span>
            </span>
            <span className={styles.supportActions}>
              <button
                type="button"
                className={styles.secondaryButton}
                aria-label={t("operator.roles.changeLabel", {
                  name: nameOf(account),
                })}
                onClick={() => {
                  setFeedback(undefined);
                  setEditing(account);
                }}
              >
                {t("operator.roles.change")}
              </button>
            </span>
          </article>
        ))}
        {page && !page.items.length ? (
          <EmptyNote icon="people" title={t("operator.roles.empty")} />
        ) : null}
        {failed ? (
          <div className={styles.pagination} role="alert">
            <span>{t("operator.roles.unavailable")}</span>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => void load()}
            >
              {t("platform.error.retry")}
            </button>
          </div>
        ) : null}
        {!failed && page?.next_cursor ? (
          <div className={styles.pagination}>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => void load(page.next_cursor ?? undefined)}
            >
              {t("platform.tenants.loadMore")}
            </button>
          </div>
        ) : null}
      </div>
      {editing ? (
        <Dialog
          context={editing.email ?? undefined}
          title={t("operator.roles.dialogTitle", {
            name: nameOf(editing),
          })}
          busy={busy}
          feedback={feedback}
          close={() => {
            setFeedback(undefined);
            setEditing(undefined);
          }}
        >
          {(requestClose) => (
            <form onSubmit={(event) => void save(event)}>
              <fieldset className={styles.roleChoices} disabled={busy}>
                <legend>{t("operator.roles.choose")}</legend>
                {platformRoles.map((role: PlatformRole) => (
                  <label key={role}>
                    <input
                      type="checkbox"
                      name="roles"
                      value={role}
                      defaultChecked={editing.roles.includes(role)}
                    />
                    <span>
                      <b>{t(`operator.role.${role}`)}</b>
                      <small>{t(`operator.role.${role}.description`)}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
              <DialogActions
                busy={busy}
                close={requestClose}
                action={t("operator.roles.save")}
              />
            </form>
          )}
        </Dialog>
      ) : null}
    </section>
  );
}
