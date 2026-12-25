"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  MessageTemplatePage,
  MessageTemplateSubmission,
  MessageTemplateView,
} from "../packages/core/src/message-template-contract.ts";
import { listPagePath } from "../lib/list-page.ts";
import {
  failureKey,
  languageName,
  templateActions,
  templateState,
  type TemplateStateId,
} from "../lib/message-templates.ts";
import { templateLabel } from "./conversation/template-send";
import { Card, EmptyNote, Tag, type Hue } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { ListPagingControl } from "./list-paging";
import { MarketingIcon } from "./MarketingIcon";
import {
  MessageTemplateEditor,
  TemplateBubble,
  type EditedTemplate,
} from "./MessageTemplateEditor";
import { InlineConfirmation } from "./ModalDialog";
import { useVisibleRefresh } from "./use-visible-refresh";
import styles from "./MessageTemplates.module.css";

const HUES: Record<TemplateStateId, Hue> = {
  draft: "gray",
  sending: "amber",
  unknown: "amber",
  failed: "coral",
  review: "amber",
  approved: "teal",
  rejected: "coral",
  paused: "amber",
  disabled: "coral",
  limited: "amber",
  archived: "gray",
  deleted: "gray",
  other: "gray",
};
const HINTS = new Set(["sending", "unknown", "review", "paused", "disabled"]);
const REASONS = new Set([
  "ABUSIVE_CONTENT",
  "INCORRECT_CATEGORY",
  "INVALID_FORMAT",
  "PROMOTIONAL",
  "SCAM",
  "TAG_CONTENT_MISMATCH",
]);
async function readPage(cursor?: string, signal?: AbortSignal) {
  const response = await fetch(
    listPagePath("/api/message-templates", { cursor }),
    { cache: "no-store", signal },
  );
  if (!response.ok) throw new Error("TEMPLATES_UNAVAILABLE");
  return (await response.json()) as MessageTemplatePage;
}

/** The templates this workspace wrote, and where each one stands on every official number. */
export function MessageTemplates({
  connectionId,
  canWrite,
  mutationHeaders,
}: {
  connectionId: string;
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const [page, setPage] = useState<MessageTemplatePage | null>(null);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState<"idle" | "busy" | "failed">("idle");
  const [editing, setEditing] = useState<EditedTemplate | null>(null);
  const depth = useRef(1);
  const reading = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const turn = ++reading.current;
    try {
      let next = await readPage(undefined, signal);
      for (let index = 1; index < depth.current && next.next_cursor; index++) {
        const following = await readPage(next.next_cursor, signal);
        next = { ...following, items: [...next.items, ...following.items] };
      }
      // A newer read or a change made meanwhile wins.
      if (turn !== reading.current) return;
      setPage(next);
      setFailed(false);
    } catch {
      if (turn === reading.current && !signal?.aborted) setFailed(true);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);
  // Meta decides later; its answer reaches the workspace without a click.
  const waiting = page?.items.some((item) =>
    item.submissions.some((submission) =>
      ["sending", "review"].includes(templateState(submission)),
    ),
  );
  useVisibleRefresh(load, Boolean(waiting) && more !== "busy");

  const loadMore = async () => {
    if (!page?.next_cursor || more === "busy") return;
    const turn = ++reading.current;
    setMore("busy");
    try {
      const next = await readPage(page.next_cursor);
      if (turn === reading.current) {
        depth.current += 1;
        setPage({ ...next, items: [...page.items, ...next.items] });
      }
      setMore("idle");
    } catch {
      setMore("failed");
    }
  };
  const replace = (view: MessageTemplateView) => {
    reading.current += 1;
    setPage((current) =>
      current
        ? {
            ...current,
            items: current.items.some((item) => item.id === view.id)
              ? current.items.map((item) => (item.id === view.id ? view : item))
              : [view, ...current.items],
          }
        : current,
    );
  };
  const remove = (id: string) => {
    reading.current += 1;
    setPage((current) =>
      current
        ? { ...current, items: current.items.filter((item) => item.id !== id) }
        : current,
    );
  };

  return (
    <Card
      flush
      aria-labelledby={titleId}
      className={styles.card}
      data-written-templates
    >
      <div className={styles.head}>
        <h3 id={titleId}>{t("messageTemplates.title")}</h3>
        {canWrite && page ? (
          <Button variant="primary" onClick={() => setEditing({ base: null })}>
            <span className={styles.withIcon}>
              <MarketingIcon name="plus" />
              {t("messageTemplates.new")}
            </span>
          </Button>
        ) : null}
      </div>
      {failed ? (
        <div className={styles.message} role="alert">
          <p>{t("messageTemplates.unavailable")}</p>
          <Button onClick={() => void load()}>
            {t("common.actions.retry")}
          </Button>
        </div>
      ) : null}
      {page === null ? (
        failed ? null : (
          <p className={styles.message} role="status">
            {t("messageTemplates.loading")}
          </p>
        )
      ) : page.items.length ? (
        <>
          <ul className={styles.list} aria-label={t("messageTemplates.list")}>
            {page.items.map((item) => (
              <TemplateItem
                key={item.id}
                item={item}
                numbers={page.numbers}
                connectionId={connectionId}
                canWrite={canWrite}
                mutationHeaders={mutationHeaders}
                onChange={replace}
                onRemove={remove}
                onReload={() => void load()}
                onEdit={(copy) =>
                  setEditing(
                    copy ? { base: null, copyOf: item } : { base: item },
                  )
                }
              />
            ))}
          </ul>
          <ListPagingControl
            cursor={page.next_cursor}
            loadingMore={more === "busy"}
            moreError={
              more === "failed" ? t("messageTemplates.unavailable") : null
            }
            onLoad={() => void loadMore()}
          />
        </>
      ) : (
        <EmptyNote icon="message" title={t("messageTemplates.empty")} />
      )}
      {editing ? (
        <MessageTemplateEditor
          edited={editing}
          mutationHeaders={mutationHeaders}
          onClose={() => setEditing(null)}
          onSaved={(view) => {
            replace(view);
            setEditing(null);
          }}
        />
      ) : null}
    </Card>
  );
}

function TemplateItem({
  item,
  numbers,
  connectionId,
  canWrite,
  mutationHeaders,
  onChange,
  onRemove,
  onReload,
  onEdit,
}: {
  item: MessageTemplateView;
  numbers: MessageTemplatePage["numbers"];
  connectionId: string;
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
  onChange: (view: MessageTemplateView) => void;
  onRemove: (id: string) => void;
  onReload: () => void;
  onEdit: (copy: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ on: string; key: string } | null>(
    null,
  );
  const [deleting, setDeleting] = useState(false);
  const name = templateLabel(item.name);
  const here = item.submissions.find(
    (submission) => submission.connectionId === connectionId,
  );
  // The number of this page comes first.
  const ordered = [...numbers].sort(
    (a, b) => Number(b.id === connectionId) - Number(a.id === connectionId),
  );
  const removable = item.submissions.every(
    (submission) => submission.state === "FAILED" && !submission.status,
  );
  const run = async (
    on: string,
    path: string,
    init: RequestInit,
    done: (value: unknown) => void,
  ) => {
    setBusy(on);
    setFailure(null);
    try {
      const response = await fetch(`/api/message-templates/${item.id}${path}`, {
        ...init,
        headers: { ...mutationHeaders, "content-type": "application/json" },
      });
      const value = (await response.json()) as { code?: unknown };
      if (response.ok) done(value);
      else {
        setFailure({ on, key: failureKey(value.code) });
        // The list may be behind, for example after an answer that took too long.
        onReload();
      }
    } catch {
      setFailure({ on, key: failureKey(null) });
      onReload();
    } finally {
      setBusy(null);
    }
  };
  const ask = (number: string, action: "submit" | "check") =>
    void run(
      number,
      `/${action}`,
      {
        method: "POST",
        body: JSON.stringify({
          connectionId: number,
          ...(action === "submit" ? { expectedRevision: item.revision } : {}),
        }),
      },
      (value) => onChange(value as MessageTemplateView),
    );

  return (
    <li>
      <details className={styles.item}>
        <summary>
          <b>
            <bdi>{name}</bdi>
          </b>
          <span className={styles.detail}>
            <bdi>{languageName(item.language, locale)}</bdi> ·{" "}
            {t(`messageTemplates.category.${item.category}`)}
          </span>
          <StateTag submission={here} />
        </summary>
        <div className={styles.open}>
          <TemplateBubble content={item.content} />
          {canWrite ? (
            <div className={styles.actions}>
              <Button
                aria-label={t("messageTemplates.editNamed", { name })}
                disabled={busy !== null}
                onClick={() => onEdit(false)}
              >
                {t("messageTemplates.edit")}
              </Button>
              <Button disabled={busy !== null} onClick={() => onEdit(true)}>
                {t("messageTemplates.translate")}
              </Button>
              {removable ? (
                <Button
                  disabled={busy !== null}
                  onClick={() => setDeleting(true)}
                >
                  {t("messageTemplates.delete")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {deleting ? (
            <InlineConfirmation
              busy={busy !== null}
              cancel={() => setDeleting(false)}
              className={styles.confirm}
              role="group"
              aria-label={t("messageTemplates.deleteTitle")}
            >
              <strong>{t("messageTemplates.deleteTitle")}</strong>
              <p>{t("messageTemplates.deleteBody")}</p>
              <div className={styles.actions}>
                <Button
                  data-inline-confirm-initial-focus
                  disabled={busy !== null}
                  onClick={() => setDeleting(false)}
                >
                  {t("common.actions.cancel")}
                </Button>
                <Button
                  variant="danger"
                  loading={busy === "delete"}
                  onClick={() =>
                    void run("delete", "", { method: "DELETE" }, () =>
                      onRemove(item.id),
                    )
                  }
                >
                  {t("messageTemplates.delete")}
                </Button>
              </div>
            </InlineConfirmation>
          ) : null}
          {failure?.on === "delete" ? (
            <p className={styles.problem} role="alert">
              {t(failure.key)}
            </p>
          ) : null}
          {ordered.length ? (
            <section aria-label={t("messageTemplates.numbers")}>
              <h4>{t("messageTemplates.numbers")}</h4>
              <ul className={styles.numbers}>
                {ordered.map((number) => (
                  <NumberStatus
                    key={number.id}
                    number={number}
                    template={name}
                    category={item.category}
                    submission={item.submissions.find(
                      (submission) => submission.connectionId === number.id,
                    )}
                    canWrite={canWrite}
                    busy={busy}
                    failure={failure?.on === number.id ? t(failure.key) : null}
                    ask={(action) => ask(number.id, action)}
                  />
                ))}
              </ul>
              {ordered.length > 1 ? (
                <p className={styles.note}>
                  {t("messageTemplates.sharedAccount")}
                </p>
              ) : null}
            </section>
          ) : null}
        </div>
      </details>
    </li>
  );
}

function StateTag({ submission }: { submission?: MessageTemplateSubmission }) {
  const { t } = useI18n();
  const state = templateState(submission);
  return (
    <Tag
      filled
      hue={HUES[state]}
      icon={
        state === "approved"
          ? "check"
          : HUES[state] === "coral"
            ? "alert"
            : undefined
      }
    >
      {t(`messageTemplates.state.${state}`)}
    </Tag>
  );
}

function NumberStatus({
  number,
  template,
  category,
  submission,
  canWrite,
  busy,
  failure,
  ask,
}: {
  number: MessageTemplatePage["numbers"][number];
  template: string;
  category: MessageTemplateView["category"];
  submission?: MessageTemplateSubmission;
  canWrite: boolean;
  busy: string | null;
  failure: string | null;
  ask: (action: "submit" | "check") => void;
}) {
  const { t } = useI18n();
  const state = templateState(submission);
  const actions = templateActions(submission);
  const notes: string[] = [];
  if (!number.ready) notes.push(t("messageTemplates.numberOff"));
  if (submission?.state === "FAILED" && submission.error)
    notes.push(t(`messageTemplates.error.${submission.error}`));
  if (state === "rejected")
    notes.push(
      t(
        `messageTemplates.reason.${submission?.reason && REASONS.has(submission.reason) ? submission.reason : "other"}`,
      ),
    );
  if (HINTS.has(state)) notes.push(t(`messageTemplates.stateHint.${state}`));
  if (submission && !submission.current && state !== "sending")
    notes.push(t("messageTemplates.changed"));
  if (submission && !submission.current && state === "review")
    notes.push(t("messageTemplates.waitToChange"));
  if (actions.send === "change" && state === "approved")
    notes.push(t("messageTemplates.approvedLimit"));
  if (
    submission?.category &&
    submission.category !== category &&
    ["UTILITY", "MARKETING"].includes(submission.category)
  )
    notes.push(
      t("messageTemplates.categoryChanged", {
        category: t(`messageTemplates.category.${submission.category}`),
      }),
    );
  const values = { template, number: number.name };
  return (
    <li>
      <div className={styles.number}>
        <span>
          <b>
            <bdi>{number.name}</bdi>
          </b>
          {number.phone ? <bdi dir="ltr">{number.phone}</bdi> : null}
        </span>
        <StateTag submission={submission} />
        {canWrite && number.ready && (actions.send || actions.check) ? (
          <span className={styles.actions}>
            {actions.send ? (
              <Button
                variant="primary"
                aria-label={t(
                  actions.send === "new"
                    ? "messageTemplates.sendNamed"
                    : "messageTemplates.sendChangeNamed",
                  values,
                )}
                disabled={busy !== null}
                loading={busy === number.id}
                onClick={() => ask("submit")}
              >
                {t(
                  actions.send === "new"
                    ? "messageTemplates.send"
                    : "messageTemplates.sendChange",
                )}
              </Button>
            ) : null}
            {actions.check ? (
              <Button
                aria-label={t("messageTemplates.checkNamed", values)}
                disabled={busy !== null}
                loading={busy === number.id && !actions.send}
                onClick={() => ask("check")}
              >
                {t("messageTemplates.check")}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
      {notes.length ? <p className={styles.note}>{notes.join(" ")}</p> : null}
      {failure ? (
        <p className={styles.problem} role="alert">
          {failure}
        </p>
      ) : null}
    </li>
  );
}
