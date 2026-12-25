"use client";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import { MarketingIcon } from "./MarketingIcon";
import { useI18n, useRelativeClock } from "./I18nProvider";
import { formatDateTime, formatInitials, formatNumber } from "../lib/i18n/format.ts";
import styles from "./Audit.module.css";
import { Avatar, Card, EmptyNote } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { PageActions } from "./PageActions";
import { operatorFailureMessage, operatorLocalFailure } from "../lib/operator-ui.ts";
import { isAbortError } from "../lib/bot-conversations";
import { type RecordRow, type TenantTranslator, apiError, exactTime, isOpaqueIdentifier, NativeDateField, Toolbar } from "./tenant-ui";
import { isCurrentUrlView, normalizeUrlQueryValue, readUrlEnumParam, readUrlQueryParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";

const AUDIT_FILTERS = ["relevant", "all"] as const;

function friendlyAuditAction(value: unknown, t: TenantTranslator) {
  const action = String(value ?? "");
  if (action === "connection.reauth_requested") return t("tenant.audit.action.connectionReauthentication");
  if (action === "connection.meta_number_released") return t("tenant.audit.action.metaNumberReleased");
  if (action === "delivery.retry_scheduled") return t("tenant.audit.action.deliveryRetryScheduled");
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
  if ([
    "team.membership_updated",
    "team.membership_removed",
    "team.invitation_created",
    "team.invitation_resent",
    "team.invitation_revoked",
    "team.invitation_expired",
    "team.service_access_changed",
    "team.support_team_changed",
    "support_access.approved",
    "support_access.denied",
    "support_access.revoked",
    "settings.workspace_updated",
    "settings.conversation_setup_changed",
    "settings.customer_email_changed",
    "privacy.retention_policy_updated",
    "privacy.export_requested",
    "privacy.export_downloaded",
    "privacy.deletion_requested",
    "privacy.legal_hold_created",
    "privacy.legal_hold_released",
    "privacy.legal_hold_expired",
    "connection.created",
    "connection.auth_qr_viewed",
    "connection.meta_credential_rotated",
    "group.activated",
    "group.paused",
    "group.binding_updated",
    "group.meta_invite_link_viewed",
    "group_workspace.access_granted",
    "group_workspace.access_revoked",
    "rule_set.created",
    "rule_set.cloned",
    "rule_set.activated",
    "rule_set.rolled_back",
    "bot_flow.created",
    "bot_flow.cloned",
    "bot_flow.assigned",
    "bot_flow.activated",
    "bot_assignment.paused",
    "bot_assignment.resumed",
    "delivery.content_revealed",
    "delivery.retry_requested",
    "client_routing.created",
    "client_routing.activated",
    "developer.api_key_created",
    "developer.api_key_revoked",
    "developer.webhook_created",
    "developer.webhook_updated",
    "developer.webhook_deleted",
    "developer.webhook_secret_replaced",
    "developer.webhook_event_resent",
    "review.resolved",
    "review.discarded",
    "meta.statement.exported",
    "meta.cost.exported",
    "audit.exported",
  ].includes(action)) return t(`auditLog.action.${action}`);
  const root = action.startsWith("bot_action.") ? "plugin" : action.split(/[._]/u, 1)[0];
  const category = ({
    audit: "audit",
    case: "case",
    client: "routing",
    conversation: "bot",
    meta: "connection",
    review: "review",
    waha: "connection",
    zammad: "workspaceIntegration",
  } as Record<string, string>)[root] ?? root;
  return t([
    "audit", "bot", "case", "connection", "delivery", "group", "invitation", "plugin", "privacy", "review", "routing", "rule", "settings", "support", "team", "workspaceIntegration",
  ].includes(category) ? `tenant.audit.category.${category}` : "tenant.audit.category.workspace");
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
  developer: "auditLog.area.developer",
  audit: "auditLog.area.audit",
  workspace: "auditLog.area.workspace",
} as const;

type AuditCategory = keyof typeof AUDIT_CATEGORY_LABELS;
const AUDIT_CATEGORY_ORDER = Object.keys(AUDIT_CATEGORY_LABELS) as AuditCategory[];

function auditActionCategory(value: unknown): AuditCategory {
  const action = String(value ?? "");
  const root = action.startsWith("bot_action.") ? "plugin" : action.split(/[._]/u, 1)[0];
  const category = ({
    audit: "audit",
    case: "case",
    client: "routing",
    conversation: "bot",
    meta: "connection",
    review: "review",
    waha: "connection",
    zammad: "workspaceIntegration",
  } as Record<string, string>)[root] ?? root;
  return Object.hasOwn(AUDIT_CATEGORY_LABELS, category) ? (category as AuditCategory) : "workspace";
}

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
  const [categoryFilter, setCategoryFilter] = useState<"all" | AuditCategory>("all");
  const [canLoadOlder, setCanLoadOlder] = useState(rows.length === 100);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadedOlder, setLoadedOlder] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  const [exportOpen, setExportOpen] = useState(false);
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [limit, setLimit] = useState("5000");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [includeRoutine, setIncludeRoutine] = useState(false);
  const [scopeReady, setScopeReady] = useState(false);
  const [scopeLoading, setScopeLoading] = useState(false);
  const includeRoutineRef = useRef(false);
  const scopeRequestRef = useRef<AbortController | null>(null);
  const scopeSeqRef = useRef(0);
  const loadRoutineScope = useCallback(async (next: boolean, syncUrl: boolean) => {
    const sequence = ++scopeSeqRef.current;
    scopeRequestRef.current?.abort();
    const controller = new AbortController();
    scopeRequestRef.current = controller;
    setScopeLoading(true);
    setLoadError(null);
    try {
      const response = await fetch(`/api/audit?routine=${next ? "include" : "exclude"}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const replacement = await response.json() as RecordRow[];
      if (controller.signal.aborted || scopeSeqRef.current !== sequence) return;
      setEntries(replacement);
      setCanLoadOlder(replacement.length === 100);
      setLoadedOlder(false);
      includeRoutineRef.current = next;
      setIncludeRoutine(next);
      if (syncUrl) {
        syncUrlViewParams({ filter: next ? "all" : null }, "audit");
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
    let active = true;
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
      const nextInclude = nextFilter === "all";
      if (nextInclude !== includeRoutineRef.current) {
        void loadRoutineScope(nextInclude, false);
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
      window.removeEventListener("popstate", restoreUrlState);
    };
  }, [loadRoutineScope]);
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
  const presentation = (row: RecordRow) => {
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
    return {
      action: friendlyAuditAction(action, t),
      actor: actorName,
      detail: visibleDetail,
      target: visibleTarget,
      // Only auditors get the raw references, folded under each row.
      personReference: showDiagnostics && actorId !== actorName ? actorId : "",
      recordReference: showDiagnostics && target !== visibleTarget ? target : "",
      detailReference: showDiagnostics && detail !== action && detail !== visibleDetail ? detail : "",
    };
  };
  const availableCategories = AUDIT_CATEGORY_ORDER.filter((category) =>
    entries.some((row) => auditActionCategory(row.action) === category),
  );
  const activeCategory: "all" | AuditCategory =
    categoryFilter === "all" || availableCategories.includes(categoryFilter)
      ? categoryFilter
      : "all";
  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  const categoryEntries =
    activeCategory === "all"
      ? entries
      : entries.filter((row) => auditActionCategory(row.action) === activeCategory);
  const filteredEntries = normalizedQuery
    ? entries.filter((row) => Object.values(presentation(row)).some((value) => value.toLocaleLowerCase(locale).includes(normalizedQuery)) && (activeCategory === "all" || auditActionCategory(row.action) === activeCategory))
    : categoryEntries;
  const hasActiveFilters = Boolean(query.trim() || activeCategory !== "all");
  const currentDay = auditDay(now);
  const yesterday = auditDay(now - 86_400_000);
  const dayTitle = (row: RecordRow, day: string) =>
    day === currentDay ? t("auditLog.today") : day === yesterday ? t("auditLog.yesterday")
      : formatDateTime(new Date(String(row.created_at)), locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  // Rows arrive newest first, so each day is one run of rows.
  const days: { day: string; rows: RecordRow[] }[] = [];
  for (const row of filteredEntries) {
    const day = auditDay(row.created_at);
    const last = days.at(-1);
    if (last?.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  const clearFilters = () => {
    setQuery("");
    setCategoryFilter("all");
  };
  const loadOlder = async () => {
    const last = entries.at(-1);
    if (!last || loadingOlder) return;
    setLoadingOlder(true);
    setLoadError(null);
    try {
      const query = new URLSearchParams({ cursor: String(last.created_at), cursorId: String(last.id), routine: includeRoutine ? "include" : "exclude" });
      const response = await fetch(`/api/audit?${query}`, { cache: "no-store" });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = await response.json() as RecordRow[];
      setEntries((current) => {
        const known = new Set(current.map((row) => String(row.id)));
        return [...current, ...next.filter((row) => !known.has(String(row.id)))];
      });
      setCanLoadOlder(next.length === 100);
      setLoadedOlder(true);
    } catch {
      setLoadError(t("tenant.audit.errors.loadOlder"));
    } finally {
      setLoadingOlder(false);
    }
  };
  const changeRoutineScope = async (next: boolean) => {
    if (scopeLoading || next === includeRoutine) return;
    await loadRoutineScope(next, true);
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
      });
      const response = await fetch(`/api/audit/export?${query}`, { cache: "no-store" });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition");
      const filename = disposition?.match(/filename="([A-Za-z0-9._-]+)"/u)?.[1] ?? `wasalx-audit-${from}-${to}.csv`;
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
    {canExport ? <PageActions><Button onClick={() => { setExportError(null); setExportOpen(true); }}>{t("tenant.audit.export.open")}</Button></PageActions> : null}
    <section className={styles.log} data-audit-log aria-busy={scopeLoading||loadingOlder||undefined}>
      {exportNotice ? <div className="bulk-feedback success" role="status"><span aria-hidden="true">✓</span><p>{exportNotice}</p><button className="text-button" aria-label={t("tenant.audit.export.dismissLabel")} onClick={() => setExportNotice(null)}>{t("tenant.audit.actions.dismiss")}</button></div> : null}
      <div className={styles.filters}><Toolbar query={query} setQuery={setQuery} placeholder={t("tenant.audit.search")}>
        <label className="filter-select">
          <span className="sr-only">{t("auditLog.areaLabel")}</span>
          <select value={activeCategory} onChange={(event) => setCategoryFilter(event.target.value as "all" | AuditCategory)}>
            <option value="all">{t("auditLog.allAreas")}</option>
            {availableCategories.map((category) => (
              <option key={category} value={category}>
                {t(AUDIT_CATEGORY_LABELS[category])}
              </option>
            ))}
          </select>
        </label>
        <label className="filter-select">
          <span className="sr-only">{t("tenant.audit.scope.label")}</span>
          <select disabled={!scopeReady || scopeLoading} value={includeRoutine ? "include" : "exclude"} onChange={(event) => void changeRoutineScope(event.target.value === "include")}>
            <option value="exclude">{t("tenant.audit.scope.relevant")}</option>
            <option value="include">{t("tenant.audit.scope.all")}</option>
          </select>
        </label>
        <span className="sr-only" role="status" aria-live="polite">{t(filteredEntries.length === 1 ? "tenant.audit.filteredCount.one" : "tenant.audit.filteredCount", { count: formatNumber(filteredEntries.length, locale) })}</span>
      </Toolbar></div>
      {filteredEntries.length ? <Card className={styles.days}>
        {days.map(({ day, rows: dayRows }) => {
          const headingId = `audit-day-${String(dayRows[0]!.id)}`;
          return <Fragment key={headingId}>
            {day ? <h2 className={styles.day} id={headingId}>{dayTitle(dayRows[0]!, day)}</h2> : null}
            <ol className={styles.rows} role="list" aria-labelledby={day ? headingId : undefined}>
              {dayRows.map((row) => {
                const entry = presentation(row);
                const exactTimestamp = exactTime(row.created_at, locale, "");
                // Only a named person gets initials; generic WasalX actors share one product mark.
                const person = String(row.actor_type ?? "") === "USER" ? String(row.actor_display_name ?? row.actor ?? "").trim() : "";
                const named = person && !isOpaqueIdentifier(person);
                const references = ([
                  ["auditLog.personReference", entry.personReference],
                  ["auditLog.recordReference", entry.recordReference],
                  ["auditLog.detailReference", entry.detailReference],
                ] as const).filter(([, value]) => value);
                return <li className={styles.row} data-audit-row key={String(row.id)}>
                  <Avatar name={named ? person : "WasalX"} initials={named ? formatInitials(person, locale) || "W" : "W"} />
                  <div className={styles.text}>
                    <b><bdi>{entry.actor}</bdi></b>
                    <p><bdi>{entry.action}</bdi>{entry.target ? <> · <bdi>{entry.target}</bdi></> : null}</p>
                    {entry.detail ? <p><bdi>{entry.detail}</bdi></p> : null}
                    {references.length ? <details className={styles.technical}>
                      <summary>{t("auditLog.technical")}</summary>
                      <dl>{references.map(([label, value]) => <div key={label}><dt>{t(label)}</dt><dd><bdi>{value}</bdi></dd></div>)}</dl>
                    </details> : null}
                  </div>
                  {exactTimestamp ? <time dateTime={new Date(String(row.created_at)).toISOString()} title={exactTimestamp}>{formatDateTime(String(row.created_at), locale, { timeStyle: "short" })}</time> : null}
                </li>;
              })}
            </ol>
          </Fragment>;
        })}
      </Card> : <Card><EmptyNote icon="list" title={t(entries.length ? "tenant.audit.noMatchesTitle" : "tenant.audit.emptyTitle")} action={entries.length && hasActiveFilters ? <Button onClick={clearFilters}>{t("common.actions.clearFilters")}</Button> : undefined} /></Card>}
      {loadError ? <p className={styles.error} role="alert">{loadError}</p> : null}
      {canLoadOlder ? <div className={styles.more}><Button loading={loadingOlder} onClick={() => void loadOlder()}>{t(loadingOlder ? "tenant.audit.loadingOlder" : "tenant.audit.loadOlder")}</Button></div> : loadedOlder ? <p className={styles.end} role="status">{t("tenant.audit.allLoaded")}</p> : null}
    </section>
    {canExport && exportOpen ? <ModalDialog close={() => setExportOpen(false)} className="modal-backdrop" aria-labelledby="audit-export-title"><form className="modal audit-export-dialog" onSubmit={exportCsv}><div className="modal-head"><div><h2 id="audit-export-title">{t("tenant.audit.export.title")}</h2><p>{t("tenant.audit.export.body")}</p></div><button type="button" aria-label={t("tenant.audit.export.close")} onClick={() => setExportOpen(false)}>×</button></div>{exportError ? <div className="settings-feedback error" role="alert"><span aria-hidden="true">!</span><p>{exportError}</p></div> : null}<div className="audit-export-fields"><NativeDateField label={t("tenant.audit.export.from")} type="date" required value={from} max={to} onChange={(event) => setFrom(event.target.value)} /><NativeDateField label={t("tenant.audit.export.through")} type="date" required value={to} min={from} max={today} onChange={(event) => setTo(event.target.value)} /><label>{t("tenant.audit.export.maximumRows")}<select value={limit} onChange={(event) => setLimit(event.target.value)}><option value="1000">{formatNumber(1000,locale)}</option><option value="5000">{formatNumber(5000,locale)}</option><option value="10000">{formatNumber(10000,locale)}</option></select></label></div><div className="audit-export-note"><span aria-hidden="true"><MarketingIcon name="shield" /></span><p><b>{t("tenant.audit.export.audited")}</b><small>{t("tenant.audit.export.auditedBody")}</small></p></div><div className="modal-actions"><button type="button" className="button secondary" disabled={exporting} onClick={() => setExportOpen(false)}>{t("tenant.audit.actions.cancel")}</button><button className="button primary" disabled={exporting || !from || !to || from > to}>{t(exporting ? "tenant.audit.export.preparing" : "tenant.audit.export.download")}</button></div></form></ModalDialog> : null}
    </>
  );
}
