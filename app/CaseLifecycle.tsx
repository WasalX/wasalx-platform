"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatNumber, formatPastRelativeTime, isolate } from "../lib/i18n/format";
import { operatorFailure, operatorFailureMessage, createLatestRequestFence, operatorResponseFailure, type OperatorFailure } from "../lib/operator-ui";
import { useI18n, useRelativeClock } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { ModalDialog } from "./ModalDialog";
import { AssignList } from "./cases/AssignList";
import { CaseDetails } from "./cases/CaseDetails";
import { EmptyNote, Segmented } from "./design-system/kit";
import { guardBusyButton } from "./design-system/primitives";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { WideTable } from "./tenant-ui";
import { useVisibleRefresh } from "./use-visible-refresh";
import { isCurrentUrlView, normalizeUrlQueryValue, readUrlEnumParam, readUrlQueryParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";
import styles from "./CaseLifecycle.module.css";
import caseStyles from "./cases/cases.module.css";

const CASE_FILTER_VALUES = ["all", "open", "resolved", "detached", "unassigned"] as const;
type CaseFilterValue = (typeof CASE_FILTER_VALUES)[number];
// UNASSIGNED is the work list of waiting conversations, not a state of a case link.
type CaseView = "ALL" | "UNASSIGNED" | CaseRow["state"];
const CASE_FILTER_TO_STATE: Record<CaseFilterValue, CaseView> = {
  all: "ALL",
  open: "OPEN",
  resolved: "RESOLVED",
  detached: "DETACHED",
  unassigned: "UNASSIGNED",
};

type CaseRow = {
  id: string;
  normalized_reference: string;
  zammad_ticket_id: string;
  zammad_ticket_number: string;
  state: "OPEN" | "RESOLVED" | "DETACHED";
  generation: number | string;
  version: number | string;
  predecessor_correlation_id?: string | null;
  replaced_by_correlation_id?: string | null;
  group_name: string;
  provider: string;
  zammad_group_id: string;
  created_at?: string | null;
  zammad_state_observed_at?: string | null;
  updated_at: string;
  detached_at?: string | null;
  zammad_agent_available?: boolean;
};

export function CaseLifecycle({
  canDetach,
  openTicket,
  mutationHeaders,
  targetTicketNumber = null,
  execute,
  canAssign = false,
  recoveryScope,
  openGroup,
}: {
  canDetach: boolean;
  openTicket?: (ticket: string) => void;
  mutationHeaders: Record<string, string>;
  targetTicketNumber?: string | null;
  /** Workspace operations. Needed for the team and owner of a case, and for assigning. */
  execute?: WorkspaceExecutor;
  /** Supervisors and above with ticket:write. The server checks each write again. */
  canAssign?: boolean;
  /** Keeps an unconfirmed assignment apart per workspace and person. */
  recoveryScope?: string;
  openGroup?: (group: string) => void;
}) {
  const { direction, locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  const assignable = Boolean(canAssign && execute && recoveryScope);
  const normalizedTargetTicket = targetTicketNumber?.trim().replace(/^#/u, "") ?? "";
  const [rows, setRows] = useState<CaseRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [canLoadOlder, setCanLoadOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState(normalizedTargetTicket);
  const [state, setState] = useState<CaseView>("ALL");
  const [detailId, setDetailId] = useState<string | null>(null);
  const [selected, setSelected] = useState<CaseRow | null>(null);
  const [operationKey, setOperationKey] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<OperatorFailure | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const loadOlderRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const previousTargetTicket = useRef(normalizedTargetTicket);
  const loadFence = useRef(createLatestRequestFence());

  useEffect(() => {
    if (previousTargetTicket.current === normalizedTargetTicket) return;
    previousTargetTicket.current = normalizedTargetTicket;
    setQuery(normalizedTargetTicket);
  }, [normalizedTargetTicket]);

  useEffect(() => {
    let active = true;
    const restoreUrlState = () => {
      if (!active) return;
      const search = readWindowSearch();
      const params = new URLSearchParams(search);
      if (!isCurrentUrlView(params, "cases")) return;
      const requestedFilter = readUrlEnumParam(params, "filter", CASE_FILTER_VALUES, "all");
      const nextFilter = requestedFilter === "unassigned" && !assignable ? "all" : requestedFilter;
      setState(CASE_FILTER_TO_STATE[nextFilter]);
      const urlQuery = readUrlQueryParam(params, "q");
      setQuery(urlQuery || normalizedTargetTicket);
      const cleanup: Record<string, string | null> = {};
      if (params.has("filter") && nextFilter === "all") cleanup.filter = null;
      if (params.has("q") && !urlQuery) cleanup.q = null;
      if (Object.keys(cleanup).length) syncUrlViewParams(cleanup, "cases");
    };
    queueMicrotask(restoreUrlState);
    window.addEventListener("popstate", restoreUrlState);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreUrlState);
    };
  }, [assignable, normalizedTargetTicket]);

  const updateQuery = (value: string) => {
    setQuery(value);
    const normalized = normalizeUrlQueryValue(value);
    syncUrlViewParams(
      {
        q: normalized && normalized !== normalizedTargetTicket ? normalized : null,
      },
      "cases",
    );
  };

  const updateStateFilter = (next: CaseView) => {
    setState(next);
    syncUrlViewParams(
      { filter: next === "ALL" ? null : next.toLowerCase() },
      "cases",
    );
  };

  const load = useCallback(async (background = false, signal?: AbortSignal) => {
    const request = loadFence.current.begin();
    const isCurrent = () => !signal?.aborted && loadFence.current.isCurrent(request);
    if (!background) setLoading(true);
    setError(null);
    try {
      const responses = await Promise.all([
        fetch("/api/cases?limit=200", { cache: "no-store", signal }),
        normalizedTargetTicket ? fetch(`/api/cases?limit=200&ticket=${encodeURIComponent(normalizedTargetTicket)}`, { cache: "no-store", signal }) : null,
      ]);
      for (const response of responses) if (response && !response.ok) throw await operatorResponseFailure(response, t("cases.errors.request", { status: response.status }), locale);
      const page = await responses[0].json() as CaseRow[];
      const exact = responses[1] ? await responses[1].json() as CaseRow[] : [];
      if (!isCurrent()) return;
      const next = [...exact, ...page.filter((row) => !exact.some((item) => item.id === row.id))];
      setRows((current) => background ? [...next, ...current.filter((row) => !next.some((item) => item.id === row.id))] : next);
      if (!background) setCanLoadOlder(page.length === 200);
    } catch (loadError) {
      // A failed background refresh keeps the visible list; only a foreground load replaces it with the error state.
      if (isCurrent() && !background) setError(operatorFailureMessage(loadError, t("cases.errors.load")));
    } finally {
      if (!background && isCurrent()) setLoading(false);
    }
  }, [locale, normalizedTargetTicket, t]);

  useEffect(() => {
    const fence = loadFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(false, controller.signal), 0);
    return () => { controller.abort(); window.clearTimeout(timer); fence.invalidate(); };
  }, [load]);
  useVisibleRefresh((signal) => load(true, signal), !pending);

  const loadOlder = async () => {
    const cursor = rows.at(-1)?.id;
    if (!cursor || loadingOlder) return;
    const focused = document.activeElement === loadOlderRef.current;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const response = await fetch(`/api/cases?limit=200&before=${encodeURIComponent(cursor)}`, { cache: "no-store" });
      if (!response.ok) throw await operatorResponseFailure(response, t("cases.errors.request", { status: response.status }), locale);
      const next = await response.json() as CaseRow[];
      const hasMore = next.length === 200;
      setRows((current) => [...current, ...next.filter((row) => !current.some((item) => item.id === row.id))]);
      setCanLoadOlder(hasMore);
      if (focused && !hasMore) {
        window.requestAnimationFrame(() => {
          panelRef.current?.querySelector<HTMLElement>(".wide-table")?.focus();
        });
      }
    } catch (loadError) {
      setOlderError(operatorFailureMessage(loadError, t("cases.errors.load")));
    } finally {
      setLoadingOlder(false);
    }
  };

  const visible = useMemo(() => {
    const needle = query.trim().replace(/^#/u, "").toLocaleLowerCase(locale);
    return rows.filter((row) => {
      if (state !== "ALL" && row.state !== state) return false;
      if (!needle) return true;
      return [row.normalized_reference, row.zammad_ticket_number, row.group_name, row.zammad_group_id]
        .some((value) => value.toLocaleLowerCase(locale).includes(needle));
    });
  }, [locale, query, rows, state]);

  const openDetach = (row: CaseRow) => {
    setSelected(row);
    setOperationKey(crypto.randomUUID());
    setMutationError(null);
  };

  const closeDetach = useCallback(() => {
    if (pendingRef.current) return;
    setSelected(null);
    setOperationKey(null);
    setMutationError(null);
  }, []);

  const detach = async () => {
    if (!selected || !operationKey || pending) return;
    pendingRef.current = true;
    setPending(true);
    setMutationError(null);
    try {
      const response = await fetch(`/api/cases/${encodeURIComponent(selected.id)}/detach`, {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": operationKey },
        body: JSON.stringify({ expectedVersion: Number(selected.version), confirmation: "START_NEW_CASE" }),
      });
      if (!response.ok) throw await operatorResponseFailure(response, t("cases.errors.request", { status: response.status }), locale);
      closeDetachAfterSuccess();
      await load(true);
    } catch (detachError) {
      setMutationError(operatorFailure(detachError, t("cases.errors.detach"), locale));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  const closeDetachAfterSuccess = () => {
    setSelected(null);
    setOperationKey(null);
    setMutationError(null);
  };

  const targetedCase = normalizedTargetTicket
    ? rows.find((row) => row.zammad_ticket_number.replace(/^#/u, "") === normalizedTargetTicket)
    : undefined;
  const detailRow = detailId ? rows.find((row) => row.id === detailId) : undefined;
  const assigning = assignable && state === "UNASSIGNED";
  const filters: { label: string; value: CaseView }[] = [
    { value: "ALL", label: t("caseList.filter.all") },
    { value: "OPEN", label: t("cases.filter.open") },
    { value: "RESOLVED", label: t("cases.filter.resolved") },
    ...(state === "DETACHED" || rows.some((row) => row.state === "DETACHED") ? [{ value: "DETACHED" as const, label: t("caseList.filter.detached") }] : []),
    ...(assignable ? [{ value: "UNASSIGNED" as const, label: t("caseList.filter.unassigned") }] : []),
  ];
  const targetFilterActive = Boolean(normalizedTargetTicket && query === normalizedTargetTicket);

  return <div className={styles.layout} dir={direction}>
    <div className={styles.toolbar}>
      <label className={caseStyles.search}><MarketingIcon name="search" /><input type="search" aria-label={t("cases.search.label")} value={query} onChange={(event) => updateQuery(event.target.value)} placeholder={t("cases.search.placeholder")} /></label>
      <Segmented className={styles.filters} label={t("cases.filter.label")} onChange={updateStateFilter} options={filters} value={state} />
      {!loading && !error && !assigning ? <span className="sr-only" role="status">{t(visible.length === 1 ? "caseList.count.one" : "caseList.count.other", { count: formatNumber(visible.length, locale) })}</span> : null}
    </div>
    {assigning && execute && recoveryScope ? <AssignList key={recoveryScope} execute={execute} recoveryScope={recoveryScope} query={query} openTicket={openTicket} openGroup={openGroup} /> : <section ref={panelRef} className={`panel table-panel ${styles.panel}`} aria-label={t("cases.list.label")}>
      {targetFilterActive && !loading && !error ? <div className={`bulk-feedback ${targetedCase ? "success" : "error"}`} role={targetedCase ? "status" : "alert"} aria-live="polite"><span>{targetedCase ? "✓" : "!"}</span><p>{t(targetedCase ? "cases.target.showing" : "cases.target.missing", { ticket: isolate(`#${normalizedTargetTicket}`) })}</p></div> : null}
      {error ? <div className={styles.loadError} role="alert"><span>!</span><div><b>{t("cases.unavailable")}</b><p>{error}</p></div><button className="wx-button" onClick={() => void load()}>{t("cases.tryAgain")}</button></div> : null}
      {loading ? <div className={styles.skeleton} aria-busy="true"><p className="sr-only" role="status" aria-label={t("cases.loading")}>{t("cases.loading")}</p><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></div> : null}
      {!loading && !error && visible.length ? <WideTable>
        <table className={`stacked-table ${styles.table}`}>
        <thead><tr><th>{t("cases.table.reference")}</th><th>{t("cases.table.ticket")}</th><th>{t("cases.table.group")}</th><th>{t("cases.table.state")}</th><th>{t("cases.table.updated")}</th><th><span className="sr-only">{t("cases.table.actions")}</span></th></tr></thead>
        <tbody>{visible.map((row) => <tr key={row.id} aria-current={targetFilterActive && row.id === targetedCase?.id ? "true" : undefined}>
          <td className={styles.reference}><button type="button" aria-haspopup="dialog" onClick={() => setDetailId(row.id)}><bdi className="mono">{row.normalized_reference}</bdi></button></td>
          <td>{openTicket ? <button type="button" className={`${styles.ticketLink} ticket`} onClick={() => openTicket(row.zammad_ticket_number)} aria-label={t("cases.action.open", { ticket: `#${row.zammad_ticket_number}` })}><bdi>#{row.zammad_ticket_number}</bdi></button> : <span className="ticket"><bdi>#{row.zammad_ticket_number}</bdi></span>}</td>
          <td><bdi dir="auto">{row.group_name}</bdi></td>
          <td><CaseState value={row.state} /></td>
          <td className={styles.time}><time dateTime={row.detached_at ?? row.updated_at}>{row.detached_at ? t("cases.updated.detached", { time: relativeTime(row.detached_at, locale, renderedAt, t) }) : relativeTime(row.updated_at, locale, renderedAt, t)}</time></td>
          <td className={styles.action}>{row.state !== "DETACHED" && canDetach ? <button type="button" className="wx-button" aria-label={t("cases.action.startFor", { reference: isolate(row.normalized_reference), ticket: isolate(`#${row.zammad_ticket_number}`) })} onClick={() => openDetach(row)}>{t("cases.action.start")}</button> : null}</td>
        </tr>)}</tbody>
      </table></WideTable> : null}
      {!loading && !error && !visible.length ? <EmptyNote icon="cases" title={t(rows.length ? "cases.empty.filteredTitle" : "cases.empty.title")} /> : null}
      {!loading && !error && canLoadOlder ? <div className="audit-pagination"><button ref={loadOlderRef} type="button" className="wx-button" aria-busy={loadingOlder || undefined} aria-disabled={loadingOlder || undefined} onClickCapture={guardBusyButton} onClick={() => void loadOlder()}>{t(loadingOlder ? "cases.loadingOlder" : "cases.loadOlder")}</button></div> : null}
      {olderError ? <p className="audit-load-error" role="alert">{olderError}</p> : null}
    </section>}

    {detailRow && !selected ? <CaseDetails key={detailRow.id} row={detailRow} rows={rows} status={<CaseState value={detailRow.state} />} execute={execute} openTicket={openTicket} close={() => setDetailId(null)} startNext={canDetach && detailRow.state !== "DETACHED" ? () => { setDetailId(null); openDetach(detailRow); } : undefined} /> : null}

    {selected ? <ModalDialog close={closeDetach} className={`modal-backdrop ${caseStyles.sheet}`} role="alertdialog" aria-labelledby="detach-title" aria-describedby="detach-description">
      <section className={styles.dialog}>
        <h2 id="detach-title">{t("cases.dialog.title")}</h2>
        <p id="detach-description">{t("cases.dialog.description", { reference: isolate(selected.normalized_reference), ticket: isolate(`#${selected.zammad_ticket_number}`), generation: formatNumber(Number(selected.generation) + 1, locale) })}</p>
        <div className={styles.guardrail}><b>{t("cases.dialog.guardrail")}</b><span>{t("cases.dialog.reauthHelp")}</span></div>
        {mutationError ? <div className={styles.mutationError} role="alert"><span>!</span><p>{mutationError.message}</p>{mutationError.code === "REAUTHENTICATION_REQUIRED" ? <a href="/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dcases">{t("cases.dialog.reauthenticate")}</a> : null}</div> : null}
        <div className={styles.dialogActions}><button type="button" data-modal-initial-focus className="wx-button" onClick={closeDetach} disabled={pending}>{t("cases.dialog.cancel")}</button><button type="button" className={"wx-button wx-button-danger"} aria-busy={pending || undefined} aria-disabled={pending || undefined} onClickCapture={guardBusyButton} onClick={() => void detach()}>{pending ? t("cases.dialog.starting") : t("cases.dialog.confirm", { generation: formatNumber(Number(selected.generation) + 1, locale) })}</button></div>
      </section>
    </ModalDialog> : null}
  </div>;
}

function CaseState({ value }: { value: CaseRow["state"] }) {
  const { t } = useI18n();
  const normalized = String(value).toLocaleLowerCase("en");
  const key = ({ open: "cases.state.open", resolved: "cases.state.resolved", detached: "cases.state.detached" } as Record<string, string>)[normalized] ?? "cases.state.unknown";
  const stateStyle = ["open", "resolved", "detached"].includes(normalized)
    ? styles[normalized as "open" | "resolved" | "detached"]
    : "";
  return <span className={`${styles.state} ${stateStyle}`}><i />{t(key)}</span>;
}

function relativeTime(value: string, locale: "en" | "ar", renderedAt: number, t: ReturnType<typeof useI18n>["t"]) {
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? formatPastRelativeTime(time, locale, renderedAt) : t("cases.time.unknown");
}

