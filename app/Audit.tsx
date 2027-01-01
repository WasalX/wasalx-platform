"use client";
import { Fragment, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import { MarketingIcon } from "./MarketingIcon";
import { useI18n, useRelativeClock } from "./I18nProvider";
import { formatDateTime, formatInitials, formatNumber } from "../lib/i18n/format.ts";
import { AUDIT_ACTOR_GROUPS, AUDIT_AREAS, auditArea, type AuditArea } from "../packages/core/src/audit-areas.ts";
import { isAuditActor, matchesAuditFilter, type AuditFilter, type AuditPerson } from "../lib/audit-filter.ts";
import { AuditChanges, auditChanges } from "./AuditChanges";
import styles from "./Audit.module.css";
import { Avatar, Card, EmptyNote } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { PageActions } from "./PageActions";
import { operatorFailureMessage, operatorLocalFailure } from "../lib/operator-ui.ts";
import { isAbortError } from "../lib/bot-conversations";
import { createAbortableRequestFence, spacerItemStyle, useDebouncedValue, useTableWindow } from "./table-window";
import { type RecordRow, type TenantTranslator, apiError, exactTime, isOpaqueIdentifier, NativeDateField, Toolbar } from "./tenant-ui";
import { isCurrentUrlView, normalizeUrlQueryValue, readUrlEnumParam, readUrlQueryParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";

const AUDIT_FILTERS = ["relevant", "all"] as const;
const AUDIT_PERIODS = ["any", "7", "30", "90", "custom"] as const;
const DAY = 86_400_000;
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/u;

type AuditView = { routine: boolean; area: "all" | AuditArea; actor: string; action: string; outcome: "" | "SUCCESS" | "DENIED" | "FAILED"; targetType: string; targetId: string; period: typeof AUDIT_PERIODS[number]; from: string; to: string };
const DEFAULT_VIEW: AuditView = { routine: false, area: "all", actor: "all", action: "", outcome: "", targetType: "", targetId: "", period: "any", from: "", to: "" };

const localDate = (date: Date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");

/** A chosen day means that day where the reader is; the last day is included whole. */
function dayStart(value: string, daysLater = 0) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year!, month! - 1, day! + daysLater).toISOString();
}

const isActorGroup = (actor: string) => AUDIT_ACTOR_GROUPS.some((group) => group === actor);

function auditFilter(view: AuditView, now: number): AuditFilter {
  const filter: AuditFilter = {};
  if (view.area !== "all") filter.area = view.area;
  if (view.actor !== "all") filter.actor = view.actor;
  if (view.action) filter.action = view.action;
  if (view.outcome) filter.outcome = view.outcome;
  if (view.targetType) filter.targetType = view.targetType;
  if (view.targetId) filter.targetId = view.targetId;
  if (view.period === "custom") {
    if (view.from) filter.from = dayStart(view.from);
    if (view.to) filter.to = dayStart(view.to, 1);
  } else if (view.period !== "any") filter.from = new Date(now - Number(view.period) * DAY).toISOString();
  return filter;
}

function readAuditView(params: URLSearchParams): AuditView {
  const actor = readUrlQueryParam(params, "actor").toLowerCase();
  const date = (key: string) => LOCAL_DATE.test(params.get(key) ?? "") ? params.get(key)! : "";
  const period = readUrlEnumParam(params, "period", AUDIT_PERIODS, "any");
  const [from, to] = period === "custom" ? [date("from"), date("to")] : ["", ""];
  return {
    routine: readUrlEnumParam(params, "filter", AUDIT_FILTERS, "relevant") === "all",
    area: readUrlEnumParam(params, "area", ["all", ...AUDIT_AREAS] as const, "all"),
    actor: isAuditActor(actor) ? actor : "all",
    action: readUrlQueryParam(params, "action"),
    outcome: (readUrlQueryParam(params, "outcome") as AuditView["outcome"]) || "",
    targetType: readUrlQueryParam(params, "targetType"),
    targetId: readUrlQueryParam(params, "targetId"),
    period,
    from,
    to: from && to && to < from ? "" : to,
  };
}

function friendlyAuditAction(value: unknown, t: TenantTranslator) {
  const action = String(value ?? "");
  if (action === "connection.reauth_requested") return t("tenant.audit.action.connectionReauthentication");
  if (action === "connection.meta_number_released") return t("tenant.audit.action.metaNumberReleased");
  if (action === "delivery.retry_scheduled") return t("tenant.audit.action.deliveryRetryScheduled");
  if (action === "developer.api_key_rotated") return `${t("developer.keys.rotate")} ${t("developer.keys.key")}`;
  if (action === "bot_action.qualification_queued") return t("tenant.audit.action.pluginActionTested");
  const knownAction = ({
    "bot_action.created": "tenant.audit.action.pluginActionCreated",
    "bot_action.updated": "tenant.audit.action.pluginActionUpdated",
    "bot_action.restored": "tenant.audit.action.pluginActionRestored",
    "bot_action.credential_staged": "tenant.audit.action.pluginCredentialPrepared",
    "group_workspace.ticket_linked": "tenant.audit.action.groupTicketLinked",
    "group_workspace.read": "tenant.audit.action.groupRead",
    "group_workspace.message_queued": "tenant.audit.action.groupMessageQueued",
    "group_workspace.reaction_queued": "tenant.audit.action.groupReactionQueued",
    "group_workspace.reaction_removal_queued": "tenant.audit.action.groupReactionRemovalQueued",
    "workspace_email.route_pinned": "tenant.audit.action.mailRoutePinned",
    "workspace_email.route_applied": "tenant.audit.action.mailRouteApplied",
    "workspace_email.route_manually_overridden": "tenant.audit.action.mailRouteOverridden",
    "delivery.retry_requested_from_workspace": "tenant.audit.action.workspaceDeliveryRetry",
  } as Record<string, string>)[action];
  if (knownAction) return t(knownAction);
  const messageKey = [
    "auditLog.action.account.sign_in_created",
    "auditLog.action.account.name_changed",
    "auditLog.action.account.sessions_ended",
    "auditLog.action.account.authenticator_removed",
    "auditLog.action.account.password_changed",
    "auditLog.action.account.authenticator_added",
    "auditLog.action.team.membership_updated",
    "auditLog.action.team.membership_removed",
    "auditLog.action.team.invitation_created",
    "auditLog.action.team.invitation_resent",
    "auditLog.action.team.invitation_revoked",
    "auditLog.action.team.invitation_expired",
    "auditLog.action.team.service_access_changed",
    "auditLog.action.team.support_team_changed",
    "auditLog.action.support_access.approved",
    "auditLog.action.support_access.denied",
    "auditLog.action.support_access.revoked",
    "auditLog.action.settings.workspace_updated",
    "auditLog.action.settings.workspace_logo_changed",
    "auditLog.action.settings.workspace_logo_removed",
    "auditLog.action.settings.company_sign_in_saved",
    "auditLog.action.settings.company_sign_in_removed",
    "auditLog.action.settings.company_sign_in_required",
    "auditLog.action.settings.company_sign_in_made_optional",
    "auditLog.action.settings.sign_in_domain_added",
    "auditLog.action.settings.sign_in_domain_verified",
    "auditLog.action.settings.sign_in_domain_removed",
    "auditLog.action.settings.conversation_setup_changed",
    "auditLog.action.settings.customer_email_changed",
    "auditLog.action.notification.preference_updated",
    "auditLog.action.privacy.retention_policy_updated",
    "auditLog.action.privacy.export_requested",
    "auditLog.action.privacy.export_downloaded",
    "auditLog.action.privacy.deletion_requested",
    "auditLog.action.privacy.request_deadline_extended",
    "auditLog.action.privacy.legal_hold_created",
    "auditLog.action.privacy.legal_hold_released",
    "auditLog.action.privacy.legal_hold_expired",
    "auditLog.action.connection.created",
    "auditLog.action.connection.auth_qr_viewed",
    "auditLog.action.connection.meta_credential_rotated",
    "auditLog.action.group.activated",
    "auditLog.action.group.paused",
    "auditLog.action.group.binding_updated",
    "auditLog.action.group.meta_invite_link_viewed",
    "auditLog.action.group_workspace.access_granted",
    "auditLog.action.group_workspace.access_revoked",
    "auditLog.action.group_workspace.details_updated",
    "auditLog.action.group_workspace.note_added",
    "auditLog.action.rule_set.created",
    "auditLog.action.rule_set.cloned",
    "auditLog.action.rule_set.activated",
    "auditLog.action.rule_set.rolled_back",
    "auditLog.action.bot_flow.created",
    "auditLog.action.bot_flow.cloned",
    "auditLog.action.bot_flow.assigned",
    "auditLog.action.bot_flow.activated",
    "auditLog.action.bot_assignment.paused",
    "auditLog.action.bot_assignment.resumed",
    "auditLog.action.delivery.content_revealed",
    "auditLog.action.delivery.retry_requested",
    "auditLog.action.client_routing.created",
    "auditLog.action.client_routing.activated",
    "auditLog.action.developer.api_key_created",
    "auditLog.action.developer.api_key_revoked",
    "auditLog.action.developer.webhook_dlq_replayed",
    "auditLog.action.developer.webhook_circuit_reset",
    "auditLog.action.developer.webhook_created",
    "auditLog.action.developer.webhook_updated",
    "auditLog.action.developer.webhook_deleted",
    "auditLog.action.developer.webhook_secret_replaced",
    "auditLog.action.developer.webhook_event_resent",
    "auditLog.action.review.resolved",
    "auditLog.action.review.discarded",
    "auditLog.action.meta.statement.exported",
    "auditLog.action.meta.cost.exported",
    "auditLog.action.audit.exported",
    "auditLog.action.metering.quota_changed",
    "auditLog.action.support_access.requested",
    "auditLog.action.support_access.cancelled",
    "auditLog.action.support_access.metadata_inspected",
    "auditLog.action.support_access.expired",
    "auditLog.action.tenant.suspension_requested",
    "auditLog.action.tenant.resumption_requested",
    "auditLog.action.team.invitation_accepted",
    "auditLog.action.team.invitation_teams_given",
    "auditLog.action.billing.plan_changed",
    "auditLog.action.billing.subscription_cancelled",
    "auditLog.action.billing.subscription_ended",
    "auditLog.action.billing.subscription_renewed",
    "auditLog.action.billing.details_updated",
    "auditLog.action.billing.payment_recorded",
    "auditLog.action.billing.invoice_voided",
    "auditLog.action.billing.invoice_downloaded",
    "auditLog.action.billing.invoices_exported",
    "auditLog.action.platform.feature_access_changed",
    "auditLog.action.workspace.closing_requested",
    "auditLog.action.workspace.closing_cancelled",
    "auditLog.action.workspace.closing_retried",
    "auditLog.action.workspace.grace_period_started",
    "auditLog.action.workspace.deletion_started",
    "auditLog.action.workspace.data_deleted",
    "auditLog.action.workspace.storage_removal_blocked",
    "auditLog.action.workspace.turned_off",
    "auditLog.action.workspace.closed",
  ].find((key) => key === `auditLog.action.${action}`);
  if (messageKey) return t(messageKey);
  const auditCategoryMessages = {
    team: "tenant.audit.category.team",
    invitation: "tenant.audit.category.invitation",
    support: "tenant.audit.category.support",
    settings: "tenant.audit.category.settings",
    privacy: "tenant.audit.category.privacy",
    connection: "tenant.audit.category.connection",
    group: "tenant.audit.category.group",
    routing: "tenant.audit.category.routing",
    rule: "tenant.audit.category.rule",
    bot: "tenant.audit.category.bot",
    plugin: "tenant.audit.category.plugin",
    case: "tenant.audit.category.case",
    delivery: "tenant.audit.category.delivery",
    review: "tenant.audit.category.review",
    workspaceIntegration: "tenant.audit.category.workspaceIntegration",
    billing: "tenant.audit.category.billing",
    release: "tenant.audit.category.release",
    account: "tenant.audit.category.account",
    platform: "tenant.audit.category.platform",
    developer: "tenant.audit.category.developer",
    notification: "tenant.audit.category.notification",
    template: "tenant.audit.category.template",
    audit: "tenant.audit.category.audit",
    workspace: "tenant.audit.category.workspace",
  } as const satisfies Record<AuditArea, string>;
  return t(auditCategoryMessages[auditArea(action)]);
}

const AUDIT_CATEGORY_LABELS = {
  team: "auditLog.area.team",
  invitation: "auditLog.area.invitation",
  support: "auditLog.area.support",
  settings: "auditLog.area.settings",
  privacy: "auditLog.area.privacy",
  connection: "auditLog.area.connection",
  group: "auditLog.area.group",
  routing: "auditLog.area.routing",
  rule: "auditLog.area.rule",
  bot: "auditLog.area.bot",
  plugin: "auditLog.area.plugin",
  case: "auditLog.area.case",
  delivery: "auditLog.area.delivery",
  review: "auditLog.area.review",
  workspaceIntegration: "auditLog.area.integration",
  billing: "auditLog.area.billing",
  release: "auditLog.area.release",
  account: "auditLog.area.account",
  platform: "auditLog.area.platform",
  developer: "auditLog.area.developer",
  notification: "auditLog.area.notification",
  template: "auditLog.area.template",
  audit: "auditLog.area.audit",
  workspace: "auditLog.area.workspace",
} as const satisfies Record<AuditArea, string>;

/** The calendar day in the reader's time zone; "" until that zone is known. */
function auditDay(value: unknown) {
  const date = new Date(typeof value === "number" ? value : String(value ?? ""));
  return Number.isNaN(date.getTime()) ? "" : formatDateTime(date, "en", { year: "numeric", month: "2-digit", day: "2-digit" });
}

export function Audit({ rows, showDiagnostics, canExport }: { rows: RecordRow[]; showDiagnostics: boolean; canExport: boolean }) {
  const { locale, t } = useI18n();
  const now = useRelativeClock();
  const [entries, setEntries] = useState(rows);
  const [query, setQueryState] = useState("");
  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    const normalized = normalizeUrlQueryValue(value);
    syncUrlViewParams({ q: normalized || null }, "audit");
  }, []);
  const [view, setView] = useState(DEFAULT_VIEW);
  const [people, setPeople] = useState<AuditPerson[]>([]);
  const [canLoadOlder, setCanLoadOlder] = useState(rows.length === 100);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadedOlder, setLoadedOlder] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  const [exportOpen, setExportOpen] = useState(false);
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [limit, setLimit] = useState("5000");
  const [exportFormat, setExportFormat] = useState<"csv" | "json">("csv");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [scopeReady, setScopeReady] = useState(false);
  const [scopeLoading, setScopeLoading] = useState(false);
  const viewRef = useRef(DEFAULT_VIEW);
  const scopeRequestRef = useRef<AbortController | null>(null);
  const olderFence = useRef(createAbortableRequestFence());
  const scopeSeqRef = useRef(0);
  const loadView = useCallback(async (next: AuditView, syncUrl: boolean) => {
    const sequence = ++scopeSeqRef.current;
    scopeRequestRef.current?.abort();
    olderFence.current.invalidate();
    setLoadingOlder(false);
    const controller = new AbortController();
    scopeRequestRef.current = controller;
    setScopeLoading(true);
    setLoadError(null);
    try {
      const query = new URLSearchParams({ routine: next.routine ? "include" : "exclude", ...auditFilter(next, Date.now()) });
      const response = await fetch(`/api/audit?${query}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const replacement = await response.json() as RecordRow[];
      if (controller.signal.aborted || scopeSeqRef.current !== sequence) return;
      setEntries(replacement);
      setCanLoadOlder(replacement.length === 100);
      setLoadedOlder(false);
      viewRef.current = next;
      setView(next);
      if (syncUrl) {
        syncUrlViewParams({
          filter: next.routine ? "all" : null,
          area: next.area === "all" ? null : next.area,
          actor: next.actor === "all" ? null : next.actor,
          action: next.action || null,
          outcome: next.outcome || null,
          targetType: next.targetType || null,
          targetId: next.targetId || null,
          period: next.period === "any" ? null : next.period,
          from: next.from || null,
          to: next.to || null,
        }, "audit");
      }
    } catch (problem) {
      if (isAbortError(problem) || scopeSeqRef.current !== sequence) return;
      setLoadError(t("tenant.audit.errors.refresh"));
    } finally {
      if (scopeSeqRef.current === sequence) {
        scopeRequestRef.current = null;
        setScopeLoading(false);
      }
    }
  }, [t]);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/audit/people", { cache: "no-store", signal: controller.signal });
        if (response.ok) setPeople(await response.json() as AuditPerson[]);
      } catch { /* The log still filters by everything else when the names cannot be read. */ }
    })();
    return () => controller.abort();
  }, []);
  useEffect(() => {
    let active = true;
    const older = olderFence.current;
    const restoreUrlState = () => {
      if (!active) return;
      const search = readWindowSearch();
      const params = new URLSearchParams(search);
      if (!isCurrentUrlView(params, "audit")) return;
      const nextFilter = readUrlEnumParam(params, "filter", AUDIT_FILTERS, "relevant");
      const urlQuery = readUrlQueryParam(params, "q");
      setQueryState(urlQuery);
      const cleanup: Record<string, string | null> = {};
      if (params.has("filter") && nextFilter === "relevant") cleanup.filter = null;
      if (params.has("q") && !urlQuery) cleanup.q = null;
      if (Object.keys(cleanup).length) syncUrlViewParams(cleanup, "audit");
      const next = readAuditView(params);
      if (JSON.stringify(next) !== JSON.stringify(viewRef.current)) {
        void loadView(next, false);
      } else if (scopeRequestRef.current) {
        scopeSeqRef.current += 1;
        scopeRequestRef.current.abort();
        scopeRequestRef.current = null;
        setScopeLoading(false);
      }
    };
    queueMicrotask(restoreUrlState);
    window.addEventListener("popstate", restoreUrlState);
    return () => {
      active = false;
      scopeRequestRef.current?.abort();
      older.invalidate();
      window.removeEventListener("popstate", restoreUrlState);
    };
  }, [loadView]);
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setEntries((current) => {
        const incoming = new Set(rows.map((row) => String(row.id)));
        return [...rows, ...current.filter((row) => !incoming.has(String(row.id)))];
      });
      // The server-rendered select cannot apply a scope change before Audit hydrates.
      setScopeReady(true);
    });
    return () => { cancelled = true; };
  }, [rows]);
  const presentationCache = useMemo(
    () => ({ showDiagnostics, t, map: new WeakMap<RecordRow, AuditPresentation>() }),
    [showDiagnostics, t],
  );
  const presentation = useCallback((row: RecordRow): AuditPresentation => {
    const cached = presentationCache.map.get(row);
    if (cached) return cached;
    const action = String(row.action ?? "");
    const detail = String(row.detail ?? "");
    const target = String(row.target ?? "");
    const actorType = String(row.actor_type ?? "");
    const human = ["USER", "WORKSPACE_USER", "WORKSPACE_AGENT", "PLATFORM_OPERATOR"].includes(actorType);
    const displayName = actorType === "USER" ? String(row.actor_display_name ?? row.actor ?? "").trim() : "";
    const actorName = human
      ? displayName && !isOpaqueIdentifier(displayName) ? displayName : t(actorType === "PLATFORM_OPERATOR" ? "tenant.audit.actor.support" : actorType === "WORKSPACE_AGENT" ? "tenant.audit.actor.agent" : "tenant.audit.actor.member")
      : t("tenant.audit.actor.automation");
    const actorId = String(row.actor_id ?? "");
    const visibleDetail = detail && detail !== action && !isOpaqueIdentifier(detail) ? detail : "";
    const visibleTarget = visibleDetail && !isOpaqueIdentifier(target) ? target : "";
    const result: AuditPresentation = {
      action: friendlyAuditAction(action, t),
      actor: actorName,
      detail: visibleDetail,
      target: visibleTarget,
      // Only auditors get the raw references, folded under each row.
      personReference: showDiagnostics && actorId !== actorName ? actorId : "",
      recordReference: showDiagnostics && target !== visibleTarget ? target : "",
      detailReference: showDiagnostics && detail !== action && detail !== visibleDetail ? detail : "",
    };
    presentationCache.map.set(row, result);
    return result;
  }, [presentationCache, showDiagnostics, t]);
  const debouncedQuery = useDebouncedValue(query, 120);
  const deferredQuery = useDeferredValue(debouncedQuery);
  const activeFilter = useMemo(() => auditFilter(view, now), [now, view]);
  const normalizedQuery = deferredQuery.trim().toLocaleLowerCase(locale);
  // A background refresh adds the newest events unfiltered, so the page applies its filters again.
  const filteredEntries = useMemo(() => {
    const filteredEntries = entries.filter((row) => matchesAuditFilter(row, activeFilter)
      && (!normalizedQuery || Object.values(presentation(row)).some((value) => value.toLocaleLowerCase(locale).includes(normalizedQuery))));
    return filteredEntries;
  }, [activeFilter, entries, locale, normalizedQuery, presentation]);
  const {
    bindContainer,
    startIndex,
    endIndex,
    topHeight,
    bottomHeight,
    virtualized,
  } = useTableWindow<HTMLDivElement>({
    count: filteredEntries.length,
    rowHeight: 72,
    mobileRowHeight: 96,
    overscan: 8,
    headerRows: 0,
  });
  const hasServerFilters = Boolean(view.area !== "all" || view.actor !== "all" || view.action || view.outcome || view.targetType || view.targetId || view.period !== "any");
  const hasActiveFilters = Boolean(query.trim() || hasServerFilters);
  const currentDay = auditDay(now);
  const yesterday = auditDay(now - 86_400_000);
  const dayTitle = (row: RecordRow, day: string) =>
    day === currentDay ? t("auditLog.today") : day === yesterday ? t("auditLog.yesterday")
      : formatDateTime(new Date(String(row.created_at)), locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  // Rows arrive newest first, so each day is one run of rows within the visible window.
  const { days, rowPositions } = useMemo(() => {
    const days: { day: string; rows: RecordRow[] }[] = [];
    const rowPositions = new WeakMap<RecordRow, number>();
    let seen = 0;
    for (const row of filteredEntries) {
      const pos = ++seen;
      if (virtualized && (pos <= startIndex || pos > endIndex)) continue;
      const day = auditDay(row.created_at);
      if (days.at(-1)?.day === day) days.at(-1)!.rows.push(row);
      else days.push({ day, rows: [row] });
      rowPositions.set(row, pos);
    }
    return { days, rowPositions };
  }, [endIndex, filteredEntries, startIndex, virtualized]);
  const clearFilters = () => {
    setQuery("");
    if (hasServerFilters) void loadView({ ...DEFAULT_VIEW, routine: view.routine }, true);
  };
  const loadOlder = async () => {
    const last = entries.at(-1);
    if (!last || loadingOlder) return;
    const sequence = scopeSeqRef.current;
    const request = olderFence.current.begin();
    setLoadingOlder(true);
    setLoadError(null);
    try {
      const query = new URLSearchParams({ cursor: String(last.created_at), cursorId: String(last.id), routine: view.routine ? "include" : "exclude", ...auditFilter(view, Date.now()) });
      const response = await fetch(`/api/audit?${query}`, { cache: "no-store", signal: request.signal });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = await response.json() as RecordRow[];
      // The filters changed while this page was loading, so it belongs to another list.
      if (scopeSeqRef.current !== sequence || !request.isCurrent()) return;
      setEntries((current) => {
        const known = new Set(current.map((row) => String(row.id)));
        return [...current, ...next.filter((row) => !known.has(String(row.id)))];
      });
      setCanLoadOlder(next.length === 100);
      setLoadedOlder(true);
    } catch (problem) {
      if (isAbortError(problem) || scopeSeqRef.current !== sequence || !request.isCurrent()) return;
      setLoadError(t("tenant.audit.errors.loadOlder"));
    } finally {
      if (request.isCurrent()) setLoadingOlder(false);
    }
  };
  const changeView = (change: Partial<AuditView>) => void loadView({ ...view, ...change }, true);
  const openExport = () => {
    // Start from the period on the page; the export itself uses whole UTC days.
    const { from: since, to: until } = auditFilter(view, Date.now());
    if (since) setFrom(since.slice(0, 10));
    if (until) setTo(new Date(Math.min(Date.parse(until) - 1, Date.now())).toISOString().slice(0, 10));
    setExportError(null);
    setExportOpen(true);
  };
  const exportCsv = async (event: React.FormEvent) => {
    event.preventDefault();
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    setExportNotice(null);
    try {
      const query = new URLSearchParams({
        from: new Date(`${from}T00:00:00.000Z`).toISOString(),
        to: new Date(`${to}T23:59:59.999Z`).toISOString(),
        limit,
        format: exportFormat,
        ...(view.area === "all" ? {} : { area: view.area }),
        ...(view.actor === "all" ? {} : { actor: view.actor }),
        ...(view.action ? { action: view.action } : {}),
        ...(view.outcome ? { outcome: view.outcome } : {}),
        ...(view.targetType ? { targetType: view.targetType } : {}),
        ...(view.targetId ? { targetId: view.targetId } : {}),
      });
      const response = await fetch(`/api/audit/export?${query}`, { cache: "no-store" });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition");
      const filename = disposition?.match(/filename="([A-Za-z0-9._-]+)"/u)?.[1] ?? `wasalx-audit-${from}-${to}.${exportFormat}`;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.documentElement.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setExportOpen(false);
      setExportNotice(t("tenant.audit.export.notice", { from: formatDateTime(new Date(`${from}T00:00:00.000Z`), locale, { dateStyle: "medium", timeZone: "UTC" }), to: formatDateTime(new Date(`${to}T00:00:00.000Z`), locale, { dateStyle: "medium", timeZone: "UTC" }) }));
    } catch (problem) {
      setExportError(operatorFailureMessage(problem, t("tenant.audit.errors.export")));
    } finally {
      setExporting(false);
    }
  };
  return (
    <>
    {canExport ? <PageActions><Button onClick={openExport}>{t("tenant.audit.export.open")}</Button></PageActions> : null}
    <section className={styles.log} data-audit-log aria-busy={scopeLoading||loadingOlder||undefined}>
      {exportNotice ? <div className="bulk-feedback success" role="status"><span aria-hidden="true">✓</span><p>{exportNotice}</p><button className="text-button" aria-label={t("tenant.audit.export.dismissLabel")} onClick={() => setExportNotice(null)}>{t("tenant.audit.actions.dismiss")}</button></div> : null}
      <div className={styles.filters}><Toolbar query={query} setQuery={setQuery} placeholder={t("tenant.audit.search")}>
        <label className="filter-select">
          <span className="sr-only">{t("auditLog.areaLabel")}</span>
          <select disabled={!scopeReady} value={view.area} onChange={(event) => changeView({ area: event.target.value as AuditView["area"] })}>
            <option value="all">{t("auditLog.allAreas")}</option>
            {AUDIT_AREAS.map((area) => <option key={area} value={area}>{t(AUDIT_CATEGORY_LABELS[area])}</option>)}
          </select>
        </label>
        <label className="filter-select">
          <span className="sr-only">{t("auditLog.personLabel")}</span>
          <select disabled={!scopeReady} value={view.actor} onChange={(event) => changeView({ actor: event.target.value })}>
            <option value="all">{t("auditLog.everyone")}</option>
            {people.map((person) => <option key={person.id} value={person.id}>{person.display_name}</option>)}
            {view.actor !== "all" && !isActorGroup(view.actor) && !people.some((person) => person.id === view.actor) ? <option value={view.actor}>{t("tenant.audit.actor.member")}</option> : null}
            {AUDIT_ACTOR_GROUPS.map((group) => <option key={group} value={group}>{t(`auditLog.actorGroup.${group}`)}</option>)}
          </select>
        </label>
        <label className="filter-select"><span className="sr-only">{t("tenant.rules.command.action")}</span><input placeholder={t("tenant.rules.command.action")} value={view.action} onChange={(event) => changeView({ action: event.target.value })} /></label>
        <label className="filter-select"><span className="sr-only">{t("tenant.privacy.detail.state")}</span><select value={view.outcome} onChange={(event) => changeView({ outcome: event.target.value as AuditView["outcome"] })}><option value="">{t("tenant.connections.allStates")}</option><option value="SUCCESS">{t("tenant.metaRouting.actionState.SUCCEEDED")}</option><option value="DENIED">{t("tenant.status.denied")}</option><option value="FAILED">{t("common.status.failed")}</option></select></label>
        <label className="filter-select"><span className="sr-only">{t("tenant.privacy.detail.type")}</span><input placeholder={t("tenant.privacy.detail.type")} value={view.targetType} onChange={(event) => changeView({ targetType: event.target.value })} /></label>
        <label className="filter-select"><span className="sr-only">{t("tenant.privacy.detail.scopeValue")}</span><input placeholder={t("tenant.privacy.detail.scopeValue")} value={view.targetId} onChange={(event) => changeView({ targetId: event.target.value })} /></label>
        <label className="filter-select">
          <span className="sr-only">{t("auditLog.periodLabel")}</span>
          <select disabled={!scopeReady} value={view.period} onChange={(event) => {
            const period = event.target.value as AuditView["period"];
            changeView(period === "custom" ? { period, from: localDate(new Date(Date.now() - 7 * DAY)), to: localDate(new Date()) } : { period, from: "", to: "" });
          }}>
            {AUDIT_PERIODS.map((period) => <option key={period} value={period}>{t(`auditLog.period.${period}`)}</option>)}
          </select>
        </label>
        <label className="filter-select">
          <span className="sr-only">{t("tenant.audit.scope.label")}</span>
          <select disabled={!scopeReady || scopeLoading} value={view.routine ? "include" : "exclude"} onChange={(event) => changeView({ routine: event.target.value === "include" })}>
            <option value="exclude">{t("tenant.audit.scope.relevant")}</option>
            <option value="include">{t("tenant.audit.scope.all")}</option>
          </select>
        </label>
        <span className="sr-only" role="status" aria-live="polite">{t(filteredEntries.length === 1 ? "tenant.audit.filteredCount.one" : "tenant.audit.filteredCount", { count: formatNumber(filteredEntries.length, locale) })}</span>
      </Toolbar>
        {view.period === "custom" ? <div className={styles.dates}>
          <NativeDateField label={t("auditLog.from")} type="date" value={view.from} max={view.to || undefined} onChange={(event) => { if (!event.target.value || !view.to || event.target.value <= view.to) changeView({ from: event.target.value }); }} />
          <NativeDateField label={t("auditLog.through")} type="date" value={view.to} min={view.from || undefined} onChange={(event) => { if (!event.target.value || !view.from || event.target.value >= view.from) changeView({ to: event.target.value }); }} />
        </div> : null}
      </div>
      {filteredEntries.length ? <Card className={styles.days}>
        <div ref={bindContainer}>
          {topHeight > 0 ? <div aria-hidden="true" data-table-window-spacer="top" style={spacerItemStyle(topHeight)} /> : null}
          {days.map(({ day, rows: dayRows }) => {
            const headingId = `audit-day-${String(dayRows[0]!.id)}`;
            return <Fragment key={headingId}>
              {day ? <h2 className={styles.day} id={headingId}>{dayTitle(dayRows[0]!, day)}</h2> : null}
              <ol className={styles.rows} role="list" aria-labelledby={day ? headingId : undefined}>
                {dayRows.map((row) => {
                  const entry = presentation(row);
                  return (
                    <AuditRow
                      key={String(row.id)}
                      row={row}
                      entry={entry}
                      canExport={canExport}
                      posInSet={virtualized ? rowPositions.get(row) : undefined}
                      setSize={virtualized ? filteredEntries.length : undefined}
                    />
                  );
                })}
              </ol>
            </Fragment>;
          })}
          {bottomHeight > 0 ? <div aria-hidden="true" data-table-window-spacer="bottom" style={spacerItemStyle(bottomHeight)} /> : null}
        </div>
      </Card> : <Card><EmptyNote icon="list" title={t(hasActiveFilters ? "tenant.audit.noMatchesTitle" : "tenant.audit.emptyTitle")} action={hasActiveFilters ? <Button onClick={clearFilters}>{t("common.actions.clearFilters")}</Button> : undefined} /></Card>}
      {loadError ? <p className={styles.error} role="alert">{loadError}</p> : null}
      {canLoadOlder ? <div className={styles.more}><Button loading={loadingOlder} onClick={() => void loadOlder()}>{t(loadingOlder ? "tenant.audit.loadingOlder" : "tenant.audit.loadOlder")}</Button></div> : loadedOlder ? <p className={styles.end} role="status">{t("tenant.audit.allLoaded")}</p> : null}
    </section>
    {canExport && exportOpen ? <ModalDialog close={() => setExportOpen(false)} className="modal-backdrop" aria-labelledby="audit-export-title"><form className="modal audit-export-dialog" onSubmit={exportCsv}><div className="modal-head"><div><h2 id="audit-export-title">{t("tenant.audit.export.title")}</h2><p>{t(view.area === "all" && view.actor === "all" ? "tenant.audit.export.body" : "auditLog.exportFiltered")}</p></div><button type="button" aria-label={t("tenant.audit.export.close")} onClick={() => setExportOpen(false)}>×</button></div>{exportError ? <div className="settings-feedback error" role="alert"><span aria-hidden="true">!</span><p>{exportError}</p></div> : null}<div className="audit-export-fields"><NativeDateField label={t("tenant.audit.export.from")} type="date" required value={from} max={to} onChange={(event) => setFrom(event.target.value)} /><NativeDateField label={t("tenant.audit.export.through")} type="date" required value={to} min={from} max={today} onChange={(event) => setTo(event.target.value)} /><label>{t("tenant.audit.export.maximumRows")}<select value={limit} onChange={(event) => setLimit(event.target.value)}><option value="1000">{formatNumber(1000,locale)}</option><option value="5000">{formatNumber(5000,locale)}</option><option value="10000">{formatNumber(10000,locale)}</option></select></label><label>{t("tenant.privacy.detail.type")}<select value={exportFormat} onChange={(event) => setExportFormat(event.target.value as "csv" | "json")}><option value="csv">{t("tenant.audit.export.download")}</option><option value="json">{t("tenant.privacy.download.title")}</option></select></label></div><div className="audit-export-note"><span aria-hidden="true"><MarketingIcon name="shield" /></span><p><b>{t("tenant.audit.export.audited")}</b><small>{t("tenant.audit.export.auditedBody")}</small></p></div><div className="modal-actions"><button type="button" className="button secondary" disabled={exporting} onClick={() => setExportOpen(false)}>{t("tenant.audit.actions.cancel")}</button><button className="button primary" disabled={exporting || !from || !to || from > to}>{t(exporting ? "tenant.audit.export.preparing" : "tenant.audit.export.download")}</button></div></form></ModalDialog> : null}
    </>
  );
}

type AuditPresentation = {
  action: string;
  actor: string;
  detail: string;
  target: string;
  personReference: string;
  recordReference: string;
  detailReference: string;
};

const AuditRow = memo(function AuditRow({
  row,
  entry,
  canExport,
  posInSet,
  setSize,
}: {
  row: RecordRow;
  entry: AuditPresentation;
  canExport: boolean;
  posInSet?: number;
  setSize?: number;
}) {
  const { locale, t } = useI18n();
  const exactTimestamp = exactTime(row.created_at, locale, "");
  // Only a named person gets initials; generic WasalX actors share one product mark.
  const person = String(row.actor_type ?? "") === "USER" ? String(row.actor_display_name ?? row.actor ?? "").trim() : "";
  const named = person && !isOpaqueIdentifier(person);
  const references = ([
    ["auditLog.personReference", entry.personReference],
    ["auditLog.recordReference", entry.recordReference],
    ["auditLog.detailReference", entry.detailReference],
  ] as const).filter(([, value]) => value);
  // Whoever may export these values may also read them here.
  const changes = useMemo(
    () => (canExport ? auditChanges(row.previous_value, row.new_value) : []),
    [canExport, row.new_value, row.previous_value],
  );
  return <li className={styles.row} data-audit-row aria-posinset={posInSet} aria-setsize={setSize}>
    <Avatar name={named ? person : "WasalX"} initials={named ? formatInitials(person, locale) || "W" : "W"} />
    <div className={styles.text}>
      <b><bdi>{entry.actor}</bdi></b>
      <p><bdi>{entry.action}</bdi>{entry.target ? <> · <bdi>{entry.target}</bdi></> : null}</p>
      {entry.detail ? <p><bdi>{entry.detail}</bdi></p> : null}
      {changes.length ? <details className={styles.technical}>
        <summary>{t("auditLog.changes")}</summary>
        <dl><AuditChanges changes={changes} /></dl>
      </details> : null}
      {references.length ? <details className={styles.technical}>
        <summary>{t("auditLog.technical")}</summary>
        <dl>{references.map(([label, value]) => <div key={label}><dt>{t(label)}</dt><dd><bdi>{value}</bdi></dd></div>)}</dl>
      </details> : null}
    </div>
    {exactTimestamp ? <time dateTime={new Date(String(row.created_at)).toISOString()} title={exactTimestamp}>{formatDateTime(String(row.created_at), locale, { timeStyle: "short" })}</time> : null}
  </li>;
});
