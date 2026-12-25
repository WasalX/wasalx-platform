"use client";

import { useEffect, useRef, useState } from "react";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { isAbortError } from "../../lib/bot-conversations";
import { EmptyNote, IconButton, IconTile, Row } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { MarketingIcon } from "../MarketingIcon";
import { apiError, type RecordRow } from "../tenant-ui";
import { groupHasTeam } from "./model";
import styles from "./GroupSetup.module.css";

const PAGE_SIZE = 200;

/** Groups that WhatsApp already shows on the workspace's numbers but that have no team yet. */
export function AddGroup({
  close,
  connectionNames,
  pick,
}: {
  close: () => void;
  connectionNames: ReadonlyMap<string, string>;
  pick: (groupId: string) => void;
}) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<RecordRow[] | null>(null);
  const [after, setAfter] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pageController = useRef<AbortController | null>(null);

  const read = async (cursor: string | null, signal: AbortSignal) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (query.trim()) params.set("q", query.trim());
    if (cursor) params.set("after", cursor);
    const response = await fetch(`/api/groups?${params}`, {
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw operatorLocalFailure(await apiError(response));
    return (await response.json()) as RecordRow[];
  };
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  });
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        setError(null);
        void readRef
          .current(null, controller.signal)
          .then((next) => {
            if (controller.signal.aborted) return;
            setRows(next);
            setAfter(
              next.length === PAGE_SIZE ? String(next.at(-1)!.id) : null,
            );
          })
          .catch((problem) => {
            if (controller.signal.aborted || isAbortError(problem)) return;
            setRows([]);
            setAfter(null);
            setError(
              operatorFailureMessage(problem, t("common.errors.network")),
            );
          });
      },
      query ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      pageController.current?.abort();
    };
  }, [attempt, query, t]);

  const more = async () => {
    if (!after || loadingMore) return;
    const controller = new AbortController();
    pageController.current = controller;
    setLoadingMore(true);
    try {
      const next = await read(after, controller.signal);
      if (controller.signal.aborted) return;
      setRows((current) => [
        ...(current ?? []),
        ...next.filter((row) => !current?.some((item) => item.id === row.id)),
      ]);
      setAfter(next.length === PAGE_SIZE ? String(next.at(-1)!.id) : null);
    } catch (problem) {
      if (!controller.signal.aborted && !isAbortError(problem))
        setError(operatorFailureMessage(problem, t("common.errors.network")));
    } finally {
      setLoadingMore(false);
    }
  };
  const waiting = (rows ?? []).filter((row) => !groupHasTeam(row));

  return (
    <ModalDialog
      aria-labelledby="add-group-title"
      className="modal-backdrop"
      close={close}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className={`modal ${styles.add}`}>
        <div className={styles.addHead}>
          <h2 id="add-group-title">{t("groupSetup.add.title")}</h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={close}
          />
        </div>
        <label className={styles.addSearch}>
          <span className="sr-only">{t("groupSetup.add.search")}</span>
          <MarketingIcon name="search" />
          <input
            data-modal-initial-focus
            maxLength={160}
            placeholder={t("groupSetup.add.search")}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setRows(null);
            }}
          />
        </label>
        <div className={styles.addList}>
          {rows === null ? (
            <p role="status">{t("common.status.loading")}</p>
          ) : error ? (
            <div role="alert">
              <p className="danger-text">{error}</p>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setRows(null);
                  setAttempt((value) => value + 1);
                }}
              >
                {t("common.actions.retry")}
              </button>
            </div>
          ) : waiting.length ? (
            waiting.map((row) => (
              <Row
                key={String(row.id)}
                lead={<IconTile icon="people" />}
                title={<bdi dir="auto">{String(row.name)}</bdi>}
                detail={
                  <>
                    <bdi dir="auto">
                      {connectionNames.get(String(row.connection_id)) ??
                        t("tenant.group.connectionUnavailable")}
                    </bdi>
                    {Number.isFinite(Number(row.members)) &&
                    row.members !== null
                      ? ` · ${t("groupSetup.people", { count: formatNumber(Number(row.members), locale) })}`
                      : null}
                  </>
                }
                end={
                  <button
                    type="button"
                    className="button secondary"
                    aria-label={t("groupSetup.add.addNamed", {
                      name: String(row.name),
                    })}
                    onClick={() => pick(String(row.id))}
                  >
                    {t("groupSetup.add.add")}
                  </button>
                }
              />
            ))
          ) : (
            <EmptyNote
              icon="people"
              title={t(
                query.trim()
                  ? "tenant.group.empty.noMatchTitle"
                  : "groupSetup.add.empty",
              )}
            />
          )}
          {after ? (
            <button
              type="button"
              className="button secondary"
              disabled={loadingMore}
              onClick={() => void more()}
            >
              {t(
                loadingMore
                  ? "tenant.group.loadingOlder"
                  : "tenant.group.loadOlder",
              )}
            </button>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
