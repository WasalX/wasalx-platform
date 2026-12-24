"use client";

import type { ReactNode } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatNumber } from "../lib/i18n/format.ts";
import { connectionDisplayState, connectionIsReady } from "../lib/connection-readiness.ts";
import { connectionNeedsAttention, issueDeliveries, unmatchedReviews, type DashboardData, type NavigationTarget } from "./dashboard-data";
import { type RecordRow, connectionNotReadyReasonKey, isDuplicateIdentityRejection, RelativeTime, duration, statusPresentation, Empty, reviewReason, safeNavigationTarget, DeliveryTable } from "./tenant-ui";

export function HomeOverview({
  data,
  navigate,
  onConnect,
  canConfigure,
  canReadCases,
  canReadReview,
  canManageTeam,
}: {
  data: DashboardData;
  navigate: (view: string, target?: NavigationTarget) => void;
  onConnect?: () => void;
  canConfigure: boolean;
  canReadCases: boolean;
  canReadReview: boolean;
  canManageTeam: boolean;
}) {
  const { t, locale } = useI18n();
  const working = data.connections.filter((connection) => connectionIsReady(connection)).length;
  const noConnections = data.connections.length === 0;
  const noneWorking = data.connections.length > 0 && working === 0;
  const activeGroups = data.groups.filter((g) => Boolean(g.enabled)).length;
  const health=data.health??{};const deliveryHealth=(health.deliveries as RecordRow|undefined)??{};const inboxHealth=(health.inbox as RecordRow|undefined)??{};const zammadHealth=(health.zammad as RecordRow|undefined)??{};
  const attentionDeliveries = issueDeliveries(data);
  const deliveryIssues = Math.max(attentionDeliveries.length, Number(deliveryHealth.terminal ?? 0) + Number(deliveryHealth.outcome_unknown ?? 0));
  const successful=data.deliveries.filter((d)=>["SENT","DELIVERED","READ"].includes(String(d.state))).length;
  const inProgressDeliveries = Number(
    deliveryHealth.pending ??
      data.deliveries.filter((d) =>
        ["QUEUED", "HELD", "SENDING", "PENDING", "FAILED_RETRYABLE"].includes(String(d.state)),
      ).length,
  );
  const success=data.deliveries.length?Math.round(successful/data.deliveries.length*1000)/10:null;
  const openUnmatchedReviews = canReadReview ? unmatchedReviews(data) : [];
  const reviewIssues = canReadReview
    ? (data.reviewSummary ? data.reviewSummary.attention : openUnmatchedReviews.length)
    : 0;
  const attentionConnections = data.connections.filter((row) => connectionNeedsAttention(row) && !isDuplicateIdentityRejection(row.action_reason));
  const connectionIssues = attentionConnections.length;
  const zammadState=String(zammadHealth.state??"").toUpperCase();
  const zammadIssue=Boolean(zammadState)&&zammadState!=="WORKING";
  const attention=deliveryIssues+reviewIssues+connectionIssues+(zammadIssue?1:0);
  const attentionItems: Array<{
    id: string;
    title: ReactNode;
    detail: string;
    tone: "warning" | "danger";
    actionLabel: string;
    onOpen: () => void;
  }> = [
    ...attentionConnections.map((connection) => {
      const state = connectionDisplayState(connection);
      const notReadyWorking = state === "WORKING" && !connectionIsReady(connection);
      const [statusKey, presentedTone] = statusPresentation(state);
      return {
        id: `connection-${String(connection.id)}`,
        title: <bdi>{String(connection.name)}</bdi>,
        detail: t(notReadyWorking ? connectionNotReadyReasonKey(connection) : statusKey),
        tone: notReadyWorking ? ("warning" as const) : presentedTone === "danger" ? ("danger" as const) : ("warning" as const),
        actionLabel: t("tenant.overview.attention.viewConnection"),
        onOpen: () => navigate("connections", { connection: String(connection.id) }),
      };
    }),
    ...attentionDeliveries.map((delivery) => {
      const review = canReadReview
        ? safeNavigationTarget(
            typeof delivery.outcome_review_id === "string" ? delivery.outcome_review_id : null,
            "review",
          )
        : null;
      const [statusKey] = statusPresentation(delivery.state);
      const reference =
        typeof delivery.ticket_number === "string" && delivery.ticket_number
          ? delivery.ticket_number
          : t("tenant.deliveries.table.noCase");
      return {
        id: `delivery-${String(delivery.id)}`,
        title: t("tenant.notifications.deliveryReview", { reference }),
        detail: t(statusKey),
        tone: String(delivery.state) === "OUTCOME_UNKNOWN" ? ("warning" as const) : ("danger" as const),
        actionLabel: t("tenant.overview.attention.viewDelivery"),
        onOpen: () =>
          navigate(
            "deliveries",
            canReadReview && review ? { workspace: "review", review } : { delivery: String(delivery.id) },
          ),
      };
    }),
    ...(canReadReview && openUnmatchedReviews.length > 0
      ? openUnmatchedReviews.map((review) => ({
          id: `review-${String(review.id)}`,
          title: reviewReason(review, t),
          detail: t("tenant.status.actionRequired"),
          tone: "warning" as const,
          actionLabel: t("tenant.overview.attention.openReviews"),
          onOpen: () => navigate("deliveries", { workspace: "review", review: String(review.id) }),
        }))
      : canReadReview && reviewIssues > 0
        ? [
            {
              id: "review-queue-summary",
              title: t("tenant.notifications.operatorReview"),
              detail: t("tenant.status.supervisorAction"),
              tone: "warning" as const,
              actionLabel: t("tenant.overview.attention.openReviews"),
              onOpen: () => navigate("deliveries", { workspace: "review" }),
            },
          ]
        : []),
    ...(zammadIssue
      ? [
          {
            id: "case-workspace-health",
            title: t("tenant.health.caseAttention"),
            detail: t("tenant.notifications.caseAttentionBody"),
            tone: "danger" as const,
            actionLabel: canManageTeam
              ? t("tenant.actions.openTeamAccess")
              : t("tenant.actions.viewDetails"),
            onOpen: () => {
              if (canManageTeam) navigate("team");
              else document.getElementById("system-health")?.scrollIntoView({ block: "center" });
            },
          },
        ]
      : []),
  ];
  const visibleAttentionItems = attentionItems.slice(0, 5);
  const hiddenAttentionCount = attentionItems.length - visibleAttentionItems.length;
  const openAttention = () => {
    const delivery = data.deliveries.find((row) => String(row.state).includes("FAILED") || String(row.state) === "OUTCOME_UNKNOWN");
    const connection = data.connections.find((row) => connectionNeedsAttention(row) && !isDuplicateIdentityRejection(row.action_reason));
    if (delivery) {
      const review = canReadReview
        ? safeNavigationTarget(typeof delivery.outcome_review_id === "string" ? delivery.outcome_review_id : null, "review")
        : null;
      navigate("deliveries", canReadReview && review ? { workspace: "review", review } : { delivery: String(delivery.id) });
    }
    else if (canReadReview && reviewIssues) navigate("deliveries", { workspace: "review" });
    else if (connection) navigate("connections", { connection: String(connection.id) });
    else document.getElementById("system-health")?.scrollIntoView({ block: "center" });
  };
  return (
    <>
      <div className="metrics">
        <button type="button" onClick={() => navigate("connections")} className="metric">
          <span>
            {t("tenant.overview.workingConnections")}
          </span>
          <strong>
            {formatNumber(working, locale)}
            <small> / {formatNumber(data.connections.length, locale)}</small>
          </strong>
          <footer>
            <b className={noConnections ? "" : connectionIssues || noneWorking ? "warning-text" : "positive"}>
              {noConnections
                ? t("tenant.overview.noNumbersConnected")
                : connectionIssues
                  ? t(
                      connectionIssues === 1
                        ? "tenant.overview.requireAction.one"
                        : "tenant.overview.requireAction",
                      { count: formatNumber(connectionIssues, locale) },
                    )
                  : noneWorking?t("tenant.health.noWorkingConnections"):t("tenant.overview.healthy")}
            </b>
            <span>
              {t(noConnections && canConfigure ? "tenant.overview.openConnections" : "tenant.actions.viewAll")}{" "}
              <span className="reading-arrow" aria-hidden="true">
                <MarketingIcon name="arrow" />
              </span>
            </span>
          </footer>
        </button>
        <button type="button" onClick={() => navigate("groups")} className="metric">
          <span>
            {t("tenant.overview.activeGroups")}
          </span>
          <strong>{formatNumber(activeGroups, locale)}</strong>
          <footer>
            <b>{t("tenant.overview.bindingsConfigured", { count: formatNumber(data.groups.filter(group=>group.zammad_group&&group.zammad_group!=="Not configured").length, locale) })}</b>
            <span>{t("tenant.actions.manage")} <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span></span>
          </footer>
        </button>
        <button type="button" onClick={() => navigate("deliveries")} className="metric">
          <span>
            {t("tenant.overview.deliverySuccess")}
          </span>
          <strong>{success===null?"—":formatNumber(success / 100, locale, { style:"percent", maximumFractionDigits:1 })}</strong>
          <footer>
            <b className="positive">{t("tenant.overview.successfulCount", { count: formatNumber(successful, locale) })}</b>
            <span>{t("tenant.overview.retainedCount", { count: formatNumber(data.deliveries.length, locale) })}</span>
          </footer>
        </button>
        <button
          type="button"
          onClick={openAttention}
          className={`metric ${attention ? "attention" : ""}`}
        >
          <span>
            {t("tenant.overview.needsAttention")}
          </span>
          <strong>{formatNumber(attention, locale)}</strong>
          <footer>
            <b className={attention?"warning-text":"positive"}>{t(attention?"tenant.status.actionRequired":"tenant.overview.healthy")}</b>
            <span>{t("tenant.actions.resolve")} <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span></span>
          </footer>
        </button>
      </div>
      {noConnections && canConfigure && onConnect ? (
        <section
          className="panel recent connections-panel overview-setup-panel"
          aria-labelledby="overview-connect-setup-title"
        >
          <div className="panel-heading">
            <div>
              <h2 id="overview-connect-setup-title">
                {t("tenant.overview.noNumbersConnected")}
              </h2>
              <p>{t("tenant.connections.messagingHelp")}</p>
            </div>
            <button
              className="button primary icon-action connect-number-action"
              type="button"
              aria-label={t("tenant.connections.connect")}
              title={t("tenant.connections.connect")}
              onClick={onConnect}
            >
              <MarketingIcon name="plus" />
              <span className="connect-number-action-label">
                {t("tenant.connections.connect")}
              </span>
            </button>
          </div>
        </section>
      ) : null}
      {visibleAttentionItems.length > 0 ? (
        <section className="panel recent" aria-labelledby="overview-attention-title">
          <div className="panel-heading">
            <div>
              <h2 id="overview-attention-title">{t("tenant.overview.attention.title")}</h2>
              <p>{t("tenant.overview.attention.description")}</p>
            </div>
            {hiddenAttentionCount > 0 ? (
              <span className="tag">
                {t(
                  hiddenAttentionCount === 1
                    ? "tenant.overview.attention.more.one"
                    : "tenant.overview.attention.more",
                  { count: formatNumber(hiddenAttentionCount, locale) },
                )}
              </span>
            ) : null}
          </div>
          <div className="health-list">
            {visibleAttentionItems.map((item) => (
              <div className="health-row" key={item.id}>
                <span className="health-icon warn" aria-hidden="true">!</span>
                <span>
                  <b>{item.title}</b>
                  <small className={item.tone === "danger" ? "danger-text" : "warning-text"}>
                    {item.detail}
                  </small>
                </span>
                <button type="button" className="text-button" onClick={item.onOpen}>
                  {item.actionLabel}{" "}
                  <span className="reading-arrow" aria-hidden="true">
                    <MarketingIcon name="arrow" />
                  </span>
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      <div className="overview-grid">
        <section className="panel activity-panel">
          <div className="panel-heading">
            <div>
              <h2>{t("tenant.overview.deliveryWindow")}</h2>
              <p>{t("tenant.overview.deliveryWindowDescription")}</p>
            </div>
          </div>
          <div className="health-list">
            <Health name={t("tenant.status.successful")} value={formatNumber(Number(deliveryHealth.successful??successful),locale)} detail={t("tenant.status.sentDeliveredRead")}/>
            <Health name={t("tenant.status.needsReview")} value={formatNumber(deliveryIssues+reviewIssues,locale)} detail={t("tenant.status.supervisorAction")} warn={deliveryIssues+reviewIssues>0}/>
            <Health name={t("tenant.overview.inProgressDeliveries")} value={formatNumber(inProgressDeliveries, locale)} detail={t("tenant.status.pendingSendingRetrying")}/>
            <Health name={t("tenant.overview.totalRetained")} value={formatNumber(Number(deliveryHealth.total??data.deliveries.length),locale)} detail={t("tenant.overview.currentWindow")}/>
          </div>
        </section>
        <section className="panel" id="system-health">
          <div className="panel-heading">
            <div>
              <h2>{t("tenant.health.title")}</h2>
              <p>{t("tenant.health.description")}</p>
            </div>
          </div>
          <div className="health-list">
            <Health name={t("tenant.health.incomingActivity")} value={duration(inboxHealth.queue_age_seconds, locale)} detail={t("tenant.health.oldestAcceptedMessage")} warn={Number(inboxHealth.queue_age_seconds??0)>60}/>
            <Health name={t("tenant.health.caseWorkspace")} value={zammadIssue?t("tenant.status.needsAttention"):t("tenant.status.working")} detail={zammadHealth.last_healthy_at?<><span>{t("tenant.health.lastHealthy")} </span><RelativeTime value={zammadHealth.last_healthy_at} pastOnly/></>:t("tenant.health.noRecentUpdate")} warn={zammadIssue}/>
            <Health name={t("tenant.health.pendingDeliveries")} value={duration(deliveryHealth.queue_age_seconds, locale)} detail={t("tenant.overview.oldestPendingDelivery")} warn={Number(deliveryHealth.queue_age_seconds??0)>60}/>
            {noConnections ? (
              <div className="health-row">
                <span className="rule-index" aria-hidden="true">—</span>
                <span>
                  <b>{t("tenant.health.whatsAppConnections")}</b>
                  <small>
                    <span className="status status-neutral">
                      <i aria-hidden="true" />
                      {t("tenant.overview.noNumbersConnected")}
                    </span>
                  </small>
                </span>
                <button type="button" className="text-button" onClick={() => navigate("connections")}>
                  {t(canConfigure ? "tenant.overview.openConnections" : "tenant.actions.viewAll")}{" "}
                  <span className="reading-arrow" aria-hidden="true">
                    <MarketingIcon name="arrow" />
                  </span>
                </button>
              </div>
            ) : (
              <Health
                name={t("tenant.health.whatsAppConnections")}
                value={`${formatNumber(working, locale)} / ${formatNumber(data.connections.length, locale)}`}
                detail={
                  connectionIssues
                    ? t(
                        connectionIssues === 1
                          ? "tenant.health.requireRecovery.one"
                          : "tenant.health.requireRecovery",
                        { count: formatNumber(connectionIssues, locale) },
                      )
                    : noneWorking
                      ? t("tenant.health.noWorkingConnections")
                      : t("tenant.health.noConnectionIncidents")
                }
                warn={connectionIssues>0||noneWorking}
              />
            )}
          </div>
        </section>
      </div>
      <section className="panel recent">
        <div className="panel-heading">
          <div>
            <h2>{t("tenant.overview.recentDeliveries")}</h2>
            <p>{t("tenant.overview.recentDeliveriesDescription")}</p>
          </div>
          <button
            type="button"
            className="text-button"
            onClick={() => navigate("deliveries")}
          >
            {t("tenant.overview.viewAllDeliveries")} <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span>
          </button>
        </div>
        {data.deliveries.length ? (
          <DeliveryTable rows={data.deliveries.slice(0, 4)} compact openCase={canReadCases ? (ticket) => navigate("inbox", { ticket }) : undefined} />
        ) : (
          <Empty
            title={t("tenant.deliveries.empty.title")}
            body={t("tenant.deliveries.empty.body")}
          />
        )}
      </section>
    </>
  );
}

function Health({
  name,
  value,
  detail,
  warn = false,
}: {
  name: string;
  value: string;
  detail: React.ReactNode;
  warn?: boolean;
}) {
  return (
    <div className="health-row">
      <span className={`health-icon ${warn ? "warn" : ""}`} aria-hidden="true">
        {warn ? "!" : "✓"}
      </span>
      <span>
        <b>{name}</b>
        <small>{detail}</small>
      </span>
      <strong>{value}</strong>
    </div>
  );
}
