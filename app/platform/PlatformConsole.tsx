"use client";

import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { connectionReferenceProblem } from "../../packages/core/src/operator-field-rules.ts";
import { formatCurrency, formatDateTime, formatDuration, formatInitials, formatNumber, formatRelativeTime } from "../../lib/i18n/format.ts";
import { pluralCategory } from "../../lib/i18n/translate.ts";
import { planName } from "../billing/presentation";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { NativeDateField, ScrollRegion } from "../tenant-ui";
import { LocaleSwitcher } from "../LocaleSwitcher";
import { MarketingIcon, type IconName } from "../MarketingIcon";
import { EmptyNote, IconTile, Tag } from "../design-system/kit";
import { busyButton } from "../design-system/primitives";
import { focusFirstInvalidField } from "../EditorForm";
import { focusResult, InlineConfirmation, ModalDialog } from "../ModalDialog";
import { useIncrementalWindow } from "../table-window";
import { useVisibleRefresh } from "../use-visible-refresh";
import { useShellTheme, type ThemeMode } from "../boundary-preferences.ts";
import { platformFailureCode, platformRequest } from "../../lib/platform-client";
import { Dialog, DialogActions, type DialogProps } from "./PlatformDialog";
import { supportReferenceFor } from "./support-reference.ts";
import { platformState } from "./platform-state.ts";
import { useWorkspaceClosing } from "./use-workspace-closing";
import type { PlatformPermission } from "../../packages/core/src/platform-permissions.ts";
import styles from "./PlatformConsole.module.css";
import type { PlatformHealth, PlatformOverview, PlatformSupportAccessRequest, PlatformSupportOverview, PlatformSupportQueue, TenantDeploymentOptions, TenantOperation, TenantOperationsPage, TenantUsage } from "./platform-types";

import { META_ROUTING_ROLES, type MetaRoutingOperatorDto, type MetaRoutingReviewBody, type MetaRoutingReviewResult, type MetaRoutingRole } from "../../lib/meta-routing-contract";
import { validMetaRoutingAssetId, validMetaRoutingReviewEvidence } from "../../lib/meta-routing-input";

// The console opens on the workspace list; every other place loads when it is opened.
const PlatformAudit = lazy(async () => ({ default: (await import("./PlatformAudit")).PlatformAudit }));
const MetaDeletionReview = lazy(async () => ({ default: (await import("./MetaDeletionReview")).MetaDeletionReview }));
const MetaTransitionOperator = lazy(async () => ({ default: (await import("./MetaTransitionOperator")).MetaTransitionOperator }));
const OwnerInvitation = lazy(async () => ({ default: (await import("./OwnerInvitation")).OwnerInvitation }));
const PlatformSettings = lazy(async () => ({ default: (await import("./PlatformSettings")).PlatformSettings }));
const ReleaseManagement = lazy(async () => ({ default: (await import("./ReleaseManagement")).ReleaseManagement }));
const PlatformMetaCosts = lazy(async () => ({ default: (await import("./MetaCostManagement")).PlatformMetaCosts }));
const OperatorRoles = lazy(async () => ({ default: (await import("./OperatorRoles")).OperatorRoles }));
const SendingStop = lazy(async () => ({ default: (await import("./SendingStop")).SendingStop }));
const PlatformBilling = lazy(async () => ({ default: (await import("./PlatformBilling")).PlatformBilling }));
const ClosingProgress = lazy(async () => ({ default: (await import("./WorkspaceClosing")).ClosingProgress }));
const CloseWorkspace = lazy(async () => ({ default: (await import("./WorkspaceClosing")).CloseWorkspace }));

type Operator = { subject: string; permissions: readonly PlatformPermission[]; displayName: string; email: string; authenticatedAt: number; expiresAt: number; csrfToken: string; recoveryScope: string };
type Modal =
  | { kind: "workspace" }
  | { kind: "meta-routing"; tenant: TenantOperation }
  | { kind: "meta-transition"; tenant: TenantOperation }
  | { kind: "support"; tenantId?: string }
  | { kind: "suspend"; tenant: TenantOperation }
  | { kind: "resume"; tenant: TenantOperation }
  | { kind: "worker"; worker: PlatformOverview["workers"][number] }
  | null;

const PLATFORM_PLACES = [
  { id: "tenants", icon: "box", label: "platform.navigation.tenants" },
  { id: "capacity", icon: "chart", label: "platform.navigation.capacity" },
  { id: "health", icon: "chart", label: "platform.states.health", needs: "support:manage" },
  { id: "support", icon: "support", label: "platform.navigation.support", needs: "support:request" },
  { id: "billing", icon: "money", label: "operatorBilling.title" },
  { id: "costs", icon: "chart", label: "operator.navigation.costs" },
  { id: "reviews", icon: "list", label: "operator.navigation.reviews", needs: "reviews:manage" },
  { id: "audit", icon: "clock", label: "operator.navigation.auditShort" },
  { id: "operators", icon: "people", label: "operator.navigation.operators", needs: "operators:manage" },
  { id: "settings", icon: "sliders", label: "operator.navigation.settings", needs: "settings:manage" },
  { id: "releases", icon: "bell", label: "operator.navigation.releases" },
] as const satisfies readonly { id: string; icon: IconName; label: string; needs?: PlatformPermission }[];
type PlatformPlace = typeof PLATFORM_PLACES[number]["id"];
/** The address names the place and, for workspaces, billing and costs, one workspace: `#tenants/<id>`. */
type PlatformView = { place: PlatformPlace; tenantId?: string };
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SETUP_STEPS = ["identity", "database", "search", "storage", "secrets", "zammad", "package", "oidc", "defaults", "health"] as const;
type SupportInspection = { request: PlatformSupportAccessRequest; overview?: PlatformSupportOverview; overviewUnavailable?: boolean; ending?: boolean };

function viewFromHash(hash: string): PlatformView {
  const [place, tenantId] = hash.replace(/^#/u, "").split("/");
  // The deletion list keeps the address it had before it moved under Reviews.
  if (place === "meta-deletion") return { place: "reviews" };
  const known = PLATFORM_PLACES.find(({ id }) => id === place)?.id ?? "tenants";
  return (known === "tenants" || known === "billing" || known === "costs") && tenantId && TENANT_ID.test(tenantId) ? { place: known, tenantId } : { place: known };
}

export function PlatformConsole({ initialOverview, initialTenants, operator, initialTheme }: {
  initialOverview: PlatformOverview;
  initialTenants: TenantOperationsPage;
  operator: Operator;
  initialTheme?: "dark" | "light";
}) {
  const { locale, direction, t } = useI18n();
  const renderedAt = useRelativeClock();
  const [overview, setOverview] = useState(initialOverview);
  const [tenants, setTenants] = useState(initialTenants);
  const [modal, setModal] = useState<Modal>(null);
  const [usage, setUsage] = useState<TenantUsage | null>(null);
  const [supportInspection, setSupportInspection] = useState<SupportInspection | null>(null);
  const [supportQueue, setSupportQueue] = useState<PlatformSupportQueue | null>(null);
  const [loadingSupportQueue, setLoadingSupportQueue] = useState(false);
  const [loadingSupport, setLoadingSupport] = useState<string>();
  const [loadingUsage, setLoadingUsage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const [ownerIdRequired, setOwnerIdRequired] = useState(false);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [loadingTenants, setLoadingTenants] = useState(false);
  const [tenantFailure, setTenantFailure] = useState(false);
  const { theme, chooseTheme } = useShellTheme("platform", initialTheme);
  const [requestedView, setView] = useState<PlatformView>({ place: "tenants" });
  // Releases and reviews load when first opened and then stay mounted.
  const [openedPlaces, setOpenedPlaces] = useState<ReadonlySet<PlatformPlace>>(new Set<PlatformPlace>());
  // Keeps an open workspace when the list filter no longer includes it.
  const [openedTenant, setOpenedTenant] = useState<TenantOperation>();
  const [costTenantId, setCostTenantId] = useState<string>();
  const can = useCallback(
    (permission: PlatformPermission) => operator.permissions.includes(permission),
    [operator.permissions],
  );
  const places = PLATFORM_PLACES.filter((place) => !("needs" in place) || can(place.needs));
  const view: PlatformView = places.some(({ id }) => id === requestedView.place) ? requestedView : { place: "tenants" };
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const operationKeys = useRef(new Map<string, string>());
  const filterInitialized = useRef(false);
  const filterRequest = useRef(0);
  const visibleTenants = tenants.items;
  const { limit: tenantsShown, hasMore: moreTenants, bindEnd: bindTenantsEnd } = useIncrementalWindow(visibleTenants.length);
  const showsNumbers = visibleTenants.some((tenant) => tenant.number_count !== undefined);
  const captureLag = overview.metering_capture ? number(overview.metering_capture.lag_seconds) : undefined;
  const captureState = captureLag === undefined ? "UNKNOWN" : captureLag === 0 ? "HEALTHY" : "STALE";
  const monthCost = monthCostSummary(overview.month_cost_summary, locale, t);
  const workspace = view.place === "tenants" && view.tenantId
    ? tenants.items.find((item) => item.tenant_id === view.tenantId) ?? (openedTenant?.tenant_id === view.tenantId ? openedTenant : undefined)
    : undefined;
  const closing = useWorkspaceClosing(operator, workspace?.tenant_id, refresh);
  // The operations overview is requester-only. Global rows carry their own ownership flag.
  const supportItems = supportQueue?.items ?? overview.support_requests.map((request) => ({ ...request, is_requester: true }));
  const referenceFor = supportReferenceFor(supportItems);
  const supportGroups = [
    { id: "open", items: supportItems.filter(({ state }) => state === "APPROVED") },
    { id: "waiting", items: supportItems.filter(({ state }) => state === "PENDING") },
    { id: "earlier", items: supportItems.filter(({ state }) => state !== "APPROVED" && state !== "PENDING") },
  ] as const;
  const title = view.place === "tenants" ? workspace?.name ?? t("platform.navigation.tenants") : t(PLACE_TITLES[view.place]);

  const sectionLoading = <p className={styles.count} role="status">{t("platform.loading")}</p>;
  const openTenant = useCallback((tenant: TenantOperation) => {
    setOpenedTenant(tenant);
    window.location.hash = `tenants/${tenant.tenant_id}`;
  }, []);

  useEffect(() => {
    const syncView = () => {
      const next = viewFromHash(window.location.hash);
      setView(next);
      setOpenedPlaces((current) => (current.has(next.place) ? current : new Set([...current, next.place])));
      if (next.place === "costs" && next.tenantId) setCostTenantId(next.tenantId);
    };
    const changeView = () => {
      syncView();
      moved.current = true;
      window.scrollTo(0, 0);
    };
    syncView();
    window.addEventListener("hashchange", changeView);
    return () => window.removeEventListener("hashchange", changeView);
  }, []);
  useEffect(() => {
    // Opening or leaving one workspace removes the control that had focus.
    if (moved.current && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
    moved.current = false;
    // On a phone the places scroll sideways, and the current one may be out of sight.
    document.querySelector('#platform-navigation a[aria-current]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [requestedView]);

  useLayoutEffect(() => {
    // On a phone the places sit under the title, which may take several lines.
    const header = heading.current?.parentElement;
    const shell = header?.closest<HTMLElement>("[data-console]");
    if (!header || !shell) return;
    const observer = new ResizeObserver(() => shell.style.setProperty("--console-title-height", `${header.offsetHeight}px`));
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  async function refresh(signal?: AbortSignal) {
    const pageCount = Math.max(1, Math.ceil(tenants.items.length / 50));
    const [nextOverview, nextTenants] = await Promise.all([
      platformRequest<PlatformOverview>(operator, "operations/overview", { signal }),
      loadTenantPages(operator, query, stateFilter, pageCount, signal),
    ]);
    let nextOpened = nextTenants.items.find((item) => item.tenant_id === workspace?.tenant_id);
    if (workspace && !nextOpened) {
      const matches = await loadTenantPages(operator, workspace.name, "", 1, signal);
      nextOpened = matches.items.find((item) => item.tenant_id === workspace.tenant_id);
    }
    setOverview(nextOverview);
    setTenants(nextTenants);
    setOpenedTenant(nextOpened);
  }
  useVisibleRefresh(async (signal) => {
    try { await refresh(signal); }
    catch { if (!signal?.aborted) setFeedback(t("platform.feedback.refreshFailed")); }
  }, !signingOut && !busy && modal === null);

  const loadSupportQueue = useCallback(
    async (cursor?: string, reset = false, signal?: AbortSignal) => {
      if (!can("support:manage")) return;
      setLoadingSupportQueue(true);
      try {
        const query = new URLSearchParams({ limit: "50" });
        if (cursor) query.set("cursor", cursor);
        const next = await platformRequest<PlatformSupportQueue>(
          operator,
          `support-access?${query}`,
          { signal },
        );
        setSupportQueue((current) =>
          reset || !current
            ? next
            : {
                ...next,
                items: [
                  ...current.items,
                  ...next.items.filter(
                    (item) => !current.items.some((row) => row.id === item.id),
                  ),
                ],
              },
        );
      } finally {
        if (!signal?.aborted) setLoadingSupportQueue(false);
      }
    },
    [can, operator],
  );
  useVisibleRefresh(async (signal) => {
    if (!supportInspection) return;
    try {
      await refreshSupportInspection(supportInspection.request, signal);
    } catch (failure) {
      if (signal?.aborted) return;
      if (failureStatus(failure) === 403 || failureStatus(failure) === 404) {
        setSupportInspection(null);
        setSupportQueue(null);
        setFeedback(t("platform.feedback.supportFailed"));
      }
    }
  }, !signingOut && Boolean(supportInspection) && !busy);
  useEffect(() => {
    if (view.place !== "support") return;
    const controller = new AbortController();
    void (async () => {
      try {
        await loadSupportQueue(undefined, true, controller.signal);
      } catch {
        if (!controller.signal.aborted) setFeedback(t("platform.feedback.failed"));
      }
    })();
    return () => controller.abort();
  }, [loadSupportQueue, t, view.place]);

  useEffect(() => {
    if (!filterInitialized.current) {
      filterInitialized.current = true;
      return;
    }
    const request = ++filterRequest.current;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingTenants(true);
      setTenantFailure(false);
      try {
        const next = await loadTenantPages(operator, query, stateFilter, 1, controller.signal);
        if (filterRequest.current === request) setTenants(next);
      } catch {
        if (!controller.signal.aborted && filterRequest.current === request) setTenantFailure(true);
      } finally {
        if (filterRequest.current === request) setLoadingTenants(false);
      }
    }, 300);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [operator, query, stateFilter]);

  const loadMoreTenantsRef = useRef<HTMLButtonElement>(null);
  const focusTenantsAfterLoadMore = useRef(false);
  useLayoutEffect(() => {
    if (tenants.next_cursor || !focusTenantsAfterLoadMore.current) return;
    focusTenantsAfterLoadMore.current = false;
    focusResult(document.querySelector<HTMLElement>("#tenants [tabindex='0']"));
  }, [tenants.next_cursor]);

  async function loadMoreTenants() {
    if (!tenants.next_cursor || loadingTenants) return;
    setLoadingTenants(true);
    setTenantFailure(false);
    try {
      const next = await platformRequest<TenantOperationsPage>(operator, tenantListPath(query, stateFilter, tenants.next_cursor));
      focusTenantsAfterLoadMore.current =
        !next.next_cursor && document.activeElement === loadMoreTenantsRef.current;
      setTenants((current) => ({
        ...next,
        items: [...current.items, ...next.items.filter((item) => !current.items.some((currentItem) => currentItem.tenant_id === item.tenant_id))],
      }));
    } catch {
      setTenantFailure(true);
    } finally {
      setLoadingTenants(false);
    }
  }

  async function retryTenantLoad() {
    setLoadingTenants(true);
    setTenantFailure(false);
    try {
      setTenants(await loadTenantPages(operator, query, stateFilter, 1));
    } catch {
      setTenantFailure(true);
    } finally {
      setLoadingTenants(false);
    }
  }

  async function mutate(path: string, body: Record<string, unknown>, method = "POST", refreshConflict?: () => Promise<void>) {
    setBusy(true);
    setFeedback(undefined);
    const operation = `${method}:${path}:${JSON.stringify(body)}`;
    const idempotencyKey = operationKeys.current.get(operation) ?? crypto.randomUUID();
    operationKeys.current.set(operation, idempotencyKey);
    try {
      await platformRequest(operator, path, { method, body, idempotencyKey });
    } catch (failure) {
      if (platformFailureCode(failure) === "OWNER_ID_REQUIRED") {
        setOwnerIdRequired(true);
        setFeedback(t("operator.owner.idRequired"));
        setBusy(false);
        return false;
      }
      if (failureStatus(failure) !== 409 || path === "tenants") {
        setFeedback(t("platform.feedback.failed"));
        setBusy(false);
        return false;
      }
      operationKeys.current.delete(operation);
      if (path === "support-access") {
        setFeedback(t("platform.feedback.supportRequestConflict"));
      } else {
        const reloads = await Promise.allSettled([refresh(), refreshConflict?.()]);
        setFeedback(t(reloads.some((reload) => reload.status === "rejected")
          ? "platform.feedback.conflictRefreshFailed"
          : "platform.feedback.conflict"));
      }
      setBusy(false);
      return false;
    }
    operationKeys.current.delete(operation);
    setModal(null);
    setFeedback(t("platform.feedback.accepted"));
    try {
      await refresh();
      if (path === "support-access" || path.startsWith("support-access/")) {
        await loadSupportQueue(undefined, true);
      }
    } catch {
      setFeedback(t("platform.feedback.acceptedRefreshFailed"));
    } finally {
      setBusy(false);
    }
    return true;
  }

  async function inspectUsage(tenant: TenantOperation) {
    setLoadingUsage(tenant.tenant_id);
    setFeedback(undefined);
    try {
      setUsage(await platformRequest<TenantUsage>(operator, `metering/tenants/${tenant.tenant_id}`));
    } catch {
      setFeedback(t("platform.feedback.usageFailed"));
    } finally {
      setLoadingUsage(undefined);
    }
  }

  async function refreshSupportInspection(summary: PlatformSupportAccessRequest, signal?: AbortSignal, open = false, ending = false) {
    const detail = await platformRequest<PlatformSupportAccessRequest>(operator, `support-access/${summary.id}`, { signal });
    if (signal?.aborted) return;
    const request = { ...detail, tenant_name: summary.tenant_name };
    // A conflict or expiry can advance the inspected request independently
    // of the paginated queue. Keep its loaded pages and queue-only fields.
    setSupportQueue((queue) => queue && ({
      ...queue,
      items: queue.items.map((item) =>
        item.id === detail.id && (Number(detail.version) > Number(item.version)
          || (detail.state === "EXPIRED" && Number(detail.version) === Number(item.version)))
          ? { ...item, ...detail, tenant_name: item.tenant_name }
          : item,
      ),
    }));
    const loadOverview = request.is_requester === true && request.state === "APPROVED";
    if (open || !loadOverview) setSupportInspection({ request, ending });
    if (!loadOverview) return;
    try {
      const overview = await platformRequest<PlatformSupportOverview>(operator, `support-access/${request.id}/overview`, { signal });
      if (!signal?.aborted) setSupportInspection({ request, overview, ending });
    } catch (failure) {
      if (signal?.aborted) return;
      setSupportInspection({ request, overviewUnavailable: true, ending });
      if (!open) throw failure;
    }
  }

  async function inspectSupport(summary: PlatformSupportAccessRequest & { tenant_name?: string }, ending = false) {
    setLoadingSupport(summary.id);
    setFeedback(undefined);
    try {
      await refreshSupportInspection(summary, undefined, true, ending);
    } catch {
      setFeedback(t("platform.feedback.supportFailed"));
    } finally {
      setLoadingSupport(undefined);
    }
  }

  async function cancelSupport(request: PlatformSupportAccessRequest) {
    if (!canCancelSupport(request)) return;
    const accepted = await mutate(`support-access/${request.id}/cancel`, {}, "POST", () => refreshSupportInspection(request));
    if (accepted) setSupportInspection(null);
  }

  async function signOut() {
    setFeedback(undefined);
    setSigningOut(true);
    try{
      const response=await fetch("/platform/auth/logout",{method:"POST",headers:{"content-type":"application/json","x-wasalx-platform-csrf":operator.csrfToken},body:"{}"});
      const result=await response.json().catch(()=>({})) as {redirectTo?:unknown};
      if(!response.ok||typeof result.redirectTo!=="string")throw new Error("platform_logout_failed");
      // The retired console must not be restored with refresh still disabled.
      window.location.replace(result.redirectTo);
    } catch {
      setSigningOut(false);
      setFeedback(t("platform.feedback.failed"));
    }
  }

  return (
    <div data-console className={`theme-${theme} wx-design-system ${styles.shell}`} dir={direction} lang={locale}>
      <a className="skip-link" href="#platform-main">{t("platform.accessibility.skipToContent")}</a>
      <aside className={styles.sidebar}>
        <div className={styles.brand}><span className={styles.operatorMark} aria-hidden="true">W</span><b>{t("operator.navigation.console")}</b></div>
        <nav id="platform-navigation" aria-label={t("platform.navigation.label")} className={styles.navigation}>
          {places.map(({ id, icon, label }) => (
            <a key={id} aria-current={view.place === id ? "page" : undefined} href={`#${id}`}>
              <MarketingIcon name={icon} />
              {id === "support" ? <><span className={styles.wideLabel}>{t("operator.support.title")}</span><span className={styles.phoneLabel}>{t(label)}</span></> : t(label)}
            </a>
          ))}
          {can("workspaces:manage") ? <a href="/platform/access-requests" aria-label={t("operator.navigation.requests")} title={t("operator.navigation.requests")}><MarketingIcon name="email" />{t("operator.navigation.requests")}</a> : null}
          {can("settings:manage") ? <a href="/platform/public-site"><MarketingIcon name="globe" />{t("operator.navigation.publicSite")}</a> : null}
        </nav>
      </aside>
      <AccountMenu
        operator={operator}
        signingOut={signingOut}
        signOut={signOut}
        theme={theme}
        toggleTheme={() => chooseTheme(theme === "dark" ? "light" : "dark")}
      />

      <main className={styles.main} id="platform-main" tabIndex={-1}>
        <div className={styles.content}>
          <header className={styles.pageHeader}>
            {view.place === "tenants" && view.tenantId ? (
              <a className={styles.back} href="#tenants" aria-label={t("operator.workspace.back")} title={t("operator.workspace.back")}><span className="mirror-rtl"><MarketingIcon name="chevronstart" /></span></a>
            ) : null}
            <h1 ref={heading} tabIndex={-1} dir="auto">{title}</h1>
            {view.place === "tenants" && !view.tenantId && can("workspaces:manage") ? (
              <button type="button" className={styles.primaryButton} onClick={() => setModal({ kind: "workspace" })}><MarketingIcon name="plus" />{t("platform.actions.newWorkspace")}</button>
            ) : null}
            {view.place === "support" ? (
              <button type="button" className={styles.primaryButton} onClick={() => setModal({ kind: "support" })}>{t("platform.support.newRequest")}</button>
            ) : null}
          </header>
          {feedback ? <div className={styles.feedback} role="status">{feedback}</div> : null}

          {view.place === "tenants" && !view.tenantId ? <>
            <section aria-label={t("platform.summary.label")} className={styles.metrics}>
              <Metric label={t("platform.navigation.tenants")} value={formatNumber(number(overview.tenant_summary.total), locale)} />
              <Metric label={t("operator.summary.attention")} value={formatNumber(number(overview.tenant_summary.failed), locale)} />
              <Metric label={t("operator.workspace.settingUp")} value={formatNumber(number(overview.tenant_summary.provisioning), locale)} />
            </section>
            <section className={styles.stack} id="tenants" aria-label={t("platform.navigation.tenants")}>
              <div className={styles.toolbar}>
                <label><MarketingIcon name="search" /><span className="wx-visually-hidden">{t("platform.tenants.searchLabel")}</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("platform.tenants.searchPlaceholder")} /></label>
                <select aria-label={t("platform.tenants.filterLabel")} value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}>
                  <option value="">{t("platform.states.all")}</option><option value="ACTIVE">{t("platform.states.active")}</option><option value="PROVISIONING">{t("platform.states.provisioning")}</option><option value="PENDING">{t("platform.states.pending")}</option><option value="RUNNING">{t("platform.states.running")}</option><option value="FAILED_RETRYABLE">{t("platform.states.failed_retryable")}</option><option value="FAILED">{t("platform.states.failed")}</option><option value="SUSPEND_PENDING">{t("platform.states.suspend_pending")}</option><option value="SUSPENDING">{t("platform.states.suspending")}</option><option value="SUSPENDED">{t("platform.states.suspended")}</option><option value="RESUME_PENDING">{t("platform.states.resume_pending")}</option><option value="RESUMING">{t("platform.states.resuming")}</option><option value="DELETING">{t("platform.states.deleting")}</option>
                </select>
              </div>
              {query.trim() || stateFilter ? <p className={styles.count} role="status">{t(visibleTenants.length === 1 ? "platform.tenants.count.one" : "platform.tenants.count", { count: formatNumber(visibleTenants.length, locale) })}</p> : null}
              <div className={styles.panel}>
                <ScrollRegion
                  className={styles.tableScroll}
                  aria-label={t("platform.tenants.tableLabel")}
                >
                  <table className={`stacked-table tenants-table ${styles.tenantsTable}`} data-has-numbers={showsNumbers || undefined}>
                    <thead><tr><th scope="col">{t("platform.tenants.columns.workspace")}</th>{showsNumbers ? <th scope="col">{t("operator.columns.plan")}</th> : null}<th scope="col">{t("operator.columns.status")}</th>{showsNumbers ? <th scope="col">{t("operator.columns.connectedNumbers")}</th> : null}<th scope="col" className={styles.wideOnly}>{t("platform.tenants.columns.progress")}</th><th scope="col" className={styles.wideOnly}>{t("platform.tenants.columns.updated")}</th></tr></thead>
                    <tbody>{visibleTenants.slice(0, tenantsShown).map((tenant) => (
                      <TenantRow key={tenant.tenant_id} tenant={tenant} showsNumbers={showsNumbers} disabled={loadingTenants} renderedAt={renderedAt} open={openTenant} />
                    ))}</tbody>
                  </table>
                </ScrollRegion>
                {moreTenants ? <div ref={bindTenantsEnd} aria-hidden="true" /> : null}
                {!visibleTenants.length ? <EmptyNote icon="box" title={t("platform.tenants.empty")} /> : null}
                {tenantFailure ? <div className={styles.pagination} role="alert"><span>{t("platform.tenants.loadFailed")}</span><button type="button" className={styles.secondaryButton} {...busyButton(loadingTenants)} onClick={() => void retryTenantLoad()}>{t("platform.error.retry")}</button></div> : null}
                {!tenantFailure && tenants.next_cursor ? <div className={styles.pagination}><button ref={loadMoreTenantsRef} type="button" className={styles.secondaryButton} {...busyButton(loadingTenants)} onClick={() => void loadMoreTenants()}>{t(loadingTenants ? "platform.tenants.loadingMore" : "platform.tenants.loadMore")}</button></div> : null}
              </div>
            </section>
          </> : null}

          {view.place === "tenants" && view.tenantId ? workspace ? <>
            <Suspense fallback={null}><ClosingProgress closing={closing} mayClose={can("workspaces:close")} /></Suspense>
            <WorkspaceView
              tenant={workspace}
              disabled={loadingTenants || busy}
              busy={busy}
              mayResume={closing.closure === null || closing.closure?.can_cancel === true || closing.closure?.state === "DELETING"}
              can={can}
              loadingUsage={loadingUsage === workspace.tenant_id}
              operator={operator}
              inspectUsage={() => void inspectUsage(workspace)}
              open={(kind) => setModal(kind === "support" ? { kind, tenantId: workspace.tenant_id } : { kind, tenant: workspace })}
              retry={() => void mutate(`tenants/${workspace.tenant_id}/provisioning/retry`, {})}
            />
            {can("workspaces:close") && workspace.allowed_actions?.includes("SUSPEND") ? <Suspense fallback={null}><CloseWorkspace key={workspace.tenant_id} tenant={workspace} closing={closing} /></Suspense> : null}
          </> : <div className={styles.panel}><EmptyNote icon="box" title={t("operator.workspace.missing")} action={<a className={styles.secondaryButton} href="#tenants">{t("operator.workspace.back")}</a>} /></div> : null}

          {view.place === "capacity" ? (
            <section className={styles.stack} id="capacity" aria-label={t("platform.workers.title")}>
              <Suspense fallback={sectionLoading}>
                <SendingStop operator={operator} mayChange={can("sending:control")} />
              </Suspense>
              <div className={`${styles.panel} ${styles.workerList}`}>
                {overview.workers.length ? <div className={styles.workerColumns} aria-hidden="true"><span>{t("platform.workers.keyLabel")}</span><span>{t("operator.columns.numbers")}</span><span>{t("operator.columns.status")}</span></div> : null}
                {overview.workers.map((worker) => {
                  const sessions = number(worker.assigned_sessions);
                  const workerUtilization = worker.capacity ? Math.min(1, sessions / worker.capacity) : 1;
                  const reactivate = worker.lifecycle_state !== "ACTIVE";
                  const healthy = worker.health_state === "HEALTHY";
                  return <article key={worker.worker_key}>
                    <span className={styles.workerIdentity}><span className={styles.workerKey}>{t("platform.workers.keyLabel")} <code dir="ltr">{worker.worker_key}</code></span>{/* A healthy, stable worker needs no explanation; the others say what is known. */}
                      {healthy && worker.rollout_mode === "STABLE" ? null : <small><bdi dir="ltr">{worker.engine}</bdi> · {stateLabel(worker.rollout_mode, t)} · {worker.last_heartbeat_at ? t("platform.workers.lastHeartbeat", { time: formatRelativeTime(worker.last_heartbeat_at, locale, renderedAt) }) : t("platform.workers.noHeartbeat")}</small>}</span>
                    <span className={styles.workerCapacity}><b>{t("operator.workers.inUse", { used: formatNumber(sessions, locale), capacity: formatNumber(worker.capacity, locale) })}</b><span aria-hidden="true"><i style={{ inlineSize: `${workerUtilization * 100}%` }} /></span></span>
                    <span className={styles.workerStates}>
                      {reactivate ? <Status value={worker.lifecycle_state} /> : null}
                      {!healthy ? <Status value={worker.health_state} /> : null}
                      {!reactivate && healthy ? workerUtilization >= 1 ? <Status value="FULL" label={t("operator.workers.full")} /> : <Status value="WORKING" /> : null}
                    </span>
                    {can("capacity:manage") ? <button type="button" aria-label={t(reactivate ? "platform.workers.reactivateLabel" : "platform.workers.drainLabel", { worker: worker.worker_key })} className={styles.secondaryButton} onClick={() => setModal({ kind: "worker", worker })}>{t(reactivate ? "operator.workers.useAgain" : "platform.actions.drain")}</button> : null}
                  </article>;
                })}
                {!overview.workers.length ? <EmptyNote icon="chart" title={t("platform.workers.empty")} /> : null}
              </div>
            </section>
          ) : null}

          {view.place === "health" ? <HealthView operator={operator} /> : null}

          {view.place === "support" ? (
            <section className={styles.stack} id="support" aria-label={t("operator.support.title")}>
              {supportGroups.map(({ id, items }) => items.length ? (
                <section key={id} className={`${styles.panel} ${styles.supportList}`} aria-labelledby={`support-${id}`}>
                  <h2 id={`support-${id}`}>{t(`operator.support.${id}`)}</h2>
                  {items.map((request) => {
                    const code = referenceFor(request.id);
                    const label = { tenant: request.tenant_name, code };
                    return <article key={request.id}>
                      <IconTile icon={id === "waiting" ? "clock" : "support"} hue={id === "open" ? "teal" : id === "waiting" ? "amber" : "gray"} />
                      <span>
                        <button type="button" dir="auto" className={styles.supportOpen} {...busyButton(loadingSupport === request.id)} aria-label={t("platform.support.inspectLabel", label)} onClick={() => void inspectSupport(request)}><span aria-hidden="true" className={loadingSupport === request.id ? "wx-spinner" : undefined} />{request.tenant_name ?? ""}</button>
                        <small><bdi dir="ltr">#{code}</bdi></small>
                        {id === "open" && request.access_expires_at ? <time dateTime={request.access_expires_at}>{t("operator.support.ends", { time: formatRelativeTime(request.access_expires_at, locale, renderedAt) })}</time> : <small dir="auto">{request.is_requester === true ? request.reason : t("platform.support.readOnly")}</small>}
                      </span>
                      <span className={styles.supportActions}>
                        {id === "earlier" ? <Status value={request.state} /> : null}
                        {can("support:manage") ? <button type="button" className={styles.secondaryButton} aria-label={t("operator.support.assignLabel", label)} onClick={() => { const assignee = window.prompt(t("operator.support.assignee"), request.assigned_operator_subject ?? ""); if (assignee !== null) void mutate(`support-access/${request.id}/assignment`, { assigneeSubject: assignee.trim() || null }, "PUT"); }}>{t("operator.support.assign")}</button> : null}
                        {canCancelSupport(request) ? <button type="button" className={styles.secondaryButton} {...busyButton(loadingSupport === request.id)} aria-label={t(id === "open" ? "operator.support.endLabel" : "operator.support.cancelLabel", label)} onClick={() => void inspectSupport(request, true)}>{t(id === "open" ? "operator.support.end" : "platform.actions.cancel")}</button> : null}
                      </span>
                    </article>;
                  })}
                </section>
              ) : null)}
              {supportQueue?.next_cursor ? (
                <div className={styles.pagination}>
                  <button type="button" className={styles.secondaryButton} disabled={loadingSupportQueue} onClick={() => void loadSupportQueue(supportQueue.next_cursor!)}>
                    {t(loadingSupportQueue ? "platform.tenants.loadingMore" : "platform.tenants.loadMore")}
                  </button>
                </div>
              ) : null}
              {!supportItems.length ? <div className={styles.panel}><EmptyNote icon="support" title={t("platform.support.empty")} /></div> : null}
            </section>
          ) : null}

          {view.place === "audit" ? <Suspense fallback={sectionLoading}><PlatformAudit csrfToken={operator.csrfToken} tenants={tenants.items} /></Suspense> : null}
          {view.place === "billing" ? (
            <section className={styles.stack} id="billing" aria-label={t("operatorBilling.title")}>
              <Suspense fallback={sectionLoading}>
                <PlatformBilling canManage={can("costs:manage")} operator={operator} tenantId={view.tenantId} picker={<TenantSelect tenants={tenants.items} opened={openedTenant} value={view.tenantId ?? ""} change={(tenantId) => { window.location.hash = `billing/${tenantId}`; }} />} />
              </Suspense>
            </section>
          ) : null}
          <section className={styles.stack} id="releases" hidden={view.place !== "releases"} aria-label={t("operator.navigation.releases")}>
            {openedPlaces.has("releases") ? <Suspense fallback={sectionLoading}><ReleaseManagement operator={operator} canManage={can("settings:manage")} active={view.place === "releases"} /></Suspense> : null}
          </section>

          {/* Costs and reviews stay mounted once opened: they hold requests whose result is not confirmed yet. */}
          <section className={styles.stack} id="costs" hidden={view.place !== "costs"} aria-label={t("operator.navigation.costs")}>
            <div className={`${styles.metrics} ${styles.longMetrics}`}>
              <Metric label={t("operator.costs.estimate")} value={monthCost.cost} />
              <Metric label={t("operator.costs.unpriced")} value={monthCost.unpriced} />
              <Metric label={t("platform.summary.meteringCapture")} value={t(captureState === "HEALTHY" ? "platform.summary.meteringCurrent" : captureState === "STALE" ? "platform.summary.meteringDelayed" : "platform.summary.meteringUnknown")} attention={captureState !== "HEALTHY"} />
            </div>
            <div className={styles.toolbar}>
              <TenantSelect tenants={tenants.items} opened={openedTenant} value={costTenantId ?? ""} change={(tenantId) => { window.location.hash = `costs/${tenantId}`; }} />
            </div>
            <Suspense fallback={sectionLoading}>
              {costTenantId ? <div className={styles.stack}><PlatformMetaCosts key={costTenantId} tenantId={costTenantId} csrfToken={operator.csrfToken} canManage={can("costs:manage")} /></div> : null}
            </Suspense>
          </section>

          {can("reviews:manage") && openedPlaces.has("reviews") ? <Suspense fallback={view.place === "reviews" ? sectionLoading : null}><div className={styles.stack} id="reviews" hidden={view.place !== "reviews"}>
            <MetaDeletionReview csrfToken={operator.csrfToken} active={view.place === "reviews"} />
            <MoveReview tenants={tenants.items} disabled={loadingTenants || busy} review={(tenant) => setModal({ kind: "meta-transition", tenant })} />
          </div></Suspense> : null}

          {view.place === "operators" ? <Suspense fallback={sectionLoading}><OperatorRoles operator={operator} /></Suspense> : null}

          {view.place === "settings" && can("settings:manage") ? <Suspense fallback={sectionLoading}><PlatformSettings operator={operator} /></Suspense> : null}
        </div>
      </main>

      {usage ? <UsageDrawer key={usage.tenant.id} usage={usage} close={() => setUsage(null)} /> : null}
      {supportInspection ? <SupportInspectionDrawer code={referenceFor(supportInspection.request.id)} inspection={supportInspection} busy={busy} feedback={feedback} close={() => setSupportInspection(null)} cancel={() => cancelSupport(supportInspection.request)} /> : null}
      {modal?.kind === "meta-routing" ? <MetaRoutingReviewDialog key={`${modal.tenant.tenant_id}:${operator.csrfToken}`} tenant={modal.tenant} operator={operator} close={() => setModal(null)} /> : null}
      {modal?.kind === "meta-transition" ? <Suspense fallback={null}><MetaTransitionOperator key={`${operator.recoveryScope}:${operator.csrfToken}:${modal.tenant.tenant_id}`} tenantId={modal.tenant.tenant_id} tenantName={modal.tenant.name} recoveryScope={operator.recoveryScope} request={(path, options) => platformRequest(operator, path, options)} close={() => setModal(null)} /></Suspense> : null}
      {modal?.kind === "workspace" ? <WorkspaceDialog operator={operator} ownerIdRequired={ownerIdRequired} busy={busy} feedback={feedback} close={() => setModal(null)} submit={(body) => mutate("tenants", body)} /> : null}
      {modal?.kind === "support" ? <SupportDialog busy={busy} feedback={feedback} tenants={tenants.items} tenantId={modal.tenantId} close={() => setModal(null)} submit={(body) => mutate("support-access", body)} /> : null}
      {modal?.kind === "suspend" ? <SuspendDialog busy={busy} feedback={feedback} tenant={modal.tenant} close={() => setModal(null)} submit={(body) => mutate(`tenants/${modal.tenant.tenant_id}/suspend`, body)} /> : null}
      {modal?.kind === "resume" ? <ResumeDialog busy={busy} feedback={feedback} tenant={modal.tenant} close={() => setModal(null)} submit={(body) => mutate(`tenants/${modal.tenant.tenant_id}/resume`, body)} /> : null}
      {modal?.kind === "worker" ? <WorkerModeDialog busy={busy} feedback={feedback} worker={{ ...(overview.workers.find(({ worker_key }) => worker_key === modal.worker.worker_key) ?? modal.worker), lifecycle_state: modal.worker.lifecycle_state }} close={() => setModal(null)} submit={(body) => mutate(`waha-workers/${encodeURIComponent(modal.worker.worker_key)}/mode`, body, "PATCH")} /> : null}
    </div>
  );
}

function MetaRoutingReviewDialog({ tenant, operator, close }: { tenant: TenantOperation; operator: Operator; close: () => void }) {
  const { t, locale } = useI18n();
  const [reference, setReference] = useState("");
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [data, setData] = useState<MetaRoutingOperatorDto | null>(null);
  const [busy, setBusy] = useState(false), [held, setHeld] = useState(false), [saved, setSaved] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const savedRef = useRef<HTMLDivElement>(null);
  const alive = useRef(false), writing = useRef(false), generation = useRef(0);
  const pending = useRef<{ key: string; body: MetaRoutingReviewBody } | null>(null);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  const connectionId = reference.trim();
  const path = `operations/tenants/${encodeURIComponent(tenant.tenant_id)}/connections/${encodeURIComponent(connectionId)}/meta-routing-review`;
  useEffect(() => {
    alive.current = true; const counter = generation;
    return () => { alive.current = false; counter.current++; };
  }, []);
  useLayoutEffect(() => {
    if (saved) focusResult(savedRef.current);
  }, [saved]);
  function safeFailure(failure: unknown) {
    const status = failureStatus(failure);
    return t(status === 401 || status === 403 ? "platform.metaRouting.authority" : status === 404 ? "platform.metaRouting.notFound" : status === 409 ? "platform.metaRouting.conflict" : "platform.metaRouting.unavailable");
  }
  function referenceProblemText(value: string) {
    const problem = connectionReferenceProblem(value);
    if (!problem) return null;
    return t(problem === "required" ? "platform.metaRouting.connectionReferenceRequired" : "platform.metaRouting.connectionReferenceInvalid");
  }
  async function resolve(form: HTMLFormElement) {
    if (busy || writing.current || held) return;
    const problem = referenceProblemText(reference);
    if (problem) {
      flushSync(() => setReferenceError(problem));
      focusFirstInvalidField(form);
      return;
    }
    setReferenceError(null);
    const version = ++generation.current; setBusy(true); setFeedback(undefined); setSaved(false);
    try {
      const result = await platformRequest<MetaRoutingOperatorDto>(operator, path, { signal: AbortSignal.timeout(20_000) });
      if (!alive.current || version !== generation.current) return;
      if (result.connectionId !== connectionId || !uuid.test(result.sessionId)
        || !validMetaRoutingAssetId(result.phoneNumberId)) throw new Error("routing_identity_unavailable");
      setData(result);
      const expected = pending.current?.body, observed = result.review?.observation;
      // This is an immutable observation read, never provider configuration readback.
      if (expected && result.review && observed && result.review.version === expected.expectedReviewVersion + 1
        && result.sessionId === expected.expectedSessionId && result.review.configurationVersion === expected.expectedConfigurationVersion
        && observed.disposition === expected.disposition && observed.observedAt === expected.observedAt
        && observed.evidenceSha256 === expected.evidenceSha256 && observed.evidenceReference === expected.evidenceReference
        && observed.scope === expected.scope && observed.termsAccepted === expected.termsAccepted
        && observed.threadControlEnabled === expected.threadControlEnabled && observed.personallyObserved === true
        && ["roles", "targets", "fields"].every(field => {
          const key = field as "roles" | "targets" | "fields";
          return [...observed[key]].sort().join("|") === [...expected[key]].sort().join("|");
        })) { pending.current = null; setHeld(false); setSaved(true); }
    } catch (failure) {
      if (alive.current && version === generation.current) { setData(null); setFeedback(safeFailure(failure)); }
    } finally { if (alive.current && version === generation.current) setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || busy || writing.current || held || data.connectionId !== connectionId) return;
    const form = new FormData(event.currentTarget);
    const disposition = form.get("disposition") === "REVOKED" ? "REVOKED" : "REVIEWED";
    const roles = form.getAll("roles").filter((value): value is MetaRoutingRole => typeof value === "string" && META_ROUTING_ROLES.some(role => role === value));
    const targets = form.getAll("targets").filter((value): value is MetaRoutingRole => typeof value === "string" && META_ROUTING_ROLES.some(role => role === value));
    const fields = form.getAll("fields").filter((value): value is string => typeof value === "string" && ["messages", "standby", "messaging_handovers"].includes(value));
    const timestamp = new Date(String(form.get("observedAt") ?? ""));
    const evidenceSha256 = String(form.get("evidenceSha256") ?? "").trim().toLowerCase();
    const evidenceReference = String(form.get("evidenceReference") ?? "").trim();
    const termsAccepted = form.get("termsAccepted") === "on";
    if (!validMetaRoutingReviewEvidence(timestamp.getTime(), evidenceSha256, evidenceReference)
      || form.get("personallyObserved") !== "on"
      || (disposition === "REVIEWED" && (!roles.length || !termsAccepted || !fields.includes("messages") || !fields.includes("messaging_handovers")))) {
      setFeedback(t("platform.metaRouting.validation")); return;
    }
    const body: MetaRoutingReviewBody = { expectedSessionId: data.sessionId,
      expectedConfigurationVersion: data.declaration?.version ?? 0, expectedReviewVersion: data.review?.version ?? 0,
      disposition, observedAt: timestamp.toISOString(), evidenceSha256, evidenceReference,
      scope: form.get("scope") === "PHONE_OVERRIDE" ? "PHONE_OVERRIDE" : "ACCOUNT_DEFAULT",
      roles, targets, fields, termsAccepted, threadControlEnabled: form.get("threadControlEnabled") === "on", personallyObserved: true };
    const value = { key: crypto.randomUUID(), body }; pending.current = value;
    writing.current = true; generation.current++; setBusy(true); setFeedback(undefined); setSaved(false);
    try {
      const result = await platformRequest<MetaRoutingReviewResult>(operator, path, { method: "POST", body, idempotencyKey: value.key, signal: AbortSignal.timeout(20_000) });
      if (!alive.current) return;
      if (!uuid.test(result.id) || result.version !== body.expectedReviewVersion + 1 || result.disposition !== body.disposition) throw new Error("routing_review_unconfirmed");
      pending.current = null; setHeld(false); setData(null); setSaved(true);
    } catch (failure) {
      if (alive.current) {
        const status = failureStatus(failure);
        // Only a lost response or server failure leaves the original save unresolved; a definite rejection admitted nothing.
        if (typeof status !== "number" || status >= 500 || status === 408) setHeld(true); else pending.current = null;
        setFeedback(safeFailure(failure));
        if (status === 401 || status === 403) setData(null);
      }
    } finally { if (alive.current) { writing.current = false; setBusy(false); } }
  }
  return <Dialog context={tenant.name} title={t("platform.metaRouting.title")} busy={busy} close={close} feedback={feedback}>{requestClose => <>
    <p className={styles.routingDetails}>{t("platform.metaRouting.boundary")}</p>
    <form className={styles.formGrid} noValidate onSubmit={event => { event.preventDefault(); void resolve(event.currentTarget); }}>
      <label><span><span id="meta-routing-connection-label">{t("platform.metaRouting.connectionReference")}</span> <small aria-hidden="true">{t("common.forms.required")}</small></span><input dir="ltr" required value={reference} disabled={busy || held} aria-labelledby="meta-routing-connection-label" aria-invalid={Boolean(referenceError) || undefined} aria-describedby={referenceError ? "meta-routing-connection-error" : undefined} onChange={event => {
        const next = event.target.value;
        generation.current++; setReference(next); setData(null); setFeedback(undefined); setSaved(false); pending.current = null;
        if (referenceError && !connectionReferenceProblem(next)) setReferenceError(null);
      }} />{referenceError ? <small id="meta-routing-connection-error" className="field-error">{referenceError}</small> : null}</label>
      <button type="submit" className={styles.secondaryButton} disabled={held && !busy} {...busyButton(busy)}>{t("platform.metaRouting.resolve")}</button>
    </form>
    {held ? <p role="status">{t("platform.metaRouting.unknown")}</p> : null}
    {saved ? <div className={styles.routingDetails}><div ref={savedRef} tabIndex={-1} className={styles.feedback} role="status">{t("platform.metaRouting.saved")}</div></div> : null}
    {data ? <>
      <dl className={`${styles.detailGrid} ${styles.routingDetails}`}>
        <div><dt>{t("platform.metaRouting.phone")}</dt><dd><bdi dir="ltr">{data.phoneNumberId}</bdi></dd></div>
        <div><dt>{t("platform.metaRouting.account")}</dt><dd>{data.accountId ? <bdi dir="ltr">{data.accountId}</bdi> : t("platform.metaRouting.none")}</dd></div>
        <div><dt>{t("platform.metaRouting.session")}</dt><dd><bdi dir="ltr">{data.sessionId}</bdi></dd></div>
        <div><dt>{t("platform.metaRouting.declaration")}</dt><dd>{t(data.declaration ? "platform.metaRouting.hold" : "platform.metaRouting.none")}</dd></div>
      </dl>
      {data.review ? <p>{t(`platform.metaRouting.disposition.${data.review.disposition}`)} · {formatDateTime(data.review.observedAt, locale, { dateStyle: "medium", timeStyle: "short" })} · {t(`platform.metaRouting.mode.${data.review.runtime.mode}`)}</p> : null}
      <form key={`${data.sessionId}:${data.declaration?.version ?? 0}:${data.review?.version ?? 0}`} className={styles.formGrid} onSubmit={event => void submit(event)}>
        <fieldset className={styles.routingFields} disabled={busy || held}>
          <legend>{t("platform.metaRouting.observation")}</legend>
          <label>{t("platform.metaRouting.disposition")}<select name="disposition" defaultValue="REVIEWED"><option value="REVIEWED">{t("platform.metaRouting.disposition.REVIEWED")}</option><option value="REVOKED">{t("platform.metaRouting.disposition.REVOKED")}</option></select></label>
          <NativeDateField label={t("platform.metaRouting.observedAt")} name="observedAt" type="datetime-local" required />
          <label>{t("platform.metaRouting.scope")}<select name="scope" defaultValue="PHONE_OVERRIDE"><option value="PHONE_OVERRIDE">{t("platform.metaRouting.phoneScope")}</option><option value="ACCOUNT_DEFAULT">{t("platform.metaRouting.accountScope")}</option></select></label>
          {(["roles", "targets"] as const).map(field => <fieldset key={field}><legend>{t(`platform.metaRouting.${field}`)}</legend>{META_ROUTING_ROLES.map(role => <label key={role}><input type="checkbox" name={field} value={role} />{t(`platform.metaRouting.role.${role}`)}</label>)}</fieldset>)}
          <fieldset><legend>{t("platform.metaRouting.fields")}</legend>{["messages", "standby", "messaging_handovers"].map(field => <label key={field}><input type="checkbox" name="fields" value={field} />{t(`platform.metaRouting.field.${field}`)}</label>)}</fieldset>
          <label><input type="checkbox" name="termsAccepted" />{t("platform.metaRouting.terms")}</label>
          <label><input type="checkbox" name="threadControlEnabled" />{t("platform.metaRouting.controlEnabled")}</label>
          <label>{t("platform.metaRouting.evidenceReference")}<input name="evidenceReference" required maxLength={200} autoComplete="off" /></label>
          <label>{t("platform.metaRouting.evidenceHash")}<input name="evidenceSha256" dir="ltr" required pattern="[0-9A-Fa-f]{64}" maxLength={64} autoComplete="off" /></label>
          <label><input type="checkbox" name="personallyObserved" required />{t("platform.metaRouting.personallyObserved")}</label>
        </fieldset>
        <footer className={`${styles.dialogActions} ${styles.routingActions}`}><button type="button" className={styles.secondaryButton} disabled={busy} onClick={requestClose}>{t("platform.actions.close")}</button><button type="submit" className={styles.primaryButton} disabled={held && !busy} {...busyButton(busy)}>{t("platform.metaRouting.save")}</button></footer>
      </form>
    </> : <footer className={styles.dialogActions}><button type="button" className={styles.secondaryButton} disabled={busy} onClick={requestClose}>{t("platform.actions.close")}</button></footer>}
  </>}</Dialog>;
}

const PLACE_TITLES = {
  tenants: "platform.navigation.tenants",
  capacity: "platform.navigation.capacity",
  health: "operator.health.title",
  support: "operator.support.title",
  billing: "operatorBilling.title",
  costs: "operator.navigation.costs",
  reviews: "operator.navigation.reviews",
  audit: "operator.navigation.audit",
  operators: "operator.navigation.operators",
  settings: "operator.navigation.settings",
  releases: "operator.navigation.releases",
} as const satisfies Record<PlatformPlace, string>;

function AccountMenu({ operator, signingOut, signOut, theme, toggleTheme }: { operator: Operator; signingOut: boolean; signOut: () => Promise<void>; theme: ThemeMode; toggleTheme: () => void }) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  const clock = { hour: "2-digit", minute: "2-digit" } as const;
  return <div className={styles.account} ref={root}>
    <button ref={trigger} type="button" className={styles.accountButton} aria-expanded={open} aria-controls="platform-account" onClick={() => setOpen((current) => !current)}>
      <span className={styles.avatar} aria-hidden="true">{formatInitials(operator.displayName, locale) || "OP"}</span>
      <bdi className={styles.accountName}>{operator.displayName}</bdi> <span className="sr-only">{t("operator.account.open")}</span>
    </button>
    <div className={styles.operatorCard} id="platform-account" hidden={!open}>
      <b dir="auto">{operator.displayName}</b>
      <small>{t("platform.operator.mfaTime", { time: formatDateTime(operator.authenticatedAt * 1_000, locale, clock) })}</small>
      <small>{t("platform.topbar.expires", { time: formatDateTime(operator.expiresAt * 1_000, locale, clock) })}</small>
      <LocaleSwitcher locale={locale} label={t("common.locale.label")} errorMessage={t("common.errors.generic")} className={styles.localeSwitcher} />
      <button type="button" aria-label={t(theme === "dark" ? "platform.theme.useLightLabel" : "platform.theme.useDarkLabel")} className={styles.accountAction} onClick={toggleTheme}><MarketingIcon name={theme === "dark" ? "sun" : "moon"} />{t(theme === "dark" ? "platform.theme.light" : "platform.theme.dark")}</button>
      <button type="button" aria-label={t("platform.actions.signOut")} className={styles.accountAction} {...busyButton(signingOut)} onClick={() => void signOut()}><MarketingIcon name="signOut" />{t("operator.account.signOut")}</button>
    </div>
  </div>;
}

const healthServices = {
  inbound: "operator.health.inbound",
  delivery: "operator.health.delivery",
  connection: "operator.health.connection",
  privacy: "operator.health.privacy",
  notification_email: "operator.health.notification_email",
} as const;

function HealthView({ operator }: { operator: Operator }) {
  const { locale, t } = useI18n();
  const [health, setHealth] = useState<PlatformHealth | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const matrix = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void platformRequest<PlatformHealth>(operator, "operations/health", { signal })
      .then((result) => {
        if (!signal.aborted) setHealth(result);
      })
      .catch(() => {
        if (!signal.aborted) setHealth("failed");
      });
    return () => controller.abort();
  }, [operator, attempt]);

  useLayoutEffect(() => {
    if (attempt && matrix.current) focusResult(matrix.current);
  }, [attempt, health]);

  // A retry scheduled for the future has not spent any time waiting yet.
  const age = (seconds: number | string) => formatDuration(Math.max(0, number(seconds)), locale);
  return (
    <section className={styles.stack} id="health" aria-label={t("operator.health.title")}>
      {health === "loading" && !attempt ? <p className={styles.count} role="status">{t("platform.loading")}</p> :
        typeof health === "string" ? (
          <div className={styles.pagination} role="alert">
            <span>{t(health === "failed" ? "operator.health.loadFailed" : "platform.loading")}</span>
            <button type="button" className={styles.secondaryButton} {...busyButton(health === "loading")} onClick={() => {
              setHealth("loading");
              setAttempt((current) => current + 1);
            }}>{t("platform.error.retry")}</button>
          </div>
        ) : <>
          <div className={styles.panel}>
            <ScrollRegion ref={matrix} aria-label={t("operator.health.title")} className={styles.tableScroll}>
              <table className={`stacked-table ${styles.healthTable}`}>
                <thead><tr>
                  <th>{t("operator.health.service")}</th>
                  <th>{t("operator.health.status")}</th>
                  <th>{t("operator.health.queueDepth")}</th>
                  <th>{t("operator.health.oldest")}</th>
                  <th>{t("operator.health.failureRate")}</th>
                  <th>{t("operator.health.leaseAge")}</th>
                  <th>{t("operator.health.dlq")}</th>
                </tr></thead>
                <tbody>{health.services.map((service) => (
                  <tr key={service.service}>
                    <th scope="row">{Object.hasOwn(healthServices, service.service)
                      ? t(healthServices[service.service as keyof typeof healthServices])
                      : <bdi dir="ltr">{service.service}</bdi>}</th>
                    <td><Status value={service.status} /></td>
                    <td data-label={t("operator.health.queueDepth")}>{formatNumber(number(service.queue_depth), locale)}</td>
                    <td data-label={t("operator.health.oldest")}>{age(service.oldest_job_age_seconds)}</td>
                    <td data-label={t("operator.health.failureRate")}>{formatNumber(number(service.failure_rate), locale, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                    <td data-label={t("operator.health.leaseAge")}>{age(service.lease_age_seconds)}</td>
                    <td data-label={t("operator.health.dlq")}>{formatNumber(number(service.dlq_count), locale)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </ScrollRegion>
          </div>
          {health.degraded_connectors.length ? (
            <div className={`${styles.panel} ${styles.healthIssues}`}>
              <h2>{t("operator.health.connectors")}</h2>
              {health.degraded_connectors.map((connector) => (
                <p key={connector.connection_id}><bdi dir="ltr">{connector.connection_id}</bdi> · <Status value={connector.state} /> {connector.reason ?? ""}</p>
              ))}
            </div>
          ) : null}
          {health.provisioning_failures.length ? (
            <div className={`${styles.panel} ${styles.healthIssues}`}>
              <h2>{t("operator.health.provisioning")}</h2>
              {health.provisioning_failures.map((failure) => (
                <p key={failure.tenant_id}><bdi dir="ltr">{failure.tenant_id}</bdi> · <Status value={failure.status} /> {failure.error_code ?? ""}</p>
              ))}
            </div>
          ) : null}
        </>}
    </section>
  );
}

function Metric({ label, value, attention = false }: { label: string; value: string | number; attention?: boolean }) {
  return <article className={attention ? styles.metricAttention : undefined}><span>{label}</span><strong>{value}</strong></article>;
}

const TenantRow = memo(function TenantRow({ tenant, showsNumbers, disabled, renderedAt, open }: { tenant: TenantOperation; showsNumbers: boolean; disabled: boolean; renderedAt: number; open: (tenant: TenantOperation) => void }) {
  const { locale, t } = useI18n();
  return (
    <tr className={styles.opens}>
      <td className={styles.tenantName}><button type="button" dir="auto" disabled={disabled} onClick={() => open(tenant)}>{tenant.name}</button></td>
      {showsNumbers ? <td className={styles.tenantPlan}>{tenant.plan ? <bdi>{planName(tenant.plan, locale)}</bdi> : null}</td> : null}
      <td className={styles.tenantStatus} data-column="status"><WorkspaceStatus tenant={tenant} /></td>
      {showsNumbers ? <td className={`${styles.numbers} ${styles.tenantNumbers}`}>{tenant.number_count === undefined ? null : t(`library.count.numbers.${pluralCategory(locale, tenant.number_count)}`, { count: formatNumber(tenant.number_count, locale) })}</td> : null}
      <td className={`${styles.wideOnly} ${styles.tenantProgress}`}>{Number(tenant.progress_percent ?? 100) < 100 || tenant.safe_error ? <Progress tenant={tenant} /> : null}</td>
      <td className={`${styles.wideOnly} ${styles.tenantUpdated}`}><time dateTime={tenant.updated_at}>{formatRelativeTime(tenant.updated_at, locale, renderedAt)}</time></td>
    </tr>
  );
});

function TenantSelect({ tenants, opened, value, change }: { tenants: TenantOperation[]; opened?: TenantOperation; value: string; change: (tenantId: string) => void }) {
  const { t } = useI18n();
  const options = opened && !tenants.some((tenant) => tenant.tenant_id === opened.tenant_id) ? [opened, ...tenants] : tenants;
  const listed = !value || options.some((tenant) => tenant.tenant_id === value);
  return <select aria-label={t("platform.form.workspace")} value={value} onChange={(event) => change(event.target.value)}>
    <option value="" disabled>{t("platform.form.selectWorkspace")}</option>
    {listed ? null : <option value={value}>{t("operator.workspace.unlisted")}</option>}
    {options.map((tenant) => <option key={tenant.tenant_id} value={tenant.tenant_id}>{tenant.name}</option>)}
  </select>;
}

function MoveReview({ tenants, disabled, review }: { tenants: TenantOperation[]; disabled: boolean; review: (tenant: TenantOperation) => void }) {
  const { t } = useI18n();
  const [tenantId, setTenantId] = useState("");
  const tenant = tenants.find((item) => item.tenant_id === tenantId);
  return <section className={styles.panel} aria-labelledby="platform-move-title">
    <div className={styles.panelHeader}><h2 id="platform-move-title">{t("operator.reviews.move")}</h2></div>
    <div className={`${styles.toolbar} ${styles.panelBody}`}>
      <TenantSelect tenants={tenants} value={tenant ? tenantId : ""} change={setTenantId} />
      <button type="button" className={styles.secondaryButton} disabled={disabled || !tenant} onClick={() => { if (tenant) review(tenant); }}>{t("platform.metaTransition.open")}</button>
    </div>
  </section>;
}

function WorkspaceView({ tenant, mayResume, operator, can, disabled, busy, loadingUsage, inspectUsage, open, retry }: { tenant: TenantOperation; mayResume: boolean; operator: { csrfToken: string }; can: (permission: PlatformPermission) => boolean; disabled: boolean; busy: boolean; loadingUsage: boolean; inspectUsage: () => void; open: (kind: "meta-routing" | "meta-transition" | "support" | "suspend" | "resume") => void; retry: () => void }) {
  const { locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  const allowedActions = new Set(tenant.allowed_actions ?? []);
  const state = tenant.status ?? tenant.tenant_state;
  const completed = new Set(tenant.completed_steps ?? []);
  const failed = state.includes("FAILED");
  return <>
    {failed || tenant.safe_error ? <section className={styles.alert} aria-label={t("operator.workspace.attention")}>
      <MarketingIcon name="alert" />
      <span><b>{stateLabel(state, t)}</b><small>{t("platform.tenants.operationFailed")}</small>{tenant.attempts !== undefined && tenant.max_attempts !== undefined ? <small>{t("platform.tenants.attempts", { attempts: formatNumber(tenant.attempts, locale), maximum: formatNumber(tenant.max_attempts, locale) })}</small> : null}</span>
      {can("workspaces:manage") && allowedActions.has("RETRY") ? <button type="button" className={styles.primaryButton} disabled={disabled && !busy} {...busyButton(busy)} onClick={retry}>{t("platform.actions.retryLifecycle")}</button> : null}
    </section> : null}
    <div className={styles.twoColumn}>
      <div className={styles.stack}>
        <section className={styles.panel} aria-labelledby="platform-health-title">
          <div className={styles.panelHeader}><h2 id="platform-health-title">{t("operator.workspace.health")}</h2><WorkspaceStatus tenant={tenant} /></div>
          <dl className={styles.facts}>
            <div><dt>{t("platform.tenants.columns.lifecycle")}</dt><dd>{tenant.tenant_state === "DELETING" ? removalLabel(tenant, t) : stateLabel(state, t)}</dd></div>
            <div><dt>{t("platform.states.zammad")}</dt><dd>{tenant.zammad_state ? stateLabel(tenant.zammad_state, t) : t("platform.zammad.notReady")}{tenant.zammad_version ? <> <bdi dir="ltr">{tenant.zammad_version}</bdi></> : null}</dd></div>
            <div><dt>{t("operator.workspace.created")}</dt><dd>{formatDateTime(tenant.created_at, locale, { dateStyle: "medium" })}</dd></div>
            <div><dt>{t("platform.tenants.columns.updated")}</dt><dd><time dateTime={tenant.updated_at}>{formatRelativeTime(tenant.updated_at, locale, renderedAt)}</time></dd></div>
          </dl>
        </section>
        <Suspense fallback={null}>
          <OwnerInvitation key={tenant.tenant_id} operator={operator} tenantId={tenant.tenant_id} revision={tenant.updated_at} canResend={can("workspaces:manage")} />
        </Suspense>
        {tenant.action !== "SUSPEND" && tenant.action !== "REMOVE" && tenant.completed_steps ? <section className={styles.panel} aria-labelledby="platform-setup-title">
          <div className={styles.panelHeader}><h2 id="platform-setup-title">{t("operator.workspace.setup")}</h2></div>
          <ol className={styles.steps}>{SETUP_STEPS.map((step) => {
            const progress = completed.has(step) ? "done" : tenant.current_step === step ? failed ? "failed" : "current" : "waiting";
            return <li key={step} data-progress={progress}><i aria-hidden="true" /><span>{stateLabel(step, t)}</span><small>{t(`operator.step.${progress}`)}</small></li>;
          })}</ol>
        </section> : null}
      </div>
      <section className={`${styles.panel} ${styles.workspaceActions}`} aria-label={t("platform.tenants.columns.actions")}>
        {can("support:request") ? <button type="button" className={styles.secondaryButton} disabled={disabled} onClick={() => open("support")}>{t("operator.workspace.askSupport")}</button> : null}
        <button type="button" className={styles.secondaryButton} disabled={disabled && !loadingUsage} {...busyButton(loadingUsage)} onClick={inspectUsage}>{loadingUsage ? t("platform.actions.loadingUsage") : t("platform.navigation.usage")}</button>
        <a className={styles.secondaryButton} href={`#billing/${tenant.tenant_id}`}>{t("operatorBilling.title")}</a>
        <a className={styles.secondaryButton} href={`#costs/${tenant.tenant_id}`}>{t("operator.navigation.costs")}</a>
        {can("reviews:manage") ? <button type="button" className={styles.secondaryButton} disabled={disabled} onClick={() => open("meta-routing")}>{t("platform.metaRouting.open")}</button> : null}
        {can("reviews:manage") ? <button type="button" className={styles.secondaryButton} disabled={disabled} onClick={() => open("meta-transition")}>{t("platform.metaTransition.open")}</button> : null}
        {can("workspaces:manage") && allowedActions.has("SUSPEND") ? <button type="button" className={`${styles.secondaryButton} ${styles.dangerAction}`} disabled={disabled} onClick={() => open("suspend")}>{t("platform.actions.suspendShort")}</button> : null}
        {can("workspaces:manage") && mayResume && allowedActions.has("RESUME") ? <button type="button" className={styles.secondaryButton} disabled={disabled} onClick={() => open("resume")}>{t("platform.actions.reactivate")}</button> : null}
      </section>
    </div>
  </>;
}

function removalLabel(tenant: TenantOperation, t: Translator) {
  return t(tenant.status === "REMOVED" ? "operator.closing.closed" : "platform.states.deleting");
}

/** One plain answer for lists; the workspace page shows the exact state beside it. */
function WorkspaceStatus({ tenant }: { tenant: TenantOperation }) {
  const { t } = useI18n();
  if (tenant.tenant_state === "DELETING" && !tenant.status?.includes("FAILED")) return <Status value="DISABLED" label={removalLabel(tenant, t)} />;
  const state = (tenant.status ?? tenant.tenant_state).toUpperCase();
  if (state.includes("FAILED") || (state === "COMPLETE" && tenant.zammad_state && tenant.zammad_state !== "WORKING"))
    return <Status value="NEEDS_ATTENTION" label={t("operator.workspace.attention")} />;
  if (state === "COMPLETE" || state === "ACTIVE") return <Status value="WORKING" />;
  if (["PENDING", "RUNNING", "PROVISIONING"].includes(state)) {
    if (tenant.action === "SUSPEND") return <Status value="SUSPENDING" />;
    if (tenant.action === "RESUME") return <Status value="RESUMING" />;
    return <Status value="PROVISIONING" label={t("operator.workspace.settingUp")} />;
  }
  return <Status value={state} />;
}

function Progress({ tenant }: { tenant: TenantOperation }) {
  const { locale, t } = useI18n();
  const progress = Math.min(100, Math.max(0, Number(tenant.progress_percent ?? 0)));
  const step = tenant.current_step ? stateLabel(tenant.current_step, t) : t(progress === 100 ? "platform.states.complete" : "platform.states.queued");
  return <div className={styles.progress}><span aria-hidden="true"><i style={{ inlineSize: `${progress}%` }} /></span><small>{formatNumber(progress / 100, locale, { style: "percent", maximumFractionDigits: 0 })} · {step}</small></div>;
}

function Status({ value, label }: { value: string; label?: string }) {
  const { t } = useI18n();
  const { tone: state } = platformState(value);
  const text = label ?? stateLabel(value, t);
  if (state === "neutral") return <Tag className={styles.statusPlain}>{text}</Tag>;
  if (state === "success") return <Tag className={styles.statusOk} hue="teal" icon="check">{text}</Tag>;
  return <Tag filled hue={state === "danger" ? "coral" : "amber"} icon={state === "danger" ? "alert" : "clock"}>{text}</Tag>;
}

function WorkspaceDialog({ busy, close, submit, feedback, operator, ownerIdRequired }: DialogProps & { operator: Operator; ownerIdRequired: boolean }) {
  const { locale, t } = useI18n();
  const [options, setOptions] = useState<TenantDeploymentOptions | "loading" | "failed">("loading");
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const deployment = typeof options === "object" ? options : undefined;
  const [step, setStep] = useState<1 | 2>(1);
  const firstField = useRef<HTMLInputElement>(null);
  const secondField = useRef<HTMLInputElement>(null);
  const moved = useRef(false);
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step === 1) { goTo(2); return; }
    const data = new FormData(event.currentTarget);
    submit({ name: String(data.get("name")), slug: String(data.get("slug")), retentionDays: Number(data.get("retentionDays")), owner: { ...(ownerIdRequired ? { oidcSubject: String(data.get("oidcSubject")) } : {}), email: String(data.get("email")), displayName: String(data.get("displayName")) }, deployment: { region: String(data.get("region")), resourceProfile: String(data.get("resourceProfile")), zammadVersion: String(data.get("zammadVersion")) } });
  }
  function goTo(next: 1 | 2) {
    moved.current = true;
    setStep(next);
  }
  useEffect(() => {
    if (moved.current) (step === 1 ? firstField : secondField).current?.focus();
  }, [step]);
  useEffect(() => {
    const controller = new AbortController();
    platformRequest<TenantDeploymentOptions>(operator, "tenants/deployment-options", { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setOptions(next); })
      .catch(() => { if (!controller.signal.aborted) setOptions("failed"); });
    return () => controller.abort();
  }, [operator, optionsAttempt]);
  // The second step stays disabled until the first is valid, so the browser never blocks on a hidden field.
  return <Dialog title={t("platform.dialog.workspace.title")} feedback={feedback} busy={busy} close={close}>{() => <form onSubmit={onSubmit}>
    <p className={styles.dialogStep} role="status">{t("operator.new.step", { step: formatNumber(step, locale), total: formatNumber(2, locale) })}</p>
    <fieldset className={styles.formGrid} hidden={step !== 1}>
      <legend className="wx-visually-hidden">{t("operator.new.company")}</legend>
      <label className={styles.wide}>{t("platform.form.workspaceName")}<input ref={firstField} data-modal-initial-focus name="name" required minLength={2} maxLength={120} placeholder={t("platform.form.workspaceNamePlaceholder")} /></label>
      <label className={styles.wide}>{t("platform.form.ownerName")}<input name="displayName" required maxLength={120} /></label>
      <label className={styles.wide}>{t("platform.form.ownerEmail")}<input dir="ltr" name="email" required type="email" maxLength={320} placeholder={t("operator.new.emailPlaceholder")} /></label>
      {ownerIdRequired ? null : <p className={styles.wide}>{t("operator.owner.help")}</p>}
    </fieldset>
    <fieldset className={`${styles.formGrid} ${styles.paired}`} hidden={step !== 2} disabled={step !== 2}>
      <legend className="wx-visually-hidden">{t("operator.workspace.setup")}</legend>
      <label className={styles.wide}>{t("platform.form.slug")}<input ref={secondField} dir="ltr" name="slug" required pattern={"[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?"} placeholder={t("platform.form.slugPlaceholder")} /></label>
      {ownerIdRequired ? <label className={styles.wide}>{t("platform.form.ownerOidc")}<input dir="ltr" name="oidcSubject" required maxLength={255} /></label> : null}
      <label>{t("platform.form.resourceProfile")}<select name="resourceProfile" required disabled={!deployment}>{deployment?.resourceProfiles.map((size) => <option key={size} value={size}>{t(`platform.resource.${size}`)}</option>)}</select></label>
      <label>{t("platform.form.region")}<select dir="ltr" name="region" required disabled={!deployment}>{deployment?.regions.map((region) => <option key={region} value={region}>{region}</option>)}</select></label>
      <label>{t("platform.form.zammadVersion")}<select dir="ltr" name="zammadVersion" required disabled={!deployment}>{deployment?.zammadVersions.map((version) => <option key={version} value={version}>{version}</option>)}</select></label>
      <label>{t("platform.form.retentionDays")}<input name="retentionDays" required type="number" min={1} max={3650} defaultValue={90} /></label>
    </fieldset>
    {step === 2 && options === "failed" ? <div className={styles.warningBox} role="alert"><span aria-hidden="true">!</span><p><b>{t("operator.new.optionsFailed")}</b><small>{t("operator.new.optionsFailedHelp")}</small><button type="button" className={styles.secondaryButton} onClick={() => { setOptions("loading"); setOptionsAttempt((attempt) => attempt + 1); }}>{t("platform.error.retry")}</button></p></div> : null}
    <footer className={`${styles.dialogActions} ${styles.wideActions}`}>{step === 2 ? <button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => goTo(1)}>{t("operator.new.back")}</button> : null}<button type="submit" className={styles.primaryButton} disabled={!busy && step === 2 && !deployment} {...busyButton(busy)}>{t(busy ? "platform.actions.submitting" : step === 1 ? "operator.new.next" : "platform.actions.startProvisioning")}</button></footer>
  </form>}</Dialog>;
}

function SupportDialog({ busy, close, submit, tenants, tenantId, feedback }: DialogProps & { tenants: TenantOperation[]; tenantId?: string }) {
  const { locale, t } = useI18n();
  function onSubmit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const data = new FormData(event.currentTarget); submit({ tenantId: String(data.get("tenantId")), reason: String(data.get("reason")), durationSeconds: Number(data.get("durationSeconds")) }); }
  return <Dialog title={t("platform.dialog.support.title")} feedback={feedback} busy={busy} close={close}>{(requestClose) => <form onSubmit={onSubmit}><div className={styles.formGrid}>
    <label className={styles.wide}>{t("platform.form.workspace")}<select name="tenantId" required defaultValue={tenantId ?? ""}><option value="" disabled>{t("platform.form.selectWorkspace")}</option>{tenants.map((tenant) => <option key={tenant.tenant_id} value={tenant.tenant_id}>{tenant.name}</option>)}</select></label>
    <label className={styles.wide}>{t("platform.form.operationalReason")}<textarea name="reason" required minLength={10} maxLength={500} placeholder={t("platform.form.supportReasonPlaceholder")} /></label>
    <label>{t("platform.form.requestedDuration")}<select name="durationSeconds" defaultValue="900"><option value="300">{formatDuration(300, locale)}</option><option value="900">{formatDuration(900, locale)}</option><option value="1800">{formatDuration(1800, locale)}</option><option value="3600">{formatDuration(3600, locale)}</option></select></label>
  </div><div className={styles.consentNote}><span aria-hidden="true">✓</span><p><b>{t("platform.dialog.support.consentTitle")}</b><small>{t("platform.dialog.support.consentDescription")}</small></p></div><DialogActions busy={busy} close={requestClose} action={t("platform.actions.sendRequest")} /></form>}</Dialog>;
}

function SuspendDialog({ busy, close, submit, tenant, feedback }: DialogProps & { tenant: TenantOperation }) {
  const { t } = useI18n();
  function onSubmit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); submit({ reason: String(new FormData(event.currentTarget).get("reason")) }); }
  return <Dialog title={<>{t("platform.dialog.suspend.titlePrefix")} <bdi dir="auto">{tenant.name}</bdi></>} feedback={feedback} busy={busy} close={close}>{(requestClose) => <form onSubmit={onSubmit}><div className={styles.warningBox}><span aria-hidden="true">!</span><p><b>{t("platform.dialog.suspend.warningTitle")}</b><small>{t("platform.dialog.suspend.warningDescription")}</small></p></div><div className={styles.formGrid}><label className={styles.wide}>{t("platform.form.suspensionReason")}<textarea name="reason" required minLength={3} maxLength={500} /></label></div><DialogActions busy={busy} close={requestClose} action={t("platform.actions.requestSuspension")} danger /></form>}</Dialog>;
}

function ResumeDialog({ busy, close, submit, tenant, feedback }: DialogProps & { tenant: TenantOperation }) {
  const { t } = useI18n();
  function onSubmit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); submit({ reason: String(new FormData(event.currentTarget).get("reason")) }); }
  return <Dialog title={<>{t("platform.dialog.resume.titlePrefix")} <bdi dir="auto">{tenant.name}</bdi></>} feedback={feedback} busy={busy} close={close}>{(requestClose) => <form onSubmit={onSubmit}><div className={styles.warningBox}><span aria-hidden="true">i</span><p><b>{t("platform.dialog.resume.warningTitle")}</b><small>{t("platform.dialog.resume.warningDescription")}</small></p></div><div className={styles.formGrid}><label className={styles.wide}>{t("platform.form.reactivationReason")}<textarea name="reason" required minLength={3} maxLength={500} placeholder={t("platform.form.reactivationPlaceholder")} /></label></div><DialogActions busy={busy} close={requestClose} action={t("platform.actions.requestReactivation")} /></form>}</Dialog>;
}

function WorkerModeDialog({ busy, close, submit, worker, feedback }: DialogProps & { worker: PlatformOverview["workers"][number] }) {
  const { t } = useI18n(); const targetState = worker.lifecycle_state === "ACTIVE" ? "DRAINING" : "ACTIVE"; const draining = targetState === "DRAINING";
  function onSubmit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); submit({ version: Number(worker.version), lifecycleState: targetState, rolloutMode: worker.rollout_mode, ...(worker.rollout_mode === "CANARY" ? { canarySessionLimit: worker.canary_session_limit } : {}), reason: String(new FormData(event.currentTarget).get("reason")) }); }
  return <Dialog title={<>{t(draining ? "platform.dialog.worker.drainPrefix" : "platform.dialog.worker.reactivatePrefix")} <bdi className={styles.identifier} dir="ltr">{worker.worker_key}</bdi></>} feedback={feedback} busy={busy} close={close}>{(requestClose) => <form onSubmit={onSubmit}><div className={styles.warningBox}><span aria-hidden="true">i</span><p><b>{t(draining ? "platform.dialog.worker.drainTitle" : "platform.dialog.worker.reactivateTitle")}</b><small>{t("platform.dialog.worker.description")}</small></p></div><div className={styles.formGrid}><label className={styles.wide}>{t("platform.form.operationalReason")}<textarea name="reason" required minLength={3} maxLength={500} placeholder={t(draining ? "platform.form.drainPlaceholder" : "platform.form.workerReactivatePlaceholder")} /></label></div><DialogActions busy={busy} close={requestClose} action={t(draining ? "platform.actions.beginDrain" : "platform.actions.reactivateWorker")} danger={draining} /></form>}</Dialog>;
}

function UsageDrawer({ usage, close }: { usage: TenantUsage; close: () => void }) {
  const { locale, t } = useI18n();
  const estimatedByCurrency = new Map<string, number>();
  for (const row of usage.usage) {
    if (row.currency === "UNPRICED") continue;
    estimatedByCurrency.set(row.currency, (estimatedByCurrency.get(row.currency) ?? 0) + number(row.estimated_cost_micros));
  }
  return <ModalDialog close={close} className={`${styles.backdrop} ${styles.drawerBackdrop}`} aria-labelledby="usage-title"><aside className={styles.drawer}><header><div><p className={styles.eyebrow}>{t("platform.usage.eyebrow")}</p><h2 id="usage-title" dir="auto">{usage.tenant.name}</h2><p>{formatDateTime(usage.from, locale, { dateStyle: "medium" })} – {formatDateTime(usage.to, locale, { dateStyle: "medium" })}</p></div><button type="button" aria-label={t("platform.actions.closeUsage")} onClick={close}><span aria-hidden="true">×</span></button></header><div className={styles.usageSummary}><span><small>{t("platform.usage.estimatedCost")}</small><b className={styles.currencyTotals}>{estimatedByCurrency.size ? [...estimatedByCurrency].map(([currency, estimated]) => <bdi dir="ltr" key={currency}>{formatMicros(estimated, currency, locale)}</bdi>) : t("platform.usage.noPricedCost")}</b></span><span><small>{t("platform.usage.meterFamilies")}</small><b>{formatNumber(usage.usage.length, locale)}</b></span><span><small>{t("platform.usage.advisoryQuotas")}</small><b>{formatNumber(usage.quotas.length, locale)}</b></span></div><div className={styles.usageList}>{usage.usage.map((row) => <article key={`${row.meter}-${row.currency}`}><span><b>{stateLabel(row.meter, t)}</b><small>{t("platform.usage.idempotentEvents", { count: formatNumber(number(row.event_count), locale) })}</small></span><span><b>{formatQuantity(row.quantity, locale)}</b><small>{row.currency === "UNPRICED" ? t("platform.usage.rateMissing") : formatMicros(Number(row.estimated_cost_micros), row.currency, locale)}</small></span></article>)}{!usage.usage.length ? <div className={styles.empty}>{t("platform.usage.empty")}</div> : null}</div><section className={styles.quotaSection}><h3>{t("platform.usage.quotaPosture")}</h3>{usage.quotas.map((quota) => <div key={quota.id}><span><b>{stateLabel(quota.meter, t)}</b><small>{t("platform.usage.observeOnly", { period: stateLabel(quota.period, t) })}</small></span><span><b>{formatQuantity(quota.soft_limit, locale)}</b><small>{quota.hard_limit ? t("platform.usage.hardLimit", { limit: formatQuantity(quota.hard_limit, locale) }) : t("platform.usage.noHardLimit")}</small></span></div>)}{!usage.quotas.length ? <p>{t("platform.usage.noQuotas")}</p> : null}</section></aside></ModalDialog>;
}

function canCancelSupport(request: PlatformSupportAccessRequest) {
  return request.is_requester === true && (request.state === "PENDING" || request.state === "APPROVED");
}

function SupportInspectionDrawer({ code, inspection, busy, feedback, close, cancel }: { code: string; inspection: SupportInspection; busy: boolean; feedback?: string; close: () => void; cancel: () => Promise<void> }) {
  const { locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  const [confirmCancel, setConfirmCancel] = useState(inspection.ending ?? false);
  const request = inspection.request;
  const cancelable = canCancelSupport(request);
  const overview = inspection.overview;
  async function submitCancellation() {
    await cancel();
    setConfirmCancel(false);
  }
  return <ModalDialog close={busy ? () => {} : close} className={`${styles.backdrop} ${styles.drawerBackdrop}`} aria-labelledby="support-inspection-title"><aside className={styles.drawer}><header><div><h2 id="support-inspection-title" dir="auto">{request.tenant_name ?? t("platform.support.workspaceFallback")}</h2><p><bdi dir="ltr">#{code}</bdi> · {t("platform.support.requested", { time: formatRelativeTime(request.requested_at, locale, renderedAt) })}</p></div><button type="button" disabled={busy} aria-label={t("platform.actions.closeSupport")} onClick={close}><span aria-hidden="true">×</span></button></header>{feedback ? <div className={styles.dialogFeedback} role="alert">{feedback}</div> : null}<div className={styles.usageSummary}><span><small>{t("platform.support.state")}</small><Status value={request.state} /></span><span><small>{t("platform.support.duration")}</small><b>{formatDuration(number(request.requested_duration_seconds ?? 0), locale)}</b></span><span><small>{t(request.state === "APPROVED" ? "platform.support.accessExpires" : "platform.support.requestExpires")}</small><b>{formatDateTime(request.state === "APPROVED" && request.access_expires_at ? request.access_expires_at : request.request_expires_at, locale, { dateStyle: "medium", timeStyle: "short" })}</b></span></div>
    {request.is_requester === true && request.reason ? <section className={styles.detailSection}><h3>{t("platform.support.reason")}</h3><p dir="auto">{request.reason}</p></section> : null}
    {request.is_requester !== true ? <section className={styles.detailSection}><p>{t("platform.support.readOnly")}</p></section> : overview ? <section className={styles.detailSection}><h3>{t("platform.support.authorizedMetadata")}</h3><dl className={styles.detailGrid}><div><dt>{t("platform.support.tenantState")}</dt><dd><Status value={overview.tenant.state} /></dd></div><div><dt>{t("platform.states.zammad")}</dt><dd><Status value={overview.zammad?.state ?? "UNKNOWN"} /></dd></div><div><dt>{t("platform.support.provisioningState")}</dt><dd><Status value={overview.provisioning?.status ?? "UNKNOWN"} /></dd></div><div><dt>{t("platform.support.connections")}</dt><dd>{formatNumber(overview.connections.length, locale)}</dd></div><div><dt>{t("platform.support.deliveries")}</dt><dd>{formatNumber(recordTotal(overview.delivery_summary), locale)}</dd></div><div><dt>{t("platform.support.inboundEvents")}</dt><dd>{formatNumber(recordTotal(overview.inbound_summary), locale)}</dd></div></dl></section> : request.state === "APPROVED" && inspection.overviewUnavailable ? <div className={styles.dialogFeedback} role="alert">{t("platform.support.overviewUnavailable")}</div> : <section className={styles.detailSection}><h3>{t("platform.support.authorization")}</h3><p>{t(request.state === "PENDING" ? "platform.support.awaitingApproval" : "platform.support.inactive")}</p></section>}{confirmCancel && cancelable ? <InlineConfirmation busy={busy} className={styles.supportConfirmation} aria-labelledby="platform-support-cancel-title" cancel={() => setConfirmCancel(false)}><div><b id="platform-support-cancel-title">{t(request.state === "APPROVED" ? "platform.support.endConfirmTitle" : "platform.support.cancelConfirmTitle")}</b><p>{t(request.state === "APPROVED" ? "platform.support.endConfirmBody" : "platform.support.cancelConfirmBody")}</p></div><div><button type="button" className={styles.secondaryButton} data-inline-confirm-initial-focus disabled={busy} onClick={() => setConfirmCancel(false)}>{t("platform.actions.keepSupport")}</button><button type="button" className={styles.dangerButton} {...busyButton(busy)} onClick={() => void submitCancellation()}>{busy ? t("platform.actions.submitting") : t(request.state === "APPROVED" ? "platform.actions.endSupport" : "platform.actions.cancelSupport")}</button></div></InlineConfirmation> : <footer className={styles.drawerActions}><button type="button" className={styles.secondaryButton} disabled={busy} onClick={close}>{t("platform.actions.close")}</button>{cancelable ? <button type="button" className={styles.dangerButton} disabled={busy} onClick={() => setConfirmCancel(true)}>{t(request.state === "APPROVED" ? "platform.actions.endSupport" : "platform.actions.cancelSupport")}</button> : null}</footer>}</aside></ModalDialog>;
}

async function loadTenantPages(operator: Operator, query: string, state: string, pageCount: number, signal?: AbortSignal) {
  const items: TenantOperation[] = [];
  let page = await platformRequest<TenantOperationsPage>(operator, tenantListPath(query, state), { signal });
  items.push(...page.items);
  for (let index = 1; index < pageCount && page.next_cursor; index += 1) {
    page = await platformRequest<TenantOperationsPage>(operator, tenantListPath(query, state, page.next_cursor), { signal });
    items.push(...page.items);
  }
  return { ...page, items };
}

function tenantListPath(query: string, state: string, cursor?: string) {
  const parameters = new URLSearchParams({ limit: "50" });
  if (query.trim()) parameters.set("query", query.trim());
  if (state) parameters.set("state", state);
  if (cursor) parameters.set("cursor", cursor);
  return `operations/tenants?${parameters}`;
}

type Translator = (key: string, values?: Record<string, string | number>) => string;
function stateLabel(value: string, t: Translator) {
  const { key } = platformState(value);
  return key ? t(key) : t("platform.states.unavailable");
}
function failureStatus(failure: unknown) { return failure && typeof failure === "object" && "status" in failure ? failure.status : null; }
function number(value: number | string) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0; }
function formatQuantity(value: string, locale: "en" | "ar") { const parsed = Number(value); return Number.isFinite(parsed) ? formatNumber(parsed, locale, { maximumFractionDigits: 2, notation: parsed > 999_999 ? "compact" : "standard" }) : value; }
function formatMicros(value: number, currency: string, locale: "en" | "ar") { return formatCurrency(value / 1_000_000, currency === "USD" ? "USD" : "SAR", locale); }
function recordTotal(value: Record<string, number | string>) { return Object.values(value).reduce<number>((total, entry) => total + number(entry), 0); }
function monthCostSummary(rows: PlatformOverview["month_cost_summary"], locale: "en" | "ar", t: Translator) {
  const priced = rows.filter((row) => row.currency === "SAR" || row.currency === "USD").map((row) => formatMicros(number(row.estimated_cost_micros), row.currency, locale));
  const unpriced = rows.reduce<number>((total, row) => total + number(row.unpriced_quantity), 0);
  return { cost: priced.length ? priced.join(" · ") : t("platform.usage.noPricedCost"), unpriced: formatQuantity(String(unpriced), locale) };
}
