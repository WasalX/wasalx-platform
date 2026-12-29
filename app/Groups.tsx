"use client";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import { PageActions } from "./PageActions";
import { MarketingIcon } from "./MarketingIcon";
import { hueFor, IconButton, Segmented, Tag } from "./design-system/kit";
import { AddGroup } from "./groups/AddGroup";
import { GroupConfigurationDrawer } from "./groups/GroupSetup";
import { GROUP_ACTIVATION_COPY, groupActivationCodes, groupDestination, groupHasRule, groupHasTeam, groupNeedsSetup, type ZammadRoutingCatalog } from "./groups/model";
import styles from "./groups/Groups.module.css";
import { useI18n } from "./I18nProvider";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { formatNumber } from "../lib/i18n/format.ts";
import { operatorFailureMessage, operatorLocalFailure, createLatestRequestFence } from "../lib/operator-ui.ts";
import { isAbortError } from "../lib/bot-conversations";
import { spacerCellStyle, spacerRowStyle, useDebouncedValue, useTableWindow } from "./table-window";
import { type RecordRow, apiError, Empty, WideTable, Toolbar } from "./tenant-ui";
import { isCurrentUrlView, normalizeUrlQueryValue, readUrlEnumParam, readUrlQueryParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";
import type { WorkspaceHealthState } from "./shell-waiting";

const GROUP_DISPLAY_PAGE_SIZE=50;
const GROUP_STATES=["all","on","off","setup"] as const;
type GroupStateFilter=(typeof GROUP_STATES)[number];

export function Groups({
  rows,
  connections,
  query,
  setQuery,
  toggle,
  canToggle,
  canConfigure,
  canManageInvites,
  execute,
  mutationHeaders,
  onSaved,
  reload,
  start = null,
  startClosed,
  workspaceHealth = "working",
}: {
  rows: RecordRow[];
  connections: RecordRow[];
  query: string;
  setQuery: (q: string) => void;
  toggle: (id: string, enabled: boolean, expectedRevision:number) => void;
  canToggle: boolean;
  canConfigure: boolean;
  canManageInvites: boolean;
  execute: WorkspaceExecutor;
  mutationHeaders: Record<string, string>;
  onSaved: () => void;
  reload: () => void;
  /** Opens one group or "Add a group" right away; closing it returns to where the person came from. */
  start?: { group?: string; focusTeam?: boolean; add?: boolean } | null;
  startClosed?: () => void;
  workspaceHealth?: WorkspaceHealthState;
}) {
  const { locale, t } = useI18n();
  const [setup, setSetup] = useState<{ groupId: string; focusTeam?: boolean } | null>(() => start?.group ? { groupId: start.group, focusTeam: start.focusTeam } : null);
  const [adding, setAdding] = useState(Boolean(start?.add));
  const [stateFilter, setStateFilter] = useState<GroupStateFilter>("all");
  const [teamNames, setTeamNames] = useState<ReadonlyMap<string, string>>(new Map());
  // Keep unresolved reset keys across drawer closes within this signed-in workspace.
  const inviteResetIntents = useRef(new Map<string, string>());
  const [groupStateOverrides, setGroupStateOverrides] = useState<Record<string, boolean>>({});
  // Bulk results are shown optimistically only until the reloaded rows carry the new state and revisions.
  const [overrideRows, setOverrideRows] = useState(rows);
  if (overrideRows !== rows) { setOverrideRows(rows); setGroupStateOverrides({}); }
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [connectionFilter, setConnectionFilter] = useState("all");
  const [bulkAction, setBulkAction] = useState<boolean | null>(null);
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkDialogError, setBulkDialogError] = useState<string | null>(null);
  const [bulkFeedback, setBulkFeedback] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const bulkRetryRef = useRef<HTMLButtonElement>(null);
  const closeBulkModal = () => {
    setBulkAction(null);
    setBulkDialogError(null);
  };
  useLayoutEffect(() => {
    if (bulkAction !== null && !bulkPending && bulkDialogError) {
      bulkRetryRef.current?.focus({ preventScroll: true });
    }
  }, [bulkAction, bulkDialogError, bulkPending]);
  const [olderRows,setOlderRows]=useState<RecordRow[]>([]);
  const [loadingOlder,setLoadingOlder]=useState(false);
  const [olderError,setOlderError]=useState<string|null>(null);
  const [olderPageAvailable,setOlderPageAvailable]=useState(true);
  const [visibleGroupCount,setVisibleGroupCount]=useState(GROUP_DISPLAY_PAGE_SIZE);
  const [filteredRows,setFilteredRows]=useState<RecordRow[]>([]);
  const [filteredResultKey,setFilteredResultKey]=useState("");
  const [filterError,setFilterError]=useState<string|null>(null);
  const [filterPageAvailable,setFilterPageAvailable]=useState(false);
  const bulkOperation=useRef<{fingerprint:string;key:string}|null>(null);
  const groupFilterFence = useRef(createLatestRequestFence());
  const groupPageFence = useRef(createLatestRequestFence());
  const groupPageController = useRef<AbortController | null>(null);
  const allRows = useMemo(() => {
    if (!olderRows.length) return rows;
    const baseIds = new Set(rows.map((current) => String(current.id)));
    return [...rows, ...olderRows.filter((row) => !baseIds.has(String(row.id)))];
  }, [olderRows, rows]);
  const groupRows = useMemo(
    () =>
      allRows.map((row) => {
        const id = String(row.id);
        return Object.hasOwn(groupStateOverrides, id)
          ? { ...row, enabled: groupStateOverrides[id] ? 1 : 0 }
          : row;
      }),
    [allRows, groupStateOverrides],
  );
  const connectionNames = useMemo(
    () => new Map(connections.map((connection) => [String(connection.id), String(connection.name)])),
    [connections],
  );
  const connectionIds = connections.map((connection) => String(connection.id));
  const connectionIdsJson = JSON.stringify(connectionIds);
  useEffect(() => {
    let active = true;
    const restoreQuery = () => {
      if (!active) return;
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "groups")) return;
      const nextQuery = readUrlQueryParam(search, "q");
      setQuery(nextQuery);
      if (new URLSearchParams(search).has("q") && !nextQuery) {
        syncUrlViewParams({ q: null }, "groups");
      }
    };
    queueMicrotask(restoreQuery);
    window.addEventListener("popstate", restoreQuery);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreQuery);
    };
  }, [setQuery]);
  useEffect(() => {
    let active = true;
    const restoreConnectionFilter = () => {
      if (!active) return;
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "groups")) return;
      const parsedIds = JSON.parse(connectionIdsJson) as string[];
      const allowed = ["all", ...parsedIds];
      const next = readUrlEnumParam(search, "filter", allowed, "all");
      setConnectionFilter(next);
      if (new URLSearchParams(search).has("filter") && next === "all") {
        syncUrlViewParams({ filter: null }, "groups");
      }
    };
    queueMicrotask(restoreConnectionFilter);
    window.addEventListener("popstate", restoreConnectionFilter);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreConnectionFilter);
    };
  }, [connectionIdsJson]);
  useEffect(() => {
    let active = true;
    const restoreStateFilter = () => {
      if (!active) return;
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "groups")) return;
      const next = readUrlEnumParam(search, "tab", GROUP_STATES, "all");
      setStateFilter(next);
      if (new URLSearchParams(search).has("tab") && next === "all") syncUrlViewParams({ tab: null }, "groups");
    };
    queueMicrotask(restoreStateFilter);
    window.addEventListener("popstate", restoreStateFilter);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreStateFilter);
    };
  }, []);
  // Rows carry the team's id. Its name comes from the team list; until then the row only says that a team is set.
  const teamIdsPresent = groupRows.some((row) => /^\d+$/u.test(String(row.zammad_group ?? "")));
  useEffect(() => {
    if (!teamIdsPresent || workspaceHealth !== "working") return;
    const controller = new AbortController();
    void fetch("/api/zammad/routing-catalogs", { cache: "no-store", signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<ZammadRoutingCatalog> : null)
      .then((catalog) => { if (!controller.signal.aborted && catalog) setTeamNames(new Map(catalog.groups.map((team) => [team.id, team.name]))); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [teamIdsPresent, workspaceHealth]);
  const debouncedQuery = useDebouncedValue(query, 120);
  const deferredQuery = useDeferredValue(debouncedQuery);
  const remoteFilter = Boolean(query.trim() || connectionFilter !== "all");
  const filterKey = `${query.trim()}\0${connectionFilter}`;
  const filterLoading = remoteFilter && filteredResultKey !== filterKey;
  useEffect(() => {
    const filterFence = groupFilterFence.current;
    const pageFence = groupPageFence.current;
    const pageController = groupPageController;
    const request = filterFence.begin();
    pageFence.invalidate();
    pageController.current?.abort();
    queueMicrotask(() => {
      if (filterFence.isCurrent(request)) { setLoadingOlder(false); setOlderError(null); }
    });
    if (!remoteFilter) return () => { filterFence.invalidate(); pageFence.invalidate(); pageController.current?.abort(); };
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && filterFence.isCurrent(request);
    const timer = window.setTimeout(() => {
      setFilterError(null);
      const params = new URLSearchParams({ limit: "200" });
      if (query.trim()) params.set("q", query.trim());
      if (connectionFilter !== "all") params.set("connection", connectionFilter);
      void fetch(`/api/groups?${params}`, { cache: "no-store", signal: controller.signal })
        .then(async response => { if (!response.ok) throw operatorLocalFailure(await apiError(response)); return response.json() as Promise<RecordRow[]>; })
        .then(next => { if (!isCurrent()) return; setFilteredRows(next); setFilterPageAvailable(next.length === 200); setFilteredResultKey(filterKey); })
        .catch(problem => { if (isCurrent() && !isAbortError(problem)) { setFilteredRows([]); setFilterError(operatorFailureMessage(problem, t("common.errors.network"))); setFilteredResultKey(filterKey); } });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); filterFence.invalidate(); pageFence.invalidate(); pageController.current?.abort(); };
  }, [connectionFilter, filterKey, query, remoteFilter, rows, t]);
  const matching = useMemo(() => {
    const base = remoteFilter && filteredResultKey === filterKey ? filteredRows : remoteFilter ? [] : groupRows;
    return base.map((row) => {
      const id = String(row.id);
      return Object.hasOwn(groupStateOverrides, id) ? { ...row, enabled: groupStateOverrides[id] ? 1 : 0 } : row;
    });
  }, [filterKey, filteredResultKey, filteredRows, groupRows, groupStateOverrides, remoteFilter]);
  // The state filter works on loaded groups; "Load more groups" stays available for the rest.
  const filtered = useMemo(() => {
    const needle = deferredQuery.trim().toLocaleLowerCase(locale);
    return matching.filter((row) => {
      if (stateFilter !== "all" && (stateFilter === "setup" ? !groupNeedsSetup(row) : Boolean(row.enabled) !== (stateFilter === "on"))) return false;
      if (remoteFilter || !needle) return true;
      return String(row.name ?? "").toLocaleLowerCase(locale).includes(needle);
    });
  }, [deferredQuery, locale, matching, remoteFilter, stateFilter]);
  const displayedRows=filtered.slice(0,visibleGroupCount);
  const {
    bindContainer,
    startIndex,
    endIndex,
    topHeight,
    bottomHeight,
    virtualized,
    ariaRowCount,
    rowIndex,
  } = useTableWindow<HTMLTableElement>({
    count: displayedRows.length,
    rowHeight: 62,
    mobileRowHeight: 168,
    overscan: 8,
  });
  const apiPageAvailable=olderRows.length?olderPageAvailable:rows.length===200;
  const canLoadOlder=visibleGroupCount<filtered.length||(remoteFilter?filterPageAvailable:apiPageAvailable);
  const visibleIds = displayedRows.map((row) => String(row.id));
  const showSelectColumn = canToggle && visibleIds.length > 0;
  const spacerColSpan = showSelectColumn ? 6 : 5;
  const allVisibleSelected = Boolean(visibleIds.length) && visibleIds.every((id) => selected.has(id));
  const visibleSelectionLabel = t(allVisibleSelected ? "tenant.group.selection.clearVisible" : "tenant.group.selection.selectVisible");
  const selectedRows = useMemo(() => matching.filter((row) => selected.has(String(row.id))), [matching, selected]);
  const selectedActivationCodes = useMemo(() => [...new Set(selectedRows.flatMap(groupActivationCodes))], [selectedRows]);
  const bulkSelectionTooLarge = selected.size > 100;
  const toggleSelection = useCallback((id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), []);
  const openGroupSetup = useCallback((groupId: string, focusTeam?: boolean) => {
    setSetup(focusTeam ? { groupId, focusTeam: true } : { groupId });
  }, []);
  const toggleVisible = () => setSelected((current) => {
    const next = new Set(current);
    if (allVisibleSelected) visibleIds.forEach((id) => next.delete(id));
    else visibleIds.forEach((id) => next.add(id));
    return next;
  });
  const loadOlder=async()=>{
    if(visibleGroupCount<filtered.length){setVisibleGroupCount(current=>current+GROUP_DISPLAY_PAGE_SIZE);return}
    const after=(remoteFilter?filteredRows:allRows).at(-1)?.id;if(!after||loadingOlder)return;setLoadingOlder(true);setOlderError(null);
    const request = groupPageFence.current.begin();
    groupPageController.current?.abort();
    const controller = new AbortController();
    groupPageController.current = controller;
    const isCurrent = () => !controller.signal.aborted && groupPageFence.current.isCurrent(request);
    try{const params=new URLSearchParams({limit:"200",after:String(after)});if(remoteFilter&&query.trim())params.set("q",query.trim());if(remoteFilter&&connectionFilter!=="all")params.set("connection",connectionFilter);const response=await fetch(`/api/groups?${params}`,{cache:"no-store",signal:controller.signal});if(!response.ok)throw operatorLocalFailure(await apiError(response));const next=await response.json() as RecordRow[];if(!isCurrent())return;if(remoteFilter){setFilteredRows(current=>{const existing=new Set(current.map(item=>String(item.id)));return [...current,...next.filter(row=>!existing.has(String(row.id)))]});setFilterPageAvailable(next.length===200)}else{setOlderRows(current=>{const existing=new Set([...current.map(item=>String(item.id)),...rows.map(item=>String(item.id))]);return [...current,...next.filter(row=>!existing.has(String(row.id)))]});setOlderPageAvailable(next.length===200)}setVisibleGroupCount(current=>current+GROUP_DISPLAY_PAGE_SIZE)}
    catch(problem){if(isCurrent()&&!isAbortError(problem))setOlderError(operatorFailureMessage(problem, t("common.errors.network")))}finally{if(isCurrent())setLoadingOlder(false);if(groupPageController.current===controller)groupPageController.current=null}

  };
  const runBulk = async () => {
    if (bulkAction === null || !selected.size || bulkSelectionTooLarge || bulkPending || bulkAction&&selectedActivationCodes.length) return;
    setBulkPending(true);
    setBulkDialogError(null);
    setBulkFeedback(null);
    try {
      const expectedRevisions=Object.fromEntries(selectedRows.map(row=>[String(row.id),Number(row.binding_revision)]));
      const fingerprint=JSON.stringify({ids:[...selected].sort(),enabled:bulkAction,expectedRevisions});
      if(bulkOperation.current?.fingerprint!==fingerprint)bulkOperation.current={fingerprint,key:crypto.randomUUID()};
      const response = await fetch("/api/groups/bulk-toggle", {
        method: "POST",
        headers: {...mutationHeaders,"idempotency-key":bulkOperation.current.key},
        body: JSON.stringify({ ids: [...selected], enabled: bulkAction,expectedRevisions }),
      });
      const result = await response.json().catch(() => ({})) as {
        succeeded?: number;
        failed?: number;
        results?: Array<{ id: string; ok: boolean }>;
        code?: string;
      };
      // operatorFailureMessage maps the code or status to catalogue text; the API's English text is never shown.
      if (!response.ok && response.status !== 207) throw Object.assign(new Error(), { status: response.status, code: result.code });
      bulkOperation.current=null;
      const succeededIds = new Set((result.results ?? []).filter((item) => item.ok).map((item) => item.id));
      setGroupStateOverrides((current) => {
        const next = { ...current };
        succeededIds.forEach((id) => { next[id] = bulkAction; });
        return next;
      });
      const failed = Number(result.failed ?? 0);
      setBulkFeedback({
        tone: failed ? "error" : "success",
        message: failed
          ? t("tenant.group.bulk.partial", { succeeded: formatNumber(Number(result.succeeded ?? 0), locale), failed: formatNumber(failed, locale) })
          : t(`${bulkAction ? "tenant.group.bulk.activated" : "tenant.group.bulk.paused"}${Number(result.succeeded ?? selected.size) === 1 ? ".one" : ""}`, { count: formatNumber(Number(result.succeeded ?? selected.size), locale) }),
      });
      setSelected(new Set((result.results ?? []).filter((item) => !item.ok).map((item) => item.id)));
      closeBulkModal();
      reload();
    } catch (problem) {
      const message = operatorFailureMessage(problem, t("tenant.group.bulk.error"));
      setBulkDialogError(message);
      setBulkFeedback({ tone: "error", message });
    } finally {
      setBulkPending(false);
    }
  };
  return (
    <>
      {canConfigure ? <PageActions><button type="button" className="button primary icon-action" onClick={() => setAdding(true)}><MarketingIcon name="plus" />{t("groupSetup.add.title")}</button></PageActions> : null}
      <div className={styles.tools}>
        <Toolbar
          query={query}
          setQuery={(value)=>{
            setVisibleGroupCount(GROUP_DISPLAY_PAGE_SIZE);
            setSelected(new Set());
            setQuery(value);
            const normalized = normalizeUrlQueryValue(value);
            syncUrlViewParams({ q: normalized || null }, "groups");
          }}
          placeholder={t("tenant.group.search")}
        >
          <label className="filter-select"><span className="sr-only">{t("tenant.group.filterByConnection")}</span><select value={connectionFilter} onChange={(event) => {
            const next = event.target.value;
            setVisibleGroupCount(GROUP_DISPLAY_PAGE_SIZE);
            setSelected(new Set());
            setConnectionFilter(next);
            syncUrlViewParams({ filter: next === "all" ? null : next }, "groups");
          }}><option value="all">{t("tenant.group.allConnections")}</option>{connectionIds.map((connection) => <option value={connection} key={connection}>{connectionNames.get(connection) ?? t("tenant.group.connectionUnavailable")}</option>)}</select></label>
          <Segmented
            label={t("groupSetup.filter.label")}
            value={stateFilter}
            options={GROUP_STATES.map((value) => ({ value, label: t(`groupSetup.filter.${value}`) }))}
            onChange={(next) => {
              setVisibleGroupCount(GROUP_DISPLAY_PAGE_SIZE);
              setSelected(new Set());
              setStateFilter(next);
              syncUrlViewParams({ tab: next === "all" ? null : next }, "groups");
            }}
          />
        </Toolbar>
      </div>
        {selected.size && canToggle ? <div className={`bulk-action-bar ${styles.bulk}`} role="region" aria-label={t("tenant.group.bulk.actionsLabel")}><span><b>{t("tenant.group.bulk.selected", { count: formatNumber(selected.size, locale) })}</b><small>{t("tenant.group.bulk.selectionSummary", { active: formatNumber(selectedRows.filter((row) => Boolean(row.enabled)).length, locale), paused: formatNumber(selectedRows.filter((row) => !row.enabled).length, locale) })}</small>{bulkSelectionTooLarge?<small className="danger-text" role="status">{t("tenant.group.bulk.limit", { count: formatNumber(100, locale) })}</small>:selectedActivationCodes.length?<small className="danger-text">{t("tenant.group.bulk.notReady")}</small>:null}</span><div><button className="button small secondary" onClick={() => setSelected(new Set())}>{t("tenant.group.bulk.clear")}</button><button className="button small secondary" disabled={bulkSelectionTooLarge} onClick={() => setBulkAction(false)}>{t("tenant.group.bulk.pauseSelectedOpen")}</button><button className="button small primary" disabled={bulkSelectionTooLarge||selectedActivationCodes.length>0} onClick={() => setBulkAction(true)}>{t("tenant.group.bulk.activateSelectedOpen")}</button></div></div> : null}
        {bulkAction === null && bulkFeedback ? <div className={`bulk-feedback ${styles.feedback} ${bulkFeedback.tone}`} role={bulkFeedback.tone === "error" ? "alert" : "status"}><span>{bulkFeedback.tone === "success" ? "✓" : "!"}</span><p>{bulkFeedback.message}</p><button className="text-button" aria-label={t("tenant.group.bulk.dismissLabel")} onClick={() => setBulkFeedback(null)}>{t("tenant.connection.dismiss")}</button></div> : null}
      <section className="panel table-panel">
        <WideTable>
          <table ref={bindContainer} className="stacked-table group-table" aria-rowcount={ariaRowCount}>
            <thead>
              <tr aria-rowindex={virtualized ? 1 : undefined}>
                {showSelectColumn ? <th className="select-column">
                  <label>
                    <input type="checkbox" checked={allVisibleSelected} aria-label={visibleSelectionLabel} onChange={toggleVisible} />
                    <span className="group-selection-label" aria-hidden="true">{visibleSelectionLabel}</span>
                  </label>
                </th> : null}
                <th>{t("tenant.group.columns.group")}</th>
                <th>{t("tenant.group.columns.rule")}</th>
                <th>{t("tenant.group.columns.destination")}</th>
                <th>{t("tenant.group.columns.active")}</th>
                <th><span className="sr-only">{t("tenant.group.columns.actions")}</span></th>
              </tr>
            </thead>
            <tbody>
              {topHeight > 0 ? <tr aria-hidden="true" data-table-window-spacer="top" style={spacerRowStyle(topHeight)}><td colSpan={spacerColSpan} style={spacerCellStyle(topHeight)} /></tr> : null}
              {(virtualized ? displayedRows.slice(startIndex, endIndex) : displayedRows).map((row, offset) => {
                const rowId = String(row.id);
                return (
                  <GroupTableRow
                    key={rowId}
                    row={row}
                    rowId={rowId}
                    ariaRowIndex={rowIndex(startIndex + offset)}
                    showSelectColumn={showSelectColumn}
                    isSelected={selected.has(rowId)}
                    connectionName={connectionNames.get(String(row.connection_id)) ?? ""}
                    teamNames={teamNames}
                    canToggle={canToggle}
                    canConfigure={canConfigure}
                    toggleSelection={toggleSelection}
                    toggle={toggle}
                    openSetup={openGroupSetup}
                  />
                );
              })}
              {bottomHeight > 0 ? <tr aria-hidden="true" data-table-window-spacer="bottom" style={spacerRowStyle(bottomHeight)}><td colSpan={spacerColSpan} style={spacerCellStyle(bottomHeight)} /></tr> : null}
              {filterLoading ? <tr><td colSpan={showSelectColumn ? 6 : 5}><div className="empty-state" role="status">{t("common.status.loading")}</div></td></tr> : null}
              {!filterLoading&&!filtered.length&&!(remoteFilter&&filterError) ? (
                <tr>
                  <td colSpan={showSelectColumn ? 6 : 5}>
                    <Empty
                      title={t(allRows.length ? "tenant.group.empty.noMatchTitle" : "tenant.group.empty.noneTitle")}
                      body={t(allRows.length ? "tenant.group.empty.noMatchBody" : "tenant.group.empty.noneBody")}
                    />
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </WideTable>
        {!filterLoading&&canLoadOlder?<div className="audit-pagination"><button className="button secondary" disabled={loadingOlder} onClick={()=>void loadOlder()}>{t(loadingOlder?"tenant.group.loadingOlder":"tenant.group.loadOlder")}</button></div>:null}
        {remoteFilter&&filterError?<p className="audit-load-error" role="alert">{filterError}</p>:null}
        {olderError?<p className="audit-load-error" role="alert">{olderError}</p>:null}
      </section>
      {adding ? <AddGroup connectionNames={connectionNames} close={() => { setAdding(false); if (start?.add) startClosed?.(); }} pick={(groupId) => { setAdding(false); setSetup({ groupId, focusTeam: true }); }} /> : null}
      {setup ? (
        <GroupConfigurationDrawer
          key={setup.groupId}
          groupId={setup.groupId}
          focusTeam={setup.focusTeam}
          connectionNames={connectionNames}
          canManageInvites={canManageInvites}
          inviteResetIntents={inviteResetIntents}
          close={() => { setSetup(null); if (start?.group === setup.groupId) startClosed?.(); }}
          canConfigure={canConfigure}
          execute={execute}
          mutationHeaders={mutationHeaders}
          onSaved={onSaved}
        />
      ) : null}
      {bulkAction !== null ? <ModalDialog close={() => { if (!bulkPending) closeBulkModal(); }} className="modal-backdrop" aria-labelledby="bulk-group-title"><div className="modal bulk-confirm"><div className="modal-head"><div><h2 id="bulk-group-title">{t(`${bulkAction ? "tenant.group.bulk.activateTitle" : "tenant.group.bulk.pauseTitle"}${selected.size === 1 ? ".one" : ""}`, { count: formatNumber(selected.size, locale) })}</h2><p>{t(bulkAction ? "tenant.group.bulk.activateBody" : "tenant.group.bulk.pauseBody")}</p></div><button aria-label={t("tenant.group.bulk.cancelLabel")} disabled={bulkPending} onClick={closeBulkModal}>×</button></div><div className="bulk-confirm-list">{selectedRows.slice(0, 5).map((row) => <span key={String(row.id)}><b><bdi dir="auto">{String(row.name)}</bdi></b><small><bdi dir="auto">{groupDestination(row.zammad_group, t, teamNames)}</bdi></small></span>)}{selectedRows.length > 5 ? <em>{t("tenant.group.bulk.more", { count: formatNumber(selectedRows.length - 5, locale) })}</em> : null}</div>{bulkDialogError ? <div id="bulk-group-error" className={`bulk-feedback ${styles.dialogError} error`} role="alert"><span>!</span><p>{bulkDialogError}</p></div> : null}<div className="modal-actions"><button className="button secondary" disabled={bulkPending} onClick={closeBulkModal}>{t("common.actions.cancel")}</button><button ref={bulkRetryRef} className={bulkAction ? "button primary" : "button connection-detail-danger-button"} aria-describedby={bulkDialogError ? "bulk-group-error" : undefined} disabled={bulkPending||bulkAction&&selectedActivationCodes.length>0} onClick={() => void runBulk()}>{t(bulkPending ? "tenant.group.bulk.updating" : bulkDialogError ? "common.actions.retry" : bulkAction ? "tenant.group.bulk.activateSelected" : "tenant.group.bulk.pauseSelected")}</button></div></div></ModalDialog> : null}
    </>
  );
}

const GroupTableRow = memo(function GroupTableRow({
  row,
  rowId,
  ariaRowIndex,
  showSelectColumn,
  isSelected,
  connectionName,
  teamNames,
  canToggle,
  canConfigure,
  toggleSelection,
  toggle,
  openSetup,
}: {
  row: RecordRow;
  rowId: string;
  ariaRowIndex?: number;
  showSelectColumn: boolean;
  isSelected: boolean;
  connectionName: string;
  teamNames: ReadonlyMap<string, string>;
  canToggle: boolean;
  canConfigure: boolean;
  toggleSelection: (id: string) => void;
  toggle: (id: string, enabled: boolean, expectedRevision: number) => void;
  openSetup: (groupId: string, focusTeam?: boolean) => void;
}) {
  const { locale, t } = useI18n();
  const activationCodes = groupActivationCodes(row);
  const destination = groupHasTeam(row) ? groupDestination(row.zammad_group, t, teamNames) : null;
  return (
    <tr aria-rowindex={ariaRowIndex}>
      {showSelectColumn ? <td className="select-column"><label><input type="checkbox" checked={isSelected} aria-label={t("tenant.group.selection.selectNamed", { name: String(row.name) })} onChange={() => toggleSelection(rowId)} /></label></td> : null}
      <td className={styles.name}>
        <b><bdi dir="auto">{String(row.name)}</bdi></b>
        <small>
          <bdi dir="auto">{connectionName}</bdi>
          {" · "}
          {row.members === null ? <span title={t("tenant.group.membersUnavailable")}>{t("groupSetup.peopleUnknown")}</span> : <span>{t(Number(row.members) === 1 ? "groupSetup.people.one" : "groupSetup.people", { count: formatNumber(Number(row.members ?? 0), locale) })}</span>}
        </small>
      </td>
      <td data-label={t("tenant.group.columns.rule")}>
        {groupHasRule(row) ? <Tag className={styles.whole} icon="tag">{String(row.rule_name)}</Tag> : <Tag>{t("tenant.group.destinationNotConfigured")}</Tag>}
      </td>
      <td data-label={t("tenant.group.columns.destination")}>
        {destination !== null ? <Tag className={styles.whole} hue={hueFor(destination)}>{destination}</Tag>
          : canConfigure ? <button type="button" className={styles.noTeam} aria-label={t("groupSetup.chooseTeamNamed", { name: String(row.name) })} onClick={() => openSetup(rowId, true)}><MarketingIcon name="alert" />{t("groupSetup.chooseTeam")}</button>
          : <Tag filled hue="amber" icon="alert">{t("groupSetup.noTeam")}</Tag>}
      </td>
      <td data-label={t(row.enabled ? "tenant.group.state.active" : "tenant.group.state.paused")}>
        <div className="group-activation-control">
          <button
            disabled={!canToggle || (!row.enabled && activationCodes.length > 0)}
            aria-label={t("tenant.group.automationNamed", { name: String(row.name) })}
            aria-pressed={Boolean(row.enabled)}
            onClick={() => toggle(rowId, !row.enabled, Number(row.binding_revision))}
            className={`switch ${row.enabled ? "on" : ""}`}
          >
            <span />
          </button>
          {!row.enabled && activationCodes[0] ? <small>{t(GROUP_ACTIVATION_COPY[activationCodes[0]]!)}</small> : null}
        </div>
      </td>
      <td className="group-row-action">
        <IconButton
          icon="chevronend"
          label={t(canConfigure ? "tenant.group.configureNamed" : "tenant.group.viewNamed", { name: String(row.name) })}
          onClick={() => openSetup(rowId)}
        />
      </td>
    </tr>
  );
});

