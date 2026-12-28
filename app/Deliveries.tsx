"use client";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { REVIEW_REFERENCE_MAX_LENGTH, reviewReferenceProblem } from "../packages/core/src/operator-field-rules.ts";
import { focusFirstInvalidField } from "./EditorForm";
import { focusResult, InlineConfirmation } from "./ModalDialog";
import { RecordHead, RecordPage, RecordSheet } from "./RecordPage";
import { useI18n } from "./I18nProvider";
import { formatNumber } from "../lib/i18n/format.ts";
import { operatorFailureMessage, operatorLocalFailure, createLatestRequestFence, visibleReviewMetadata, deliveryFailureGuidance } from "../lib/operator-ui.ts";
import { useVisibleRefresh } from "./use-visible-refresh";
import { ListPagingControl, useListPaging } from "./list-paging";
import { listAccessDenied } from "../lib/list-page.ts";
import { MAX_LIST_PAGE_SIZE as DELIVERY_PAGE_SIZE } from "../packages/core/src/list-page.ts";
import { isAbortError } from "../lib/bot-conversations";
import { deliveryRetriesAutomatically, deliveryDestination, deliveryHoldReason, DeliveryTable } from "./DeliveryTable";
import { type RecordRow, RelativeTime, type TenantTranslator, apiError, requiresPrivilegedReauthentication, privilegedStepUpHref, Status, DetailNotFound, Empty, Toolbar, WideTable, ScrollRegion, REVIEW_REASON_KEYS, reviewOriginalReason, reviewReason, reviewState, safeNavigationTarget } from "./tenant-ui";
import { MessageStatus, MessageTimeline, messageStatusView } from "./MessageStatus";
import { Segmented } from "./design-system/kit";
import { busyButton } from "./design-system/primitives";
import { MarketingIcon } from "./MarketingIcon";
import { createAbortableRequestFence, spacerCellStyle, spacerRowStyle, useDebouncedValue, useTableWindow } from "./table-window";
import styles from "./Deliveries.module.css";
import { isCurrentUrlView, readUrlEnumParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";

const DELIVERY_FILTERS = ["all", "failed", "delivered", "queued"] as const;
type DeliveryFilter = (typeof DELIVERY_FILTERS)[number];
const NOT_SENT = new Set(["FAILED", "FAILED_RETRYABLE", "FAILED_TERMINAL"]);
const DELIVERED = new Set(["DELIVERED", "READ"]);
// An unconfirmed message may already have arrived, so it is never listed as not sent.
const WAITING = new Set(["QUEUED", "HELD", "PENDING", "CLAIMED", "SENDING", "BLOCKED", "OUTCOME_UNKNOWN"]);
const inFilter = (row: RecordRow, filter: DeliveryFilter) =>
  filter === "all" || (filter === "failed" ? NOT_SENT : filter === "delivered" ? DELIVERED : WAITING).has(String(row.state));
const REVIEW_SOURCE_KEYS = new Set(["inbound", "outbound"]);

function reviewSummary(row: RecordRow, t: TenantTranslator) {
  const state = reviewState(row.state);
  if (state === "resolved" || state === "discarded") {
    return t("tenant.deliveries.review.closed.summary", { reason: reviewOriginalReason(row, t) });
  }
  const reason = String(row.reason_code ?? "").toLowerCase();
  return REVIEW_REASON_KEYS.has(reason)
    ? t(`tenant.deliveries.review.summary.${reason}`)
    : t("tenant.deliveries.review.summary.unknown");
}

function reviewSource(value: unknown, t: TenantTranslator) {
  const source = String(value ?? "").toLowerCase();
  return REVIEW_SOURCE_KEYS.has(source)
    ? t(`tenant.deliveries.review.source.${source}`)
    : t("tenant.deliveries.review.source.unknown");
}

function reviewMetadataValue(
  value: unknown,
  locale: "en" | "ar",
  t: TenantTranslator,
  showDiagnostics: boolean,
) {
  if (typeof value === "number") return formatNumber(value, locale);
  if (typeof value === "boolean") {
    return t(value ? "tenant.deliveries.review.metadata.yes" : "tenant.deliveries.review.metadata.no");
  }
  if (typeof value === "string") return value;
  if (showDiagnostics) {
    try {
      return JSON.stringify(value);
    } catch {
      return t("tenant.deliveries.review.metadata.unavailable");
    }
  }
  return t("tenant.deliveries.review.metadata.unavailable");
}

export function Deliveries({
  rows: pageRows,
  retry,
  retryPending,
  canRetry,
  canReadReview,
  canReview,
  canInspect,
  canReadContent,
  showDiagnostics,
  openReviewCount,
  reviewsLoaded,
  reviewsDenied,
  mutationHeaders,
  selectedDeliveryId,
  selectDelivery,
  mode,
  selectedReviewId,
  selectMode,
  selectReview,
  openCase,
  connections,
}: {
  rows: RecordRow[];
  retry: (id: string, confirmOutcomeUnknown?: boolean, revision?: string) => void;
  retryPending: (id: string) => boolean;
  canRetry: boolean;
  canReadReview:boolean;
  canReview:boolean;
  canInspect:boolean;
  canReadContent:boolean;
  showDiagnostics:boolean;
  openReviewCount?:number|null;
  reviewsLoaded:(rows:RecordRow[])=>void;
  reviewsDenied?:()=>void;
  mutationHeaders:Record<string,string>;
  selectedDeliveryId: string | null;
  selectDelivery: (id: string | null) => void;
  mode:"deliveries"|"review";
  selectedReviewId:string|null;
  selectMode:(mode:"deliveries"|"review")=>void;
  selectReview:(id:string|null)=>void;
  openCase?: (ticket: string) => void;
  /** The workspace's numbers, to name the one each message was sent from. */
  connections?: readonly RecordRow[];
}) {
  const { locale, t } = useI18n();
  const [filter, setFilter] = useState<DeliveryFilter>("all");
  useEffect(() => {
    let active = true;
    const restoreFilter = () => {
      if (!active) return;
      const search = readWindowSearch();
      const params = new URLSearchParams(search);
      if (!isCurrentUrlView(params, "deliveries")) return;
      const inReviewWorkspace =
        canReadReview &&
        (params.get("workspace") === "review" || params.has("review"));
      const next = inReviewWorkspace
        ? "all"
        : readUrlEnumParam(params, "filter", DELIVERY_FILTERS, "all");
      setFilter(next);
      if (!inReviewWorkspace && params.has("filter") && next === "all") {
        syncUrlViewParams({ filter: null }, "deliveries");
      }
    };
    queueMicrotask(restoreFilter);
    window.addEventListener("popstate", restoreFilter);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreFilter);
    };
  }, [canReadReview, mode]);
  const [query, setQuery] = useState("");
  const selectFilter = useCallback((next: DeliveryFilter | "review") => {
    if (next === "review") {
      selectMode("review");
      return;
    }
    if (mode === "review") selectMode("deliveries");
    setFilter(next);
    syncUrlViewParams({ filter: next === "all" ? null : next }, "deliveries");
  }, [mode, selectMode]);
  const [olderRows,setOlderRows]=useState<RecordRow[]>([]);
  const [loadingOlder,setLoadingOlder]=useState(false);
  const [olderError,setOlderError]=useState<string|null>(null);
  const [olderPageAvailable,setOlderPageAvailable]=useState(true);
  const loadOlderRef=useRef<HTMLButtonElement>(null);
  const focusAfterLoadOlder=useRef<string|null|undefined>(undefined);
  const deliveriesPanelRef=useRef<HTMLElement>(null);
  const olderFence = useRef(createAbortableRequestFence());
  useEffect(() => {
    const fence = olderFence.current;
    return () => fence.invalidate();
  }, []);
  const rows = useMemo(() => {
    if (!olderRows.length) return pageRows;
    const currentIds = new Set(pageRows.map((current) => String(current.id)));
    return [...pageRows, ...olderRows.filter((row) => !currentIds.has(String(row.id)))];
  }, [olderRows, pageRows]);
  const canLoadOlder=olderRows.length?olderPageAvailable:pageRows.length===DELIVERY_PAGE_SIZE;
  useLayoutEffect(()=>{
    if(canLoadOlder||focusAfterLoadOlder.current===undefined)return;
    const firstId=focusAfterLoadOlder.current;
    focusAfterLoadOlder.current=undefined;
    const rowAction=firstId?deliveriesPanelRef.current?.querySelector<HTMLElement>(`[data-delivery-action="${CSS.escape(firstId)}"]`):null;
    focusResult(rowAction??deliveriesPanelRef.current?.querySelector<HTMLElement>(".table-scroll")??null);
  },[canLoadOlder]);
  const loadOlder=async()=>{
    const cursor=rows.at(-1)?.id;if(!cursor||loadingOlder)return;
    const request = olderFence.current.begin();
    setLoadingOlder(true);setOlderError(null);
    try{
      const response=await fetch(`/api/deliveries?limit=${DELIVERY_PAGE_SIZE}&before=${encodeURIComponent(String(cursor))}`,{cache:"no-store",signal:request.signal});
      if(!request.isCurrent())return;
      if(!response.ok)throw operatorLocalFailure(await apiError(response));
      const next=await response.json() as RecordRow[];
      if(!request.isCurrent())return;
      const hasMore=next.length===DELIVERY_PAGE_SIZE;
      if(!hasMore&&document.activeElement===loadOlderRef.current){focusAfterLoadOlder.current=next[0]?.id?String(next[0].id):null}
      setOlderRows(current=>{
        const existing = new Set(current.map((item) => String(item.id)));
        return [...current,...next.filter(row=>!existing.has(String(row.id)))];
      });
      setOlderPageAvailable(hasMore);
    }
    catch(problem){if(request.isCurrent()&&!isAbortError(problem))setOlderError(operatorFailureMessage(problem, t("tenant.deliveries.errors.loadOlder")))}
    finally{if(request.isCurrent())setLoadingOlder(false)}
  };
  const reviewPages = useListPaging<RecordRow & { id: string }>("/api/reviews", t("tenant.deliveries.errors.reviewQueue"));
  const { read: readReviews, replace: replaceReviews, pending: reviewsPending, clear: clearReviews } = reviewPages;
  const [reviewLoaded,setReviewLoaded]=useState(false);
  const reviews = reviewLoaded ? reviewPages.items : null;
  const [reviewLoading,setReviewLoading]=useState(false);
  const [reviewError,setReviewError]=useState<string|null>(null);
  const reviewLoadFence=useRef(createLatestRequestFence());
  const reviewDenied = useCallback((error: unknown) => {
    reviewLoadFence.current.invalidate();
    clearReviews();
    if (reviewsDenied) reviewsDenied();
    else reviewsLoaded([]);
    setReviewLoading(false);
    setReviewError(operatorFailureMessage(error, t("tenant.deliveries.errors.reviewQueue")));
  }, [clearReviews, reviewsDenied, reviewsLoaded, setReviewLoading, t]);
  const loadReviews = useCallback(async (signal?: AbortSignal) => {
    if (reviewsPending()) return;
    const request = reviewLoadFence.current.begin();
    const isCurrent = () => !signal?.aborted && reviewLoadFence.current.isCurrent(request);
    setReviewLoading(true);
    setReviewError(null);
    try {
      const page = await readReviews(signal);
      if (!isCurrent()) return;
      replaceReviews(page);
      setReviewLoaded(true);
      reviewsLoaded(page.items);
    } catch (error) {
      if (!isCurrent() || isAbortError(error)) return;
      if (listAccessDenied(error)) reviewDenied(error);
      else setReviewError(operatorFailureMessage(error, t("tenant.deliveries.errors.reviewQueue")));
    } finally {
      if (isCurrent()) setReviewLoading(false);
    }
  }, [readReviews, replaceReviews, reviewsPending, reviewDenied, reviewsLoaded, setReviewLoading, t]);
  useEffect(()=>{if(mode!=="review"||!canReadReview||reviewLoaded)return;const fence=reviewLoadFence.current;const controller=new AbortController();const timer=window.setTimeout(()=>void loadReviews(controller.signal),0);return()=>{controller.abort();window.clearTimeout(timer);fence.invalidate()}},[mode,canReadReview,reviewLoaded,loadReviews]);
  useVisibleRefresh((signal) => loadReviews(signal), mode === "review" && canReadReview && selectedReviewId === null);
  const connectionNameMap = useMemo(() => {
    const map = new Map<string, string>();
    if (!connections) return map;
    for (const item of connections) {
      if (item.id && typeof item.name === "string") map.set(String(item.id), item.name);
    }
    return map;
  }, [connections]);
  const connectionName = useCallback(
    (row: RecordRow) => (row.connection_id ? connectionNameMap.get(String(row.connection_id)) ?? null : null),
    [connectionNameMap],
  );
  const debouncedQuery = useDebouncedValue(query, 120);
  const deferredQuery = useDeferredValue(debouncedQuery);
  const needle = deferredQuery.trim().replace(/^#/u, "").toLocaleLowerCase(locale);
  const filtered = useMemo(
    () =>
      rows.filter(
        (row) =>
          inFilter(row, filter) &&
          (!needle ||
            [deliveryDestination(row, t), row.ticket_number, connectionName(row)].some((value) =>
              String(value ?? "").toLocaleLowerCase(locale).includes(needle),
            )),
      ),
    [connectionName, filter, locale, needle, rows, t],
  );
  const failedCount = useMemo(() => rows.filter((row) => inFilter(row, "failed")).length, [rows]);
  const handleRetry = useCallback(
    (id: string, _unknown: boolean, revision: string) => retry(id, false, revision),
    [retry],
  );
  const handleReviewUnknown = useCallback((id: string | null) => selectReview(id), [selectReview]);
  const count = (value: number) => value ? formatNumber(value, locale) : undefined;
  // A failed first load has no count to show; a failed refresh keeps the last confirmed one.
  const reviewCount = reviewError && !reviews?.length ? 0 : openReviewCount ?? reviews?.filter(item => item.state === "OPEN").length ?? 0;
  return (<>
    <div className={styles.controls}>
      {mode==="deliveries"?<Toolbar query={query} setQuery={setQuery} placeholder={t("activity.searchPlaceholder")}/>:null}
      <Segmented
        label={t("tenant.deliveries.filterLabel")}
        onChange={selectFilter}
        value={mode === "review" ? "review" : filter}
        options={[
          { value: "all", label: t("tenant.deliveries.filters.all") },
          { value: "failed", label: t("tenant.deliveries.filters.needsAttention"), count: count(failedCount) },
          ...(canReadReview ? [{ value: "review" as const, label: t("tenant.deliveries.operatorReview"), count: count(reviewCount) }] : []),
          { value: "queued", label: t("tenant.deliveries.filters.queued") },
          { value: "delivered", label: t("tenant.deliveries.filters.delivered") },
        ]}
      />
    </div>
    <section ref={deliveriesPanelRef} className="panel table-panel">
      {mode==="deliveries"?<div>
      {filtered.length ? <DeliveryTable
        rows={filtered}
        inspect={canInspect ? selectDelivery : undefined}
        openCase={openCase}
        connectionName={connections ? connectionName : undefined}
        canReadContent={canReadContent}
        mutationHeaders={mutationHeaders}
        reviewUnknown={canReadReview ? handleReviewUnknown : undefined}
        retryPending={retryPending}
        retry={canRetry ? handleRetry : undefined}
      /> : <Empty
        title={t(rows.length ? "tenant.deliveries.empty.filteredTitle" : "tenant.deliveries.empty.title")}
        body={rows.length ? "" : t("tenant.deliveries.empty.body")}
      />}
      {canLoadOlder?<div className="audit-pagination"><button ref={loadOlderRef} type="button" className="button secondary" {...busyButton(loadingOlder)} onClick={()=>void loadOlder()}>{t(loadingOlder?"tenant.deliveries.loadingOlder":"tenant.deliveries.loadOlder")}</button></div>:null}
      {olderError?<p className="audit-load-error" role="alert">{olderError}</p>:null}
      {!canInspect ? <div className="demo-table-note" role="note"><span aria-hidden="true">i</span><p><b>{t("tenant.deliveries.preview.title")}</b><small>{t("tenant.deliveries.preview.body")}</small></p></div> : null}
      </div>:<div>
        <ReviewQueue rows={reviews} loading={reviewLoading} error={reviewError} reload={loadReviews} open={selectReview}/>
        <ListPagingControl {...reviewPages} onLoad={() => void reviewPages.loadMore(() => {
          reviewLoadFence.current.invalidate();
          setReviewLoading(false);
        }, reviewDenied)} />
      </div>}
    </section>
    {selectedDeliveryId?<DeliveryDetailDrawer key={selectedDeliveryId} id={selectedDeliveryId} close={()=>selectDelivery(null)} canRetry={canRetry} mutationHeaders={mutationHeaders} connectionName={connectionName} openCase={openCase} retry={retry} retryPending={retryPending} check={canReadReview?selectReview:undefined}/>:null}
    {selectedReviewId?<ReviewDetailDrawer key={selectedReviewId} id={selectedReviewId} close={()=>selectReview(null)} canReview={canReview} showDiagnostics={showDiagnostics} mutationHeaders={mutationHeaders} changed={loadReviews}/>:null}
  </>);
}

const ReviewRow = memo(function ReviewRow({
  item,
  ariaRowIndex,
  open,
}: {
  item: RecordRow;
  ariaRowIndex?: number;
  open: (id: string) => void;
}) {
  const { t } = useI18n();
  const id = String(item.id);
  return (
    <tr aria-rowindex={ariaRowIndex}>
      <td><b>{reviewReason(item,t)}</b><small>{reviewSummary(item,t)}</small></td>
      <td><b><bdi>{String(item.group_name ?? item.connection_name ?? t("tenant.deliveries.review.workspace"))}</bdi></b></td>
      <td><RelativeTime value={item.created_at} /></td>
      <td><Status value={reviewState(item.state)} /></td>
      <td><button className="button small secondary" onClick={() => open(id)}>{t("tenant.deliveries.review.review")}</button></td>
    </tr>
  );
});

function ReviewQueue({rows,loading,error,reload,open}:{rows:RecordRow[]|null;loading:boolean;error:string|null;reload:()=>Promise<void>;open:(id:string)=>void}){
  const { t } = useI18n();
  const items = rows ?? [];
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
    count: items.length,
    rowHeight: 64,
    mobileRowHeight: 140,
    overscan: 8,
  });
  if(loading&&rows===null)return <div className="review-loading" role="status" aria-live="polite"><span/><span/><span/><b>{t("tenant.deliveries.review.loading")}</b></div>;
  if(error&&rows===null)return <div className="connection-detail-error review-load-error" role="alert"><span>!</span><div><b>{t("tenant.deliveries.review.unavailable")}</b><p>{error}</p><button className="button small" onClick={()=>void reload()}>{t("tenant.deliveries.actions.retry")}</button></div></div>;
  const visibleItems = virtualized ? items.slice(startIndex, endIndex) : items;
  return <>
    {error?<div className="review-inline-error" role="alert"><span>{t("tenant.data.refreshFailed")}</span><button className="text-button" onClick={()=>void reload()}>{t("tenant.deliveries.actions.retry")}</button></div>:null}
    {items.length?<WideTable><table ref={bindContainer} className={`stacked-table review-table ${styles.queue}`} aria-rowcount={ariaRowCount}><thead><tr aria-rowindex={virtualized ? 1 : undefined}><th>{t("tenant.deliveries.review.reason")}</th><th>{t("tenant.deliveries.review.context")}</th><th>{t("tenant.deliveries.review.created")}</th><th>{t("tenant.deliveries.table.status")}</th><th><span className="sr-only">{t("tenant.deliveries.review.action")}</span></th></tr></thead><tbody>{topHeight > 0 ? <tr aria-hidden="true" data-table-window-spacer="top" style={spacerRowStyle(topHeight)}><td colSpan={5} style={spacerCellStyle(topHeight)} /></tr> : null}{visibleItems.map((item, offset)=><ReviewRow key={String(item.id)} item={item} ariaRowIndex={rowIndex(startIndex + offset)} open={open} />)}{bottomHeight > 0 ? <tr aria-hidden="true" data-table-window-spacer="bottom" style={spacerRowStyle(bottomHeight)}><td colSpan={5} style={spacerCellStyle(bottomHeight)} /></tr> : null}</tbody></table></WideTable>:error?null:<Empty title={t("tenant.deliveries.review.emptyTitle")} body=""/>}
  </>;
}

function DeliveryStopRetry({detail,mutationHeaders,changed,busy}:{detail:RecordRow;mutationHeaders:Record<string,string>;changed:()=>Promise<void>;busy:(value:boolean)=>void}){
  const {t}=useI18n();
  const [confirmation,setConfirmation]=useState<{key:string;revision:string}|null>(null);
  const [pending,setPending]=useState(false);const[error,setError]=useState<string|null>(null);
  const inFlight=useRef(false);
  const confirmStopRef=useRef<HTMLButtonElement>(null);
  const stoppedRef=useRef<HTMLParagraphElement>(null);
  const focusStopped=useRef(false);
  useLayoutEffect(()=>{if(detail.retry_stopped&&focusStopped.current){focusStopped.current=false;focusResult(stoppedRef.current)}},[detail.retry_stopped]);
  const stop=async()=>{
    if(!confirmation||inFlight.current)return;
    focusStopped.current=document.activeElement===confirmStopRef.current;
    inFlight.current=true;setPending(true);busy(true);setError(null);
    try{
      const response=await fetch(`/api/deliveries/${encodeURIComponent(String(detail.id))}/stop-retrying`,{method:"POST",headers:{...mutationHeaders,"idempotency-key":confirmation.key},body:JSON.stringify({expectedRevision:confirmation.revision,confirmation:"STOP"})});
      if(!response.ok)throw operatorLocalFailure(await apiError(response));
      setConfirmation(null);await changed();
    }catch(problem){focusStopped.current=false;setError(operatorFailureMessage(problem, t("tenant.deliveries.errors.reviewAction")))}
    finally{inFlight.current=false;setPending(false);busy(false)}
  };
  if(detail.retry_stopped)return <p ref={stoppedRef} tabIndex={-1} className={styles.stopped}>{t("tenant.deliveries.stopRetry.stopped")}</p>;
  if(detail.state!=="FAILED_TERMINAL"||!detail.manual_retry_allowed||detail.outcome_review_id||typeof detail.revision!=="string")return null;
  return <>
    {error?<p className={styles.actionError} role="alert">{error}</p>:null}
    {confirmation?<InlineConfirmation busy={pending} className={`review-discard-confirm ${styles.confirm}`} aria-label={t("tenant.deliveries.stopRetry.title")} cancel={()=>setConfirmation(null)}>
      <p>{t("tenant.deliveries.stopRetry.warning")}</p><div>
        <button type="button" className="button secondary" data-inline-confirm-initial-focus disabled={pending} onClick={()=>setConfirmation(null)}>{t("tenant.deliveries.actions.cancel")}</button>
        <button ref={confirmStopRef} type="button" className="button connection-detail-danger-button" {...busyButton(pending)} onClick={()=>void stop()}>{t(pending?"tenant.deliveries.stopRetry.pending":"tenant.deliveries.stopRetry.title")}</button>
      </div>
    </InlineConfirmation>:<button type="button" className="button secondary" onClick={()=>{setError(null);setConfirmation({key:crypto.randomUUID(),revision:String(detail.revision)})}}>{t("tenant.deliveries.stopRetry.title")}</button>}
  </>;
}

const bannerStates = new Set(["FAILED_RETRYABLE", "FAILED_TERMINAL", "OUTCOME_UNKNOWN"]);
const deliveryBanner = (state: unknown) =>
  state === "OUTCOME_UNKNOWN" ? "activity.banner.notConfirmed"
    : state === "FAILED_RETRYABLE" ? "activity.banner.retrying"
      : messageStatusView(state).hue === "coral" ? "activity.banner.notSent"
        : "activity.banner.waiting";

function DeliveryDetailDrawer({id,close,canRetry=false,mutationHeaders={},connectionName,openCase,retry,retryPending,check}:{id:string;close:()=>void;canRetry?:boolean;mutationHeaders?:Record<string,string>;connectionName:(row:RecordRow)=>string|null;openCase?:(ticket:string)=>void;retry:(id:string,confirmOutcomeUnknown?:boolean,revision?:string)=>void;retryPending:(id:string)=>boolean;check?:(id:string|null)=>void}){
  const {locale,t}=useI18n();
  const [detail,setDetail]=useState<(RecordRow&{receipts?:RecordRow[];delivery_attempts?:RecordRow[]})|null>(null);
  const [loading,setLoading]=useState(true);const[error,setError]=useState<string|null>(null);
  const [notFound,setNotFound]=useState(false);
  const [mutationPending,setMutationPending]=useState(false);
  const loadFence=useRef(createLatestRequestFence());
  const load = useCallback(async (background = false, signal?: AbortSignal) => {
    const request = loadFence.current.begin();
    const isCurrent = () => !signal?.aborted && loadFence.current.isCurrent(request);
    if (!background) setLoading(true);
    try {
      const response = await fetch(`/api/deliveries/${encodeURIComponent(id)}`, { cache: "no-store", signal });
      if (!isCurrent()) return;
      if (response.status === 404) {
        setDetail(null);
        setError(null);
        setNotFound(true);
        return;
      }
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const value = await response.json() as RecordRow & { receipts?: RecordRow[]; delivery_attempts?: RecordRow[] };
      if (!isCurrent()) return;
      setDetail(value);
      setError(null);
    } catch (problem) {
      if (isCurrent() && !isAbortError(problem) && !background) setError(operatorFailureMessage(problem, t("tenant.deliveries.errors.details")));
    } finally {
      if (!background && isCurrent()) setLoading(false);
    }
  }, [id, t]);
  useEffect(()=>{const fence=loadFence.current;const controller=new AbortController();const timer=window.setTimeout(()=>void load(false,controller.signal),0);return()=>{controller.abort();window.clearTimeout(timer);fence.invalidate()}},[load]);
  useVisibleRefresh(signal=>load(true,signal),!loading&&!notFound);
  const ticketNumber=typeof detail?.ticket_number==="string"&&detail.ticket_number?detail.ticket_number:null;
  const reviewId=safeNavigationTarget(typeof detail?.outcome_review_id==="string"?detail.outcome_review_id:null,"review");
  const canTryAgain=Boolean(detail)&&canRetry&&!detail?.retry_stopped&&(detail?.state==="FAILED_RETRYABLE"||(detail?.state==="FAILED_TERMINAL"&&detail.manual_retry_allowed===true));
  const showBanner=Boolean(detail)&&(Boolean(detail?.safe_error||detail?.hold_reason||detail?.retry_stopped||detail?.ordering_predecessor_id)||bannerStates.has(String(detail?.state)));
  const ordering=detail?.hold_reason==="WAITING_FOR_EARLIER_DELIVERY";
return <RecordPage close={mutationPending?()=>{}:close} returnFocus={()=>document.querySelector<HTMLElement>(`[data-delivery-action="${CSS.escape(id)}"]`)} aria-labelledby="delivery-detail-title"><RecordSheet><RecordHead back={t("shell.view.deliveries")} disabled={mutationPending} onBack={close} title={<h2 id="delivery-detail-title">{t("tenant.deliveries.detail.title")}</h2>}/>
    {notFound?<DetailNotFound title={t("tenant.deliveries.detail.notFoundTitle")} body={t("tenant.deliveries.detail.notFoundBody")} backLabel={t("tenant.deliveries.detail.back")} close={close}/>:loading?<div className="review-loading" role="status"><span/><span/><b>{t("tenant.deliveries.detail.loading")}</b></div>:error?<div className="connection-detail-error" role="alert"><span>!</span><div><b>{t("tenant.deliveries.detail.unavailable")}</b><p>{error}</p><button className="button small" onClick={()=>void load()}>{t("tenant.deliveries.actions.retry")}</button></div></div>:detail?<ScrollRegion className={`operational-drawer-body ${styles.record}`} aria-labelledby="delivery-detail-title">
      {showBanner?<section className={styles.banner} data-hue={messageStatusView(detail.state).hue} aria-labelledby="delivery-banner-title">
        <MarketingIcon name={messageStatusView(detail.state).icon}/>
        <div className={styles.bannerText}><h3 id="delivery-banner-title">{t(deliveryBanner(detail.state))}</h3>
          {detail.safe_error||bannerStates.has(String(detail.state))?<p>{t(deliveryFailureGuidance(detail)??(deliveryRetriesAutomatically(detail.state)?"tenant.deliveries.automaticRetry":"tenant.errors.deliveryReview"))}</p>:detail.hold_reason?<p>{deliveryHoldReason(detail,t)}</p>:null}
          {!canRetry&&detail.retry_stopped?<p className={styles.stopped}>{t("tenant.deliveries.stopRetry.stopped")}</p>:null}
        </div>
        <div className={styles.bannerActions}>
          {detail.ordering_predecessor_id?<a className="button secondary" href={`/app?view=deliveries&delivery=${encodeURIComponent(String(detail.ordering_predecessor_id))}`}>{t("tenant.deliveries.hold.inspectEarlier")}</a>:null}
          {canRetry?<DeliveryStopRetry detail={detail} mutationHeaders={mutationHeaders} changed={async()=>{setDetail(current=>current?{...current,manual_retry_allowed:false,retry_stopped:true}:current);await load(true)}} busy={setMutationPending}/>:null}
          {canTryAgain?<button type="button" className="button primary" disabled={mutationPending&&!retryPending(id)} {...busyButton(retryPending(id))} onClick={()=>{retry(id,false,String(detail.revision??detail.updated_at));close()}}>{t(retryPending(id)?"tenant.deliveries.actions.retrying":"tenant.deliveries.actions.retry")}</button>:null}
          {detail.state==="OUTCOME_UNKNOWN"&&check?<button className="button primary" onClick={()=>check(reviewId)}>{t("tenant.deliveries.actions.reviewOutcome")}</button>:null}
        </div>
      </section>:null}
      <section className={styles.section}><h3>{t("activity.timeline.title")}</h3><MessageTimeline createdAt={detail.created_at} attempts={detail.delivery_attempts??[]} receipts={detail.receipts??[]}/></section>
      <section className={`${styles.section} ${styles.side}`}><h3>{t("tenant.deliveries.detail.currentState")}</h3><dl className={`connection-detail-facts ${styles.facts}`}><div><dt>{t("tenant.deliveries.table.status")}</dt><dd><MessageStatus state={detail.state}/></dd></div><div><dt>{t("tenant.deliveries.table.group")}</dt><dd><bdi>{deliveryDestination(detail,t)}</bdi></dd></div>{connectionName(detail)?<div><dt>{t("activity.from")}</dt><dd><bdi>{connectionName(detail)}</bdi></dd></div>:null}<div><dt>{t("tenant.deliveries.detail.channel")}</dt><dd>{t("inbox.channel.whatsapp")}</dd></div><div><dt>{t("tenant.deliveries.table.case")}</dt><dd>{ticketNumber?openCase?<button className="ticket" onClick={()=>openCase(ticketNumber)} aria-label={t("tenant.deliveries.table.openCase",{reference:ticketNumber})}><bdi>{ticketNumber}</bdi></button>:<bdi>{ticketNumber}</bdi>:t("tenant.deliveries.table.noCase")}</dd></div><div><dt>{t("tenant.deliveries.detail.attempts")}</dt><dd>{formatNumber(Number(detail.attempts),locale)}</dd></div>{detail.hold_reason?<><div><dt>{t("tenant.deliveries.hold.reasonLabel")}</dt><dd>{deliveryHoldReason(detail,t)}</dd></div>{detail.available_at&&!ordering?<div><dt>{t("tenant.deliveries.hold.nextAttempt")}</dt><dd><RelativeTime value={detail.available_at}/></dd></div>:null}{detail.hold_expires_at&&!ordering?<div><dt>{t("tenant.deliveries.hold.expires")}</dt><dd><RelativeTime value={detail.hold_expires_at}/></dd></div>:null}</>:null}</dl></section>
    </ScrollRegion>:null}
  </RecordSheet></RecordPage>;
}

function ReviewDetailDrawer({id,close,canReview,showDiagnostics,mutationHeaders,changed}:{id:string;close:()=>void;canReview:boolean;showDiagnostics:boolean;mutationHeaders:Record<string,string>;changed:()=>Promise<void>}){
  const { locale, t } = useI18n();
  const [detail,setDetail]=useState<RecordRow|null>(null);const[loading,setLoading]=useState(true);const[error,setError]=useState<string|null>(null);const[actionError,setActionError]=useState<string|null>(null);const[pending,setPending]=useState(false);const[resolutionCode,setResolutionCode]=useState("REVIEWED_NO_ACTION");const[ruleId,setRuleId]=useState("");const[reference,setReference]=useState("");const[reprocessErrors,setReprocessErrors]=useState<{rule?:string;reference?:string}>({});const[confirmDiscard,setConfirmDiscard]=useState(false);const[confirmActionRetry,setConfirmActionRetry]=useState(false);const[actionRetryConfirmation,setActionRetryConfirmation]=useState("");const actionRetryInput=useRef<HTMLInputElement>(null);const actionRetryTrigger=useRef<HTMLButtonElement>(null);
  const [confirmCompleted,setConfirmCompleted]=useState(false);
  const actionInFlight=useRef(false);
  const actionAttempt=useRef<{fingerprint:string;key:string}|null>(null);
  const loadFence=useRef(createLatestRequestFence());
  const load=useCallback(async(signal?:AbortSignal)=>{const request=loadFence.current.begin();const isCurrent=()=>!signal?.aborted&&loadFence.current.isCurrent(request);setLoading(true);setError(null);try{const response=await fetch(`/api/reviews/${encodeURIComponent(id)}`,{cache:"no-store",signal});if([400,403,404].includes(response.status))throw operatorLocalFailure(t("tenant.deliveries.review.itemUnavailable"));if(!response.ok)throw operatorLocalFailure(await apiError(response));const value=await response.json() as RecordRow;if(!isCurrent())return;setDetail(value);const options=Array.isArray(value.rule_options)?value.rule_options as RecordRow[]:[];setRuleId(String(options[0]?.id??""))}catch(problem){if(isCurrent()&&!isAbortError(problem))setError(operatorFailureMessage(problem, t("tenant.deliveries.errors.reviewDetails")))}finally{if(isCurrent())setLoading(false)}},[id,t]);
  useEffect(()=>{const fence=loadFence.current;const controller=new AbortController();const timer=window.setTimeout(()=>void load(controller.signal),0);return()=>{controller.abort();window.clearTimeout(timer);fence.invalidate()}},[load]);
  const act=async(action:"resolve"|"discard"|"reprocess",options:{resolutionCode?:string;confirmation?:string}={})=>{if(!detail||actionInFlight.current)return;actionInFlight.current=true;setPending(true);setActionError(null);try{const body:Record<string,unknown>={expectedVersion:Number(detail.version)};if(action==="resolve"){body.resolutionCode=options.resolutionCode??resolutionCode;if(options.confirmation)body.confirmation=options.confirmation}if(action==="reprocess"){body.ruleId=ruleId;body.normalizedReference=reference.trim()}const fingerprint=JSON.stringify([id,action,body]);if(actionAttempt.current?.fingerprint!==fingerprint)actionAttempt.current={fingerprint,key:crypto.randomUUID()};const response=await fetch(`/api/reviews/${encodeURIComponent(id)}/${action}`,{method:"POST",headers:{...mutationHeaders,"idempotency-key":actionAttempt.current.key},body:JSON.stringify(body)});if(!response.ok)throw operatorLocalFailure(await apiError(response));await changed();close()}catch(problem){setActionError(operatorFailureMessage(problem, t("common.errors.network")))}finally{actionInFlight.current=false;setPending(false)}};
  const referenceErrorText=(value:string)=>{const problem=reviewReferenceProblem(value);if(!problem)return undefined;if(problem==="long")return t("tenant.deliveries.review.referenceTooLong",{max:formatNumber(REVIEW_REFERENCE_MAX_LENGTH,locale)});if(problem==="control")return t("common.forms.controlCharacters");return t("tenant.deliveries.review.referenceRequired")};
  const submitReprocess=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();if(!canReview||pending)return;const next:{rule?:string;reference?:string}={};if(!ruleId)next.rule=t("tenant.deliveries.review.ruleRequired");const refError=referenceErrorText(reference);if(refError)next.reference=refError;if(next.rule||next.reference){const form=event.currentTarget;flushSync(()=>setReprocessErrors(next));focusFirstInvalidField(form);return}setReprocessErrors({});void act("reprocess")};
  const metadata=visibleReviewMetadata(detail?.safe_metadata,showDiagnostics,detail?.state);const ruleOptions=Array.isArray(detail?.rule_options)?detail.rule_options as RecordRow[]:[];
  const groupActionUnknown=detail?.reason_code==="GROUP_ACTION_OUTCOME_UNKNOWN"&&Boolean(detail.group_action_execution_id);
  const [confirmNoFurther,setConfirmNoFurther]=useState(false);
  const deliveryOutcomeUnknown=detail?.reason_code==="PROVIDER_OUTCOME_UNKNOWN"&&Boolean(detail.delivery_id);
  return <RecordPage close={pending ? () => {} : close} aria-labelledby="review-detail-title"><RecordSheet><RecordHead back={t("shell.view.deliveries")} disabled={pending} onBack={close} title={<h2 id="review-detail-title">{detail?reviewReason(detail,t):t("tenant.deliveries.review.item")}</h2>}/>
    {loading?<div className="review-loading" role="status"><span/><span/><b>{t("tenant.deliveries.review.loadingEvidence")}</b></div>:error?<div className="connection-detail-error" role="alert"><span>!</span><div><b>{t("tenant.deliveries.review.itemUnavailable")}</b><p>{error}</p><button className="button small" onClick={()=>void load()}>{t("tenant.deliveries.actions.retry")}</button></div></div>:detail?<ScrollRegion className={`operational-drawer-body ${styles.record}`} aria-labelledby="review-detail-title">
      {!canReview?<div className="group-config-readonly"><span>i</span><p><b>{t("tenant.deliveries.review.readOnly")}</b>{t("tenant.deliveries.review.readOnlyBody")}</p></div>:null}
      {actionError?<div className="connection-detail-alert connection-detail-alert-danger" role="alert"><span>!</span><div><b>{t("tenant.deliveries.review.actionUnconfirmed")}</b><p>{actionError}</p>{requiresPrivilegedReauthentication(actionError)?<a className="button small secondary" href={privilegedStepUpHref(`/app?view=deliveries&workspace=review&review=${encodeURIComponent(id)}`)}>{t("tenant.deliveries.actions.reauthenticate")}</a>:null}</div></div>:null}
      <section className={`connection-detail-section ${styles.reviewSection}`}><div className="connection-detail-section-head"><div><h3>{t("tenant.deliveries.review.safeEvidence")}</h3><p>{reviewSummary(detail,t)}</p></div><Status value={reviewState(detail.state)}/></div><dl className="review-evidence"><div><dt>{t("tenant.deliveries.review.source")}</dt><dd>{reviewSource(detail.source_kind,t)}</dd></div><div><dt>{t("tenant.deliveries.review.context")}</dt><dd><bdi>{String(detail.group_name??detail.connection_name??t("tenant.deliveries.review.workspace"))}</bdi></dd></div><div><dt>{t("tenant.deliveries.review.created")}</dt><dd><RelativeTime value={detail.created_at} pastOnly/></dd></div><div><dt>{t("tenant.deliveries.detail.channel")}</dt><dd>{detail.provider?t(String(detail.provider).toLowerCase()==="meta"?"tenant.connections.officialWhatsApp":"tenant.connections.linkedDevice"):t("tenant.deliveries.review.methodUnavailable")}</dd></div>{metadata.map(([key,value])=><div key={key}><dt>{showDiagnostics?<bdi>{key}</bdi>:t(`tenant.deliveries.review.metadata.${key}`)}</dt><dd><bdi>{reviewMetadataValue(value,locale,t,showDiagnostics)}</bdi></dd></div>)}</dl>{typeof detail.delivery_id==="string"?<a className="button secondary" href={`/app?view=deliveries&delivery=${encodeURIComponent(detail.delivery_id)}`}>{t("tenant.deliveries.review.originalDelivery")}</a>:null}</section>
      {detail.source_kind==="INBOUND"&&detail.state==="OPEN"&&!groupActionUnknown?<section className={`connection-detail-section ${styles.reviewSection}`}><div className="connection-detail-section-head"><div><h3>{t("tenant.deliveries.review.reprocessTitle")}</h3><p>{t("tenant.deliveries.review.reprocessBody")}</p></div></div><form className="review-reprocess-form" noValidate onSubmit={submitReprocess}><label><span><span id="review-reprocess-rule-label">{t("tenant.deliveries.review.activeRule")}</span> <small aria-hidden="true">{t("common.forms.required")}</small></span><select required value={ruleId} disabled={!canReview||pending} aria-labelledby="review-reprocess-rule-label" aria-invalid={Boolean(reprocessErrors.rule)||undefined} aria-describedby={reprocessErrors.rule?"review-reprocess-rule-error":undefined} onChange={event=>{const next=event.target.value;setRuleId(next);if(reprocessErrors.rule&&next)setReprocessErrors(current=>({...current,rule:undefined}))}}><option value="">{t("tenant.deliveries.review.selectRule")}</option>{ruleOptions.map(rule=><option key={String(rule.id)} value={String(rule.id)}>{String(rule.name)}</option>)}</select>{reprocessErrors.rule?<small id="review-reprocess-rule-error" className="field-error">{reprocessErrors.rule}</small>:null}</label><label><span><span id="review-reprocess-reference-label">{t("tenant.deliveries.review.correctedReference")}</span> <small aria-hidden="true">{t("common.forms.required")}</small></span><input className="mono" required value={reference} disabled={!canReview||pending} aria-labelledby="review-reprocess-reference-label" aria-invalid={Boolean(reprocessErrors.reference)||undefined} aria-describedby={reprocessErrors.reference?"review-reprocess-reference-error":undefined} onChange={event=>{const next=event.target.value;setReference(next);if(reprocessErrors.reference&&!reviewReferenceProblem(next))setReprocessErrors(current=>({...current,reference:undefined}))}} placeholder={t("tenant.deliveries.review.referencePlaceholder")}/>{reprocessErrors.reference?<small id="review-reprocess-reference-error" className="field-error">{reprocessErrors.reference}</small>:null}</label><button type="submit" className="button primary" disabled={!canReview&&!pending} {...busyButton(pending)}>{t(pending?"tenant.deliveries.review.queuing":"tenant.deliveries.review.validateReprocess")}</button></form></section>:null}
      {detail.state==="OPEN"&&groupActionUnknown?<section className={`connection-detail-section ${styles.reviewSection}`}><div className="connection-detail-section-head"><div><h3>{t("tenant.deliveries.review.groupAction.title")}</h3><p>{t("tenant.deliveries.review.groupAction.body")}</p></div></div><div className="review-resolution review-action-recovery"><button className="button primary" disabled={!canReview||pending} onClick={()=>{setConfirmActionRetry(false);setConfirmCompleted(true)}}>{t(pending?"tenant.deliveries.review.groupAction.recording":"tenant.deliveries.review.groupAction.alreadyCompleted")}</button><button ref={actionRetryTrigger} className="button secondary" disabled={!canReview||pending} onClick={()=>{setConfirmCompleted(false);setActionRetryConfirmation("");setConfirmActionRetry(true);window.requestAnimationFrame(()=>actionRetryInput.current?.focus())}}>{t("tenant.deliveries.review.groupAction.retryEllipsis")}</button></div>{confirmActionRetry?<form className="review-discard-confirm review-action-retry-confirm" aria-label={t("tenant.deliveries.review.groupAction.retryLabel")} onSubmit={event=>{event.preventDefault();if(actionRetryConfirmation==="RETRY")void act("resolve",{resolutionCode:"ACTION_RETRY_REQUESTED",confirmation:actionRetryConfirmation})}}><label className="privacy-confirm-input" htmlFor="group-action-retry-confirmation"><span id="group-action-retry-help">{t("tenant.deliveries.review.groupAction.retryWarning")} {t("tenant.deliveries.review.groupAction.type")} <code dir="ltr">RETRY</code>.</span><input ref={actionRetryInput} id="group-action-retry-confirmation" dir="ltr" required pattern="RETRY" maxLength={5} autoComplete="off" spellCheck={false} aria-describedby="group-action-retry-help" value={actionRetryConfirmation} onChange={event=>setActionRetryConfirmation(event.target.value)}/></label><div><button type="button" className="button secondary" onClick={()=>{setConfirmActionRetry(false);window.requestAnimationFrame(()=>actionRetryTrigger.current?.focus())}}>{t("tenant.deliveries.actions.cancel")}</button><button type="submit" className="button connection-detail-danger-button" disabled={!pending&&actionRetryConfirmation!=="RETRY"} {...busyButton(pending)}>{t("tenant.deliveries.review.groupAction.confirmRetry")}</button></div></form>:null}</section>:null}
      {detail.state==="OPEN"&&deliveryOutcomeUnknown?<section className={`connection-detail-section ${styles.reviewSection}`}><div className="connection-detail-section-head"><div><h3>{t("tenant.deliveries.review.deliveryOutcome.title")}</h3><p>{t("tenant.deliveries.review.deliveryOutcome.body")}</p></div></div><div className="review-resolution review-action-recovery"><button className="button primary" disabled={!canReview||pending} onClick={()=>{setConfirmNoFurther(false);setConfirmActionRetry(false);setConfirmCompleted(true)}}>{t(pending?"tenant.deliveries.review.deliveryOutcome.recording":"tenant.deliveries.review.deliveryOutcome.sent")}</button><button ref={actionRetryTrigger} className="button secondary" disabled={!canReview||pending} onClick={()=>{setConfirmNoFurther(false);setConfirmCompleted(false);setActionRetryConfirmation("");setConfirmActionRetry(true);window.requestAnimationFrame(()=>actionRetryInput.current?.focus())}}>{t("tenant.deliveries.review.deliveryOutcome.retryEllipsis")}</button></div>{confirmActionRetry?<form className="review-discard-confirm review-action-retry-confirm" aria-label={t("tenant.deliveries.review.deliveryOutcome.retryLabel")} onSubmit={event=>{event.preventDefault();if(actionRetryConfirmation==="RETRY")void act("resolve",{resolutionCode:"DELIVERY_RETRY_REQUESTED",confirmation:actionRetryConfirmation})}}><label className="privacy-confirm-input" htmlFor="delivery-outcome-retry-confirmation"><span id="delivery-outcome-retry-help">{t("tenant.deliveries.review.deliveryOutcome.retryWarning")} {t("tenant.deliveries.review.groupAction.type")} <code dir="ltr">RETRY</code>.</span><input ref={actionRetryInput} id="delivery-outcome-retry-confirmation" dir="ltr" required pattern="RETRY" maxLength={5} autoComplete="off" spellCheck={false} aria-describedby="delivery-outcome-retry-help" value={actionRetryConfirmation} onChange={event=>setActionRetryConfirmation(event.target.value)}/></label><div><button type="button" className="button secondary" onClick={()=>{setConfirmActionRetry(false);window.requestAnimationFrame(()=>actionRetryTrigger.current?.focus())}}>{t("tenant.deliveries.actions.cancel")}</button><button type="submit" className="button connection-detail-danger-button" disabled={!pending&&actionRetryConfirmation!=="RETRY"} {...busyButton(pending)}>{t("tenant.deliveries.review.deliveryOutcome.confirmRetry")}</button></div></form>:null}</section>:null}
      {detail.state==="OPEN"&&deliveryOutcomeUnknown?<section className={`connection-detail-section ${styles.reviewSection}`}>
        {confirmNoFurther?<InlineConfirmation busy={pending} className={styles.stopConfirm} aria-labelledby="no-further-title" cancel={()=>setConfirmNoFurther(false)}>
          <h3 id="no-further-title">{t("tenant.deliveries.review.noFurther.title")}</h3><p>{t("tenant.deliveries.review.noFurther.body")}</p>
          <button type="button" className="button secondary" data-inline-confirm-initial-focus disabled={pending} onClick={()=>setConfirmNoFurther(false)}>{t("tenant.deliveries.actions.cancel")}</button>
          <button type="button" className="button connection-detail-danger-button" disabled={!canReview&&!pending} {...busyButton(pending)} onClick={()=>void act("resolve",{resolutionCode:"DELIVERY_NO_FURTHER_ATTEMPTS",confirmation:"STOP"})}>{t("tenant.deliveries.review.noFurther.confirm")}</button>
        </InlineConfirmation>:<button type="button" className="button secondary" disabled={!canReview||pending} onClick={()=>{setConfirmCompleted(false);setConfirmActionRetry(false);setConfirmNoFurther(true)}}>{t("tenant.deliveries.review.noFurther.title")}</button>}
      </section>:null}
      {confirmCompleted&&detail.state==="OPEN"&&(groupActionUnknown||deliveryOutcomeUnknown)?<InlineConfirmation busy={pending} className="review-discard-confirm" aria-labelledby="review-completion-title" cancel={()=>setConfirmCompleted(false)}>
        <div><h3 id="review-completion-title">{t(deliveryOutcomeUnknown?"tenant.deliveries.review.deliveryOutcome.confirmTitle":"tenant.deliveries.review.groupAction.confirmTitle")}</h3><p>{t(deliveryOutcomeUnknown?"tenant.deliveries.review.deliveryOutcome.confirmBody":"tenant.deliveries.review.groupAction.confirmBody")}</p></div>
        <div><button type="button" className="button secondary" data-inline-confirm-initial-focus disabled={pending} onClick={()=>setConfirmCompleted(false)}>{t("tenant.deliveries.actions.cancel")}</button><button type="button" className="button primary" {...busyButton(pending)} onClick={()=>void act("resolve",deliveryOutcomeUnknown?{resolutionCode:"DELIVERY_CONFIRMED_SENT",confirmation:"SENT"}:{resolutionCode:"ACTION_ALREADY_COMPLETED"})}>{t(pending?"tenant.deliveries.review.groupAction.recording":deliveryOutcomeUnknown?"tenant.deliveries.review.deliveryOutcome.sent":"tenant.deliveries.review.groupAction.alreadyCompleted")}</button></div>
      </InlineConfirmation>:null}
      {detail.state==="OPEN"&&!groupActionUnknown&&!deliveryOutcomeUnknown?<section className={`connection-detail-section ${styles.reviewSection}`}><div className="connection-detail-section-head"><div><h3>{t("tenant.deliveries.review.closeTitle")}</h3></div></div><div className="review-resolution"><label>{t("tenant.deliveries.review.resolution")}<select value={resolutionCode} disabled={!canReview||pending} onChange={event=>setResolutionCode(event.target.value)}><option value="REVIEWED_NO_ACTION">{t("tenant.deliveries.review.resolutionNoAction")}</option><option value="CONFIGURATION_CORRECTED">{t("tenant.deliveries.review.resolutionCorrected")}</option><option value="HANDLED_EXTERNALLY">{t("tenant.deliveries.review.resolutionExternal")}</option></select></label><button type="button" className="button" disabled={!canReview&&!pending} {...busyButton(pending)} onClick={()=>void act("resolve")}>{t("tenant.deliveries.review.resolve")}</button><button type="button" className="button connection-detail-danger-button" disabled={!canReview||pending} onClick={()=>setConfirmDiscard(true)}>{t("tenant.deliveries.review.discardEllipsis")}</button></div>{confirmDiscard?<InlineConfirmation busy={pending} className="review-discard-confirm" aria-label={t("tenant.deliveries.review.confirmDiscardLabel")} cancel={() => setConfirmDiscard(false)}><p>{t("tenant.deliveries.review.confirmDiscardBody")}</p><div><button type="button" className="button secondary" data-inline-confirm-initial-focus disabled={pending} onClick={()=>setConfirmDiscard(false)}>{t("tenant.deliveries.actions.cancel")}</button><button type="button" className="button connection-detail-danger-button" {...busyButton(pending)} onClick={()=>void act("discard")}>{t("tenant.deliveries.review.confirmDiscard")}</button></div></InlineConfirmation>:null}</section>:null}
    </ScrollRegion>:null}
  </RecordSheet></RecordPage>;
}
