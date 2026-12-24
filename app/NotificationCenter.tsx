"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatNumber } from "../lib/i18n/format.ts";
import { issueDeliveries, unmatchedReviews, type DashboardData, type NavigationTarget } from "./dashboard-data";
import { type RecordRow, isDuplicateIdentityRejection, Empty, reviewReason, safeNavigationTarget } from "./tenant-ui";

export function NotificationCenter({
  data,
  navigate,
  canReadReview,
}: {
  data: DashboardData;
  navigate: (view: string, target?: NavigationTarget) => void;
  canReadReview: boolean;
}) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => trigger.current?.focus());
  }, []);
  const items = [
    ...data.connections
      .filter((connection) =>
        ["ACTION_REQUIRED", "FAILED", "DEGRADED"].includes(String(connection.state)) &&
        !isDuplicateIdentityRejection(connection.action_reason)
      )
      .map((connection) => ({
        id: `connection-${String(connection.id)}`,
        title: t("tenant.notifications.connectionAttention", { name: String(connection.name) }),
        body: t("tenant.notifications.connectionAttentionBody"),
        view: "connections",
        target: { connection: String(connection.id) },
        tone: "warning",
      })),
    ...issueDeliveries(data)
      .map((delivery) => ({
        id: `delivery-${String(delivery.id)}`,
        title: t("tenant.notifications.deliveryReview", { reference: typeof delivery.ticket_number === "string" ? delivery.ticket_number : t("tenant.deliveries.table.noCase") }),
        body: t("tenant.notifications.deliveryReviewBody"),
        view: "deliveries",
        target: canReadReview && String(delivery.state) === "OUTCOME_UNKNOWN" && safeNavigationTarget(typeof delivery.outcome_review_id === "string" ? delivery.outcome_review_id : null, "review")
          ? { workspace: "review" as const, review: String(delivery.outcome_review_id) }
          : { delivery: String(delivery.id) },
        tone: "danger",
      })),
    ...(canReadReview
      ? [
          ...unmatchedReviews(data).map((review) => ({
            id: `review-${String(review.id)}`,
            title: reviewReason(review, t),
            body: t("tenant.notifications.reviewQueueBody"),
            view: "deliveries",
            target: { workspace: "review" as const, review: String(review.id) },
            tone: "warning",
          })),
        ]
      : []),
    ...(canReadReview && data.reviewQueueAvailable === false
      ? [{
          id: "review-queue-unavailable",
          title: t("tenant.notifications.reviewQueueUnavailable"),
          body: t("tenant.notifications.reviewQueueUnavailableBody"),
          view: "deliveries",
          target: { workspace: "review" as const },
          tone: "danger",
        }]
      : []),
    ...(String((data.health?.zammad as RecordRow | undefined)?.state ?? "").toUpperCase() &&
    String((data.health?.zammad as RecordRow | undefined)?.state ?? "").toUpperCase() !== "WORKING"
      ? [{
          id: "case-health",
          title: t("tenant.health.caseAttention"),
          body: t("tenant.notifications.caseAttentionBody"),
          view: "overview",
          target: {},
          tone: "danger",
        }]
      : []),
  ];
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [close, open]);
  return (
    <div className="notification-center" ref={container}>
      <button
        ref={trigger}
        className="icon-button notification"
        aria-label={t(items.length === 1 ? "tenant.notifications.countOne" : "tenant.notifications.count", { count: formatNumber(items.length, locale) })}
        aria-expanded={open}
        aria-controls="operational-notifications"
        onClick={() => setOpen((value) => !value)}
      >
        <MarketingIcon name="bell" />{items.length ? <i /> : null}
      </button>
      {open ? (
        <section id="operational-notifications" className="notification-panel" aria-labelledby="operational-notifications-title">
          <header><span><h2 id="operational-notifications-title">{t("tenant.notifications.title")}</h2><small>{items.length ? t(items.length === 1 ? "tenant.notifications.needReview.one" : "tenant.notifications.needReview", { count: formatNumber(items.length, locale) }) : t("tenant.notifications.none")}</small></span><button className="text-button" onClick={() => close(true)}>{t("common.actions.close")}</button></header>
          {items.length ? <div className="notification-list">{items.map((item) => <button key={item.id} onClick={() => { close(true); navigate(item.view, item.target); }}><span className={`notification-mark ${item.tone}`} /><span><b><bdi>{item.title}</bdi></b><small>{item.body}</small></span><span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span></button>)}</div> : <Empty title={t("tenant.notifications.allClear")} body={t("tenant.notifications.allClearBody")} />}
        </section>
      ) : null}
    </div>
  );
}
