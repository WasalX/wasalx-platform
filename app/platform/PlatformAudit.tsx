"use client";
import { busyButton } from "../design-system/primitives";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { formatDateTime, formatNumber } from "../../lib/i18n/format.ts";
import { platformDownload, platformRequest } from "../../lib/platform-client";
import { AuditChanges, auditChanges } from "../AuditChanges";
import { EmptyNote } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import styles from "./PlatformConsole.module.css";
import audit from "./PlatformAudit.module.css";
import type { TenantOperation } from "./platform-types";

type Event = {
  id: string;
  created_at: string;
  operator_subject: string;
  operator_name: string | null;
  is_self: boolean;
  action: string;
  outcome: "SUCCESS" | "DENIED" | "FAILED";
  target_type: string;
  target_id: string;
  tenant_id: string | null;
  tenant_name: string | null;
  details: unknown;
  request_id: string;
};
type Page = { items: Event[]; next_cursor: string | null; truncated?: boolean };
type Filters = {
  tenantId: string;
  operator: string;
  action: string;
  outcome: string;
  targetType: string;
  targetId: string;
  period: string;
  reads: boolean;
};

const EXPORT_ROWS = 10_000;
const PERIODS = ["any", "7", "30", "90"] as const;
const NAMED_ACTIONS = new Set([
  "platform.quota_changed",
  "platform.meter_rate_created",
  "platform.worker_mode_changed",
  "platform.audit_exported",
  "platform.audit_inspected",
  "platform.overview_inspected",
  "platform.tenants_inspected",
  "platform.metering_inspected",
  "platform.meter_rates_inspected",
  "platform.meta_routing.reviewed",
  "platform.meta_routing.inspected",
  "support_access.requested",
  "support_access.cancelled",
  "support_access.metadata_inspected",
  "support_access.status_inspected",
  "tenant.provisioning_created",
  "tenant.provisioning_retry_requested",
  "tenant.provisioning_inspected",
  "tenant.owner_invitation_viewed",
  "tenant.owner_invitation_resent",
  "tenant.suspension_requested",
  "tenant.resumption_requested",
  "waha.outbound.platform_control_changed",
  "meta.deletion.review",
  "meta.deletion.list",
  "platform.operators_inspected",
  "platform.operator_registered",
  "platform.first_owner_assigned",
  "platform.operator_roles_changed",
  "platform.feature_rollout_changed",
  "platform.feature_access_changed",
  "platform.feature_workspaces_inspected",
  "platform.meta_app_added",
  "platform.meta_app_changed",
  "platform.meta_transitions.listed",
  "platform.meta_transition.inspected",
  "workspace.closing_inspected",
  "workspace.closing_requested",
  "workspace.closing_cancelled",
  "workspace.closing_retried",
  "workspace.grace_period_started",
  "workspace.deletion_started",
  "workspace.data_deleted",
  "workspace.storage_removal_blocked",
  "workspace.turned_off",
  "workspace.closed",
  "billing.settings_updated",
  "billing.plan_created",
  "billing.plan_updated",
  "billing.plan_changed",
  "billing.subscription_cancelled",
  "billing.payment_recorded",
  "billing.invoice_voided",
  "billing.invoice_downloaded",
  "billing.organization_inspected",
  "billing.invoices_inspected",
  "billing.closed_workspace_cleared",
  "billing.records_expired",
  "billing.zatca_connected",
  "billing.zatca_disconnected",
  "billing.zatca_resent",
  "access_request.listed",
  "access_request.state_changed",
  "access_request.deleted",
  "public_site.version_saved",
  "release.created",
  "release.updated",
  "release.published",
  "release.unpublished",
  "release.deleted",
]);

function filterQuery(
  { tenantId, operator, action, outcome, targetType, targetId, period, reads }: Filters,
  cursor?: string,
) {
  return new URLSearchParams({
    ...(tenantId ? { tenantId } : {}),
    ...(operator ? { operator } : {}),
    ...(action ? { action } : {}),
    ...(outcome ? { outcome } : {}),
    ...(targetType ? { targetType } : {}),
    ...(targetId ? { targetId } : {}),
    ...(period === "any"
      ? {}
      : {
          from: new Date(
            Date.now() - Number(period) * 86_400_000,
          ).toISOString(),
        }),
    ...(reads ? { reads: "include" } : {}),
    ...(cursor ? { cursor } : {}),
  }).toString();
}

/** What operators did across workspaces. It loads when the place is opened, not on every console visit. */
export function PlatformAudit({
  csrfToken,
  tenants,
}: {
  csrfToken: string;
  tenants: TenantOperation[];
}) {
  const { locale, t } = useI18n();
  const [filters, setFilters] = useState<Filters>({
    tenantId: "",
    operator: "",
    action: "",
    outcome: "",
    targetType: "",
    targetId: "",
    period: "any",
    reads: false,
  });
  const [page, setPage] = useState<Page>();
  const [seen, setSeen] = useState({
    operators: new Map<string, string>(),
    tenants: new Map<string, string>(),
  });
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  const [notice, setNotice] = useState<string>();
  const latest = useRef(0);

  const operatorLabel = (
    event: Pick<Event, "is_self" | "operator_name" | "operator_subject">,
  ) =>
    event.is_self
      ? t("operatorAudit.you")
      : event.operator_subject.startsWith("system:")
        ? "WasalX"
        : (event.operator_name ??
          t("operatorAudit.unnamed", {
            code: event.operator_subject.slice(-6),
          }));

  async function load(next: Filters, cursor?: string) {
    const request = ++latest.current;
    setBusy(true);
    setFailed(false);
    try {
      const query = filterQuery(next, cursor);
      const result = await platformRequest<Page>(
        { csrfToken },
        `audit-events${query ? `?${query}` : ""}`,
      );
      if (latest.current !== request) return;
      setPage((current) =>
        cursor && current
          ? { ...result, items: [...current.items, ...result.items] }
          : result,
      );
      setSeen((current) => ({
        operators: new Map([
          ...current.operators,
          ...result.items.map(
            (event) => [event.operator_subject, operatorLabel(event)] as const,
          ),
        ]),
        tenants: new Map([
          ...current.tenants,
          ...result.items.flatMap((event) =>
            event.tenant_id && event.tenant_name
              ? [[event.tenant_id, event.tenant_name] as const]
              : [],
          ),
        ]),
      }));
    } catch {
      if (latest.current === request) setFailed(true);
    } finally {
      if (latest.current === request) setBusy(false);
    }
  }
  const loadFirst = useEffectEvent(() => void load(filters));
  useEffect(() => {
    let current = true;
    queueMicrotask(() => {
      if (current) loadFirst();
    });
    return () => {
      current = false;
    };
  }, []);

  function change(update: Partial<Filters>) {
    const next = { ...filters, ...update };
    setFilters(next);
    setPage(undefined);
    setNotice(undefined);
    void load(next);
  }

  async function exportAudit(format: "csv" | "json") {
    setExporting(format);
    setNotice(undefined);
    try {
      const query = filterQuery(filters);
      const url = URL.createObjectURL(
        await platformDownload(
          `audit-events/export${query ? `?${query}&format=${format}` : `?format=${format}`}`,
        ),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = `wasalx-platform-audit-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.documentElement.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNotice(
        t("operatorAudit.exported", {
          count: formatNumber(EXPORT_ROWS, locale),
        }),
      );
    } catch {
      setNotice(t("operatorAudit.exportFailed"));
    } finally {
      setExporting(null);
    }
  }

  const workspaces = new Map([
    ...tenants.map((tenant) => [tenant.tenant_id, tenant.name] as const),
    ...seen.tenants,
  ]);
  return (
    <section
      className={styles.stack}
      id="audit"
      aria-label={t("operatorAudit.list")}
      aria-busy={busy || undefined}
    >
      <div className={`${styles.toolbar} ${audit.filters}`}>
        <select
          aria-label={t("operatorAudit.workspace")}
          value={filters.tenantId}
          onChange={(event) => change({ tenantId: event.target.value })}
        >
          <option value="">{t("operatorAudit.allWorkspaces")}</option>
          {[...workspaces].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <input aria-label={t("operatorAudit.field.action")} placeholder={t("operatorAudit.field.action")} value={filters.action} onChange={(event) => change({ action: event.target.value })} />
        <select aria-label={t("tenant.privacy.detail.state")} value={filters.outcome} onChange={(event) => change({ outcome: event.target.value })}>
          <option value="">{t("tenant.connections.allStates")}</option>
          <option value="SUCCESS">{t("tenant.metaRouting.actionState.SUCCEEDED")}</option>
          <option value="DENIED">{t("operatorAudit.outcome.denied")}</option>
          <option value="FAILED">{t("operatorAudit.outcome.failed")}</option>
        </select>
        <input
          aria-label={t("operatorAudit.field.targetType")}
          placeholder={t("operatorAudit.field.targetType")}
          value={filters.targetType}
          onChange={(event) => change({ targetType: event.target.value })}
        />
        <input
          aria-label={t("operatorAudit.field.targetId")}
          placeholder={t("operatorAudit.field.targetId")}
          value={filters.targetId}
          onChange={(event) => change({ targetId: event.target.value })}
        />
        <select
          aria-label={t("operatorAudit.operator")}
          value={filters.operator}
          onChange={(event) => change({ operator: event.target.value })}
        >
          <option value="">{t("operatorAudit.allOperators")}</option>
          {[...seen.operators].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <select
          aria-label={t("auditLog.periodLabel")}
          value={filters.period}
          onChange={(event) => change({ period: event.target.value })}
        >
          {PERIODS.map((period) => (
            <option key={period} value={period}>
              {t(`auditLog.period.${period}`)}
            </option>
          ))}
        </select>
        <select
          aria-label={t("operatorAudit.kind")}
          value={filters.reads ? "all" : "changes"}
          onChange={(event) => change({ reads: event.target.value === "all" })}
        >
          <option value="changes">{t("operatorAudit.changes")}</option>
          <option value="all">{t("operatorAudit.everything")}</option>
        </select>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={exporting !== null}
          onClick={() => void exportAudit("csv")}
        >
          {t(
            exporting === "csv"
              ? "operatorAudit.exporting"
              : "operatorAudit.export",
          )}
        </button>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={exporting !== null}
          onClick={() => void exportAudit("json")}
        >
          {t(
            exporting === "json"
              ? "operatorAudit.exporting"
              : "operatorAudit.exportJson",
          )}
        </button>
      </div>
      {notice ? (
        <p className={styles.count} role="status">
          {notice}
        </p>
      ) : null}
      <div className={styles.panel}>
        {page?.items.length ? (
          <ol className={audit.rows} role="list">
            {page.items.map((event) => (
              <li key={event.id} data-audit-row>
                <div>
                  <p>
                    <b>
                      <bdi>{operatorLabel(event)}</bdi>
                    </b>{" "}
                    {t(
                      NAMED_ACTIONS.has(event.action)
                        ? `operatorAudit.action.${event.action}`
                        : event.action.startsWith("meta.")
                          ? "operatorAudit.action.meta"
                          : "operatorAudit.action.other",
                    )}
                    {event.tenant_name ? (
                      <>
                        {" "}
                        · <bdi>{event.tenant_name}</bdi>
                      </>
                    ) : null}
                  </p>
                  <details>
                    <summary>{t("operatorAudit.details")}</summary>
                    <dl>
                      <div>
                        <dt>{t("operatorAudit.field.action")}</dt>
                        <dd>
                          <bdi dir="ltr">{event.action}</bdi>
                        </dd>
                      </div>
                      <div>
                        <dt>{t("operatorAudit.field.target")}</dt>
                        <dd>
                          <bdi dir="ltr">
                            {event.target_type} {event.target_id}
                          </bdi>
                        </dd>
                      </div>
                      <div><dt>{t("tenant.privacy.detail.state")}</dt><dd><bdi dir="ltr">{event.outcome}</bdi></dd></div>
                      <div>
                        <dt>{t("operatorAudit.field.operator")}</dt>
                        <dd>
                          <bdi dir="ltr">{event.operator_subject}</bdi>
                        </dd>
                      </div>
                      <div>
                        <dt>{t("operatorAudit.field.request")}</dt>
                        <dd>
                          <bdi dir="ltr">{event.request_id}</bdi>
                        </dd>
                      </div>
                      <AuditChanges
                        changes={auditChanges(undefined, event.details)}
                      />
                    </dl>
                  </details>
                </div>
                <time dateTime={event.created_at}>
                  {formatDateTime(event.created_at, locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
              </li>
            ))}
          </ol>
        ) : null}
        {page && !page.items.length ? (
          <EmptyNote icon="list" title={t("operatorAudit.empty")} />
        ) : null}
        {!page && busy ? (
          <p className={audit.loading} role="status">
            {t("operatorAudit.loading")}
          </p>
        ) : null}
        {failed ? (
          <div className={styles.pagination} role="alert">
            <span>{t("operatorAudit.failed")}</span>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => void load(filters, page?.next_cursor ?? undefined)}
            >
              {t("operatorAudit.retry")}
            </button>
          </div>
        ) : null}
        {!failed && page?.next_cursor ? (
          <div className={styles.pagination}>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busy}
              {...busyButton(busy)}
              onClick={() => void load(filters, page.next_cursor!)}
            >
              {t(busy ? "operatorAudit.loading" : "operatorAudit.more")}
            </button>
          </div>
        ) : null}
        {page?.truncated && !page.next_cursor ? <p className={audit.loading} role="status">{t("operatorAudit.truncated")}</p> : null}
      </div>
    </section>
  );
}
