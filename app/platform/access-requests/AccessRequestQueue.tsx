"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatDateTime } from "../../../lib/i18n/format.ts";
import { platformFailureStatus, platformRequest } from "../../../lib/platform-client";
import type { AccessRequestState } from "../../../packages/core/src/access-request.ts";
import { busyButton, Button, StatusBadge } from "../../design-system/primitives";
import { useI18n } from "../../I18nProvider";
import { InlineConfirmation } from "../../ModalDialog";
import styles from "./access-requests.module.css";

type AccessRequest = {
  id: string;
  full_name: string;
  email: string;
  organization: string;
  team_size: string;
  message: string | null;
  locale: "en" | "ar";
  state: AccessRequestState;
  version: number;
  received_at: string;
};
type Page = { items: AccessRequest[]; next_cursor: string | null };
type View = "open" | "closed";

const tones = {
  PENDING: "warning",
  APPROVING: "warning",
  CONTACTED: "neutral",
  ACCEPTED: "success",
  DECLINED: "neutral",
} as const;

export function AccessRequestQueue({ csrfToken }: { csrfToken: string }) {
  const { t, locale } = useI18n();
  const operator = useMemo(() => ({ csrfToken }), [csrfToken]);
  const [view, setView] = useState<View>("open");
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  const decisionKeys = useRef(new Map<string, string>());
  const heading = useRef<HTMLHeadingElement>(null);

  const fetchPage = useCallback(
    (target: View, cursor?: string, signal?: AbortSignal) =>
      platformRequest<Page>(
        operator,
        `access-requests?view=${target}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        { signal },
      ),
    [operator],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchPage(view, undefined, controller.signal).then(setPage, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [fetchPage, view]);

  function show(next: View) {
    if (next === view) return;
    setPage(undefined);
    setFailed(false);
    setFeedback(undefined);
    setDeleting(undefined);
    setView(next);
  }

  async function reload() {
    setFailed(false);
    try {
      setPage(await fetchPage(view));
    } catch {
      setFailed(true);
    }
  }

  async function loadMore(cursor: string) {
    setBusy(true);
    setFeedback(undefined);
    try {
      const next = await fetchPage(view, cursor);
      setPage((current) => ({
        ...next,
        items: [...(current?.items ?? []), ...next.items],
      }));
    } catch {
      setFeedback(t("public.queue.failed"));
    } finally {
      setBusy(false);
    }
  }

  async function change(
    request: AccessRequest,
    action: "state" | "delete",
    state?: AccessRequestState,
  ) {
    setBusy(true);
    setFeedback(undefined);
    try {
      await platformRequest(
        operator,
        `access-requests/${request.id}/${action}`,
        {
          method: "POST",
          body:
            action === "state"
              ? { expectedVersion: request.version, state }
              : {},
        },
      );
      setDeleting(undefined);
      // The version goes up by one, so a row that stays in view needs no reload.
      setPage(
        (current) =>
          current && {
            ...current,
            items:
              state === "CONTACTED"
                ? current.items.map((item) =>
                    item.id === request.id
                      ? { ...item, state, version: item.version + 1 }
                      : item,
                  )
                : current.items.filter((item) => item.id !== request.id),
          },
      );
      heading.current?.focus();
    } catch (error) {
      const conflict =
        error instanceof Error &&
        "status" in error &&
        (error.status === 409 || error.status === 404);
      if (conflict) await reload();
      setFeedback(
        t(conflict ? "public.queue.conflict" : "public.queue.changeFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function decide(request: AccessRequest, decision: "approve" | "decline" | "resume") {
    setBusy(true);
    setFeedback(undefined);
    const entry = `${request.id}:${request.version}:${decision}`;
    const key = decision === "resume" ? undefined : (decisionKeys.current.get(entry) ?? crypto.randomUUID());
    if (key) decisionKeys.current.set(entry, key);
    try {
      let body: Record<string, unknown> = { expectedVersion: request.version };
      if (decision === "approve") {
        const options = await platformRequest<{
          regions: string[];
          resourceProfiles: string[];
          zammadVersions: string[];
        }>(operator, "tenants/deployment-options");
        body = {
          ...body,
          slug:
            request.organization
              .normalize("NFKD")
              .replace(/[^a-z0-9]+/giu, "-")
              .replace(/^-|-$/gu, "")
              .toLowerCase()
              .slice(0, 63) || `workspace-${request.id.slice(0, 8)}`,
          retentionDays: 90,
          deployment: {
            region: options.regions[0],
            resourceProfile: options.resourceProfiles[0],
            zammadVersion: options.zammadVersions[0],
          },
        };
      }
      const result = await platformRequest<{ state: AccessRequestState }>(
        operator,
        `access-requests/${request.id}/${decision}`,
        { method: "POST", body, idempotencyKey: key },
      );
      decisionKeys.current.delete(entry);
      if (result.state === "PENDING") {
        await reload();
        setFeedback(t("public.queue.reviewAgain"));
        heading.current?.focus();
        return;
      }
      setPage(
        (current) => current && { ...current, items: current.items.filter((item) => item.id !== request.id) },
      );
      heading.current?.focus();
    } catch (error) {
      const status = platformFailureStatus(error);
      const conflict = status === 409 || status === 404;
      // A lost response may mean either CREATE or the link has committed.
      if (conflict || decision !== "decline") await reload();
      setFeedback(
        t(
          status === 403 && decision === "resume"
            ? "public.queue.resumeDenied"
            : conflict
              ? "public.queue.conflict"
              : "public.queue.changeFailed",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const actionButton = (
    request: AccessRequest,
    state: "CONTACTED" | "ACCEPTED" | "DECLINED",
  ) => {
    const action = t(`public.queue.action.${state}`);
    return (
      <Button
        key={state}
        disabled={busy}
        {...busyButton(busy)}
        aria-label={t("public.queue.actionFor", {
          action,
          organization: request.organization,
        })}
        onClick={() => void change(request, "state", state)}
      >
        {action}
      </Button>
    );
  };

  return (
    <div className={styles.content}>
      <a href="/platform">{t("public.queue.back")}</a>
      <h1 ref={heading} tabIndex={-1}>
        {t("public.queue.title")}
      </h1>
      <p>{t("public.queue.description")}</p>
      <div
        className={styles.views}
        role="group"
        aria-label={t("public.queue.view")}
      >
        {(["open", "closed"] as const).map((option) => (
          <Button
            key={option}
            aria-pressed={view === option}
            disabled={busy}
            {...busyButton(busy)}
            onClick={() => show(option)}
          >
            {t(`public.queue.${option}`)}
          </Button>
        ))}
      </div>
      {view === "open" ? (
        <p className={styles.note}>{t("public.queue.acceptNote")}</p>
      ) : null}
      {feedback ? (
        <p className={styles.feedback} role="alert">
          {feedback}
        </p>
      ) : null}
      {failed ? (
        <p className={styles.feedback} role="alert">
          {t("public.queue.failed")}{" "}
          <Button onClick={() => void reload()}>
            {t("public.queue.retry")}
          </Button>
        </p>
      ) : !page ? (
        <p role="status">{t("public.queue.loading")}</p>
      ) : !page.items.length ? (
        <p>{t(`public.queue.empty.${view}`)}</p>
      ) : (
        <ul className={styles.list}>
          {page.items.map((request) => (
            <li key={request.id}>
              <header>
                <h2 dir="auto">{request.organization}</h2>
                <StatusBadge tone={tones[request.state]}>
                  {t(`public.queue.state.${request.state}`)}
                </StatusBadge>
              </header>
              <p>
                <bdi>{request.full_name}</bdi>
                <a href={`mailto:${encodeURIComponent(request.email)}`}>
                  <bdi dir="ltr">{request.email}</bdi>
                </a>
              </p>
              <p className={styles.facts}>
                <time dateTime={request.received_at}>
                  {formatDateTime(request.received_at, locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
                <span>
                  {t("public.queue.teamSize", {
                    size: t(`public.request.teamSize.${request.team_size}`),
                  })}
                </span>
                <span>{t(`public.queue.language.${request.locale}`)}</span>
              </p>
              {request.message ? (
                <p className={styles.message} dir="auto">
                  {request.message}
                </p>
              ) : null}
              {request.state === "APPROVING" ? (
                <div className="wx-card-actions">
                  <Button
                    {...busyButton(busy)}
                    onClick={() => void decide(request, "resume")}
                    aria-label={t("public.queue.actionFor", {
                      action: t("public.queue.action.RESUME"),
                      organization: request.organization,
                    })}
                  >
                    {t("public.queue.action.RESUME")}
                  </Button>
                </div>
              ) : deleting === request.id ? (
                <InlineConfirmation
                  cancel={() => setDeleting(undefined)}
                  busy={busy}
                  className={styles.confirm}
                  role="alertdialog"
                  aria-label={t("public.queue.deleteConfirm")}
                >
                  <p>{t("public.queue.deleteConfirm")}</p>
                  <Button
                    data-inline-confirm-initial-focus
                    disabled={busy}
                    {...busyButton(busy)}
                    onClick={() => setDeleting(undefined)}
                  >
                    {t("public.queue.deleteCancel")}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    {...busyButton(busy)}
                    onClick={() => void change(request, "delete")}
                  >
                    {t("public.queue.action.delete")}
                  </Button>
                </InlineConfirmation>
              ) : (
                <div className="wx-card-actions">
                  {request.state === "PENDING"
                    ? actionButton(request, "CONTACTED")
                    : null}
                  {view === "open" && (request.state === "PENDING" || request.state === "CONTACTED") ? <>
                    <Button disabled={busy} {...busyButton(busy)} onClick={() => void decide(request, "approve")} aria-label={t("public.queue.actionFor", { action: t("public.queue.action.APPROVE"), organization: request.organization })}>{t("public.queue.action.APPROVE")}</Button>
                    <Button disabled={busy} {...busyButton(busy)} onClick={() => void decide(request, "decline")} aria-label={t("public.queue.actionFor", { action: t("public.queue.action.DECLINE"), organization: request.organization })}>{t("public.queue.action.DECLINE")}</Button>
                  </> : null}
                  <Button
                    variant="danger"
                    disabled={busy}
                    {...busyButton(busy)}
                    aria-label={t("public.queue.actionFor", {
                      action: t("public.queue.action.delete"),
                      organization: request.organization,
                    })}
                    onClick={() => setDeleting(request.id)}
                  >
                    {t("public.queue.action.delete")}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {page?.next_cursor ? (
        <Button
          disabled={busy}
          {...busyButton(busy)}
          onClick={() => void loadMore(page.next_cursor!)}
        >
          {t("public.queue.more")}
        </Button>
      ) : null}
    </div>
  );
}
