import {
  isProblemDelivery,
  LISTED_PROBLEMS,
  type DashboardScope,
} from "../lib/dashboard-scope.ts";
import type { TriggerRule } from "../lib/domain";
import {
  connectionDisplayState,
  connectionIsReady,
} from "../lib/connection-readiness.ts";
import { formatNumber, isolate } from "../lib/i18n/format.ts";
import type { Locale } from "../lib/i18n/locales.ts";
import {
  unmatchedReviewItems,
  type ReviewSummary,
} from "../lib/operator-ui.ts";
import type { Hue } from "./design-system/kit";
import type { IconName } from "./MarketingIcon";
import {
  type RecordRow,
  type TenantTranslator,
  connectionNotReadyReasonKey,
  isDuplicateIdentityRejection,
  reviewReason,
  safeNavigationTarget,
  statusPresentation,
} from "./tenant-ui";

export type NavigationTarget = {
  connection?: string;
  delivery?: string;
  ticket?: string;
  group?: string;
  message?: string;
  workspace?: "review" | "groups" | "search";
  review?: string;
  tab?: string;
  bot?: string;
};

export type DashboardData = {
  /** What was loaded; a view that needs more waits for it. */
  scope?: DashboardScope;
  tenant: RecordRow;
  connections: RecordRow[];
  connectionsNextCursor?: string | null;
  groups: RecordRow[];
  rules: TriggerRule[];
  deliveries: RecordRow[];
  audit: RecordRow[];
  reviews?: RecordRow[];
  reviewSummary?: ReviewSummary | null;
  reviewQueueAvailable?: boolean;
  health?: RecordRow;
};

/**
 * The help desk's health at `now`. A good reading turns stale at the age the server sets, also while the page
 * stays open; a state other than WORKING is a real failure at any age.
 */
export function caseWorkspaceHealth(
  health: DashboardData["health"],
  now: number,
): {
  state: "none" | "working" | "stale" | "attention";
  /** The last good check, or null when there was none. */
  checkedAt: number | null;
} {
  const reading = (health?.zammad as RecordRow | undefined) ?? {};
  const time = Date.parse(String(reading.last_healthy_at ?? ""));
  const checkedAt = Number.isNaN(time) ? null : time;
  const reported = String(reading.state ?? "").toUpperCase();
  if (!reported) return { state: "none", checkedAt };
  if (reported !== "WORKING") return { state: "attention", checkedAt };
  const limit = Number(reading.stale_after_seconds ?? Number.NaN) * 1_000;
  const stale =
    reading.stale === true || (checkedAt !== null && now - checkedAt > limit);
  return { state: stale ? "stale" : "working", checkedAt };
}

export const connectionNeedsAttention = (row: RecordRow) =>
  ["CONNECTING", "ACTION_REQUIRED", "FAILED", "DEGRADED"].includes(
    connectionDisplayState(row),
  ) ||
  (connectionDisplayState(row) === "WORKING" && !connectionIsReady(row));

/** The newest problem deliveries; a view other than the message list loads only the ones that are listed. */
export const issueDeliveries = (data: DashboardData) =>
  data.deliveries.filter(isProblemDelivery);

/** Every problem delivery in the workspace, loaded or not. */
export function issueDeliveryCount(data: DashboardData) {
  const health = (data.health?.deliveries as RecordRow | undefined) ?? {};
  return Math.max(
    issueDeliveries(data).length,
    // An API from before `attention` leaves out the ones that it will try again.
    Number(
      health.attention ??
        Number(health.terminal ?? 0) + Number(health.outcome_unknown ?? 0),
    ),
  );
}

export const hasSentDeliveries = (data: DashboardData) =>
  Number(
    (data.health?.deliveries as RecordRow | undefined)?.total ??
      data.deliveries.length,
  ) > 0;

export function unmatchedReviews(data: DashboardData) {
  // A review of a problem delivery is already listed or counted with that delivery.
  return unmatchedReviewItems(
    issueDeliveries(data),
    (data.reviews ?? []).filter(
      (row) => !isProblemDelivery({ state: row.delivery_state }),
    ),
  );
}

export type AttentionItem = {
  id: string;
  kind: "number" | "message" | "helpDesk";
  icon: IconName;
  hue: Hue;
  title: string;
  detail: string;
  /** How many problems the item stands for. */
  count: number;
  /** Left out when the person cannot open anything that helps. */
  action?: { label: string; view: string; target?: NavigationTarget };
};

/** A message queue is late when its oldest message waited longer than this. */
const LATE_SECONDS = 60;
/** Keeps a customer or number name in its own direction inside a sentence. */

/** A waiting time in its largest unit, such as "22 min". */
export function shortWait(seconds: number, locale: Locale) {
  const minutes = Math.max(1, Math.floor(seconds / 60));
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 1_440
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / 1_440), "day"];
  return formatNumber(value, locale, {
    style: "unit",
    unit,
    unitDisplay: "short",
  });
}

/** Everything that needs a person, for Home and for the notifications. */
export function attentionItems(
  data: DashboardData,
  {
    canConfigure = false,
    canManageTeam = false,
    canReadReview,
    locale,
    t,
  }: {
    canConfigure?: boolean;
    canManageTeam?: boolean;
    canReadReview: boolean;
    locale: Locale;
    t: TenantTranslator;
  },
): AttentionItem[] {
  const health = data.health ?? {};
  const section = (name: string) =>
    (health[name] as RecordRow | undefined) ?? {};
  const deliveryHealth = section("deliveries");
  const items: AttentionItem[] = [];

  const numbers = data.connections.filter(
    (row) =>
      connectionNeedsAttention(row) &&
      !isDuplicateIdentityRejection(row.action_reason),
  );
  for (const row of numbers) {
    const state = connectionDisplayState(row);
    const name = isolate(String(row.name));
    const groups = Number(row.group_count ?? 0);
    const off = state === "FAILED" || state === "ACTION_REQUIRED";
    items.push({
      id: `connection-${String(row.id)}`,
      kind: "number",
      icon: "phone",
      hue: off ? "coral" : "amber",
      title: off
        ? t("home.need.numberOff", { name })
        : state === "CONNECTING"
          ? t("home.need.numberConnecting", { name })
          : state === "DEGRADED"
            ? t("home.need.numberUnstable", { name })
            : t("home.need.numberNotReady", { name }),
      detail:
        state === "WORKING"
          ? t(connectionNotReadyReasonKey(row))
          : groups > 0
            ? groups === 1
              ? t("home.need.groups.one")
              : t("home.need.groups", { count: formatNumber(groups, locale) })
            : t(statusPresentation(state)[0]),
      count: 1,
      action: {
        label:
          off && canConfigure
            ? t("home.need.reconnect")
            : t("home.need.openNumber"),
        view: "connections",
        target: { connection: String(row.id) },
      },
    });
  }

  // Paused or released numbers need nothing, but a workspace where no number works is never fine.
  if (
    numbers.length === 0 &&
    data.connections.length > 0 &&
    !data.connections.some(connectionIsReady)
  )
    items.push({
      id: "no-working-number",
      kind: "number",
      icon: "phone",
      hue: "coral",
      title: t("home.need.noneWorking"),
      detail: t("home.need.noneWorkingDetail"),
      count: 1,
      action: { label: t("home.need.openNumbers"), view: "connections" },
    });

  const deliveries = issueDeliveries(data);
  const deliveryTotal = issueDeliveryCount(data);
  for (const row of deliveries.slice(0, LISTED_PROBLEMS)) {
    const unknown = String(row.state) === "OUTCOME_UNKNOWN";
    const review = canReadReview
      ? safeNavigationTarget(
          typeof row.outcome_review_id === "string"
            ? row.outcome_review_id
            : null,
          "review",
        )
      : null;
    const about = [row.group_name, row.ticket_number]
      .filter((value) => typeof value === "string" && value !== "")
      .map((value) => isolate(String(value)))
      .join(" · ");
    items.push({
      id: `delivery-${String(row.id)}`,
      kind: "message",
      icon: "send",
      hue: "amber",
      title: unknown ? t("home.need.unknownReply") : t("home.need.notSent"),
      detail: about || t(statusPresentation(row.state)[0]),
      count: 1,
      action: {
        label: t("home.need.openMessage"),
        view: "deliveries",
        target: review
          ? { workspace: "review", review }
          : { delivery: String(row.id) },
      },
    });
  }
  const moreDeliveries =
    deliveryTotal - Math.min(deliveries.length, LISTED_PROBLEMS);
  if (moreDeliveries > 0)
    items.push({
      id: "deliveries-more",
      kind: "message",
      icon: "send",
      hue: "amber",
      title:
        moreDeliveries === 1
          ? t("home.need.moreReplies.one")
          : t("home.need.moreReplies", {
              count: formatNumber(moreDeliveries, locale),
            }),
      detail: t("home.need.moreRepliesDetail"),
      count: moreDeliveries,
      action: { label: t("home.need.openMessages"), view: "deliveries" },
    });

  if (canReadReview) {
    const reviews = unmatchedReviews(data);
    const reviewTotal = Math.max(
      reviews.length,
      data.reviewSummary?.attention ?? 0,
    );
    for (const row of reviews.slice(0, LISTED_PROBLEMS))
      items.push({
        id: `review-${String(row.id)}`,
        kind: "message",
        icon: "alert",
        hue: "amber",
        title: reviewReason(row, t),
        detail:
          [row.group_name, row.connection_name]
            .filter((value) => typeof value === "string" && value !== "")
            .map((value) => isolate(String(value)))
            .join(" · ") || t("tenant.status.actionRequired"),
        count: 1,
        action: {
          label: t("home.need.openReview"),
          view: "deliveries",
          target: { workspace: "review", review: String(row.id) },
        },
      });
    const moreReviews = reviewTotal - Math.min(reviews.length, LISTED_PROBLEMS);
    if (moreReviews > 0)
      items.push({
        id: "reviews-more",
        kind: "message",
        icon: "alert",
        hue: "amber",
        title:
          moreReviews === 1
            ? t("home.need.moreReviews.one")
            : t("home.need.moreReviews", {
                count: formatNumber(moreReviews, locale),
              }),
        detail: t("home.need.moreReviewsDetail"),
        count: moreReviews,
        action: {
          label: t("home.need.openReviews"),
          view: "deliveries",
          target: { workspace: "review" },
        },
      });
    if (data.reviewQueueAvailable === false)
      items.push({
        id: "review-queue-unavailable",
        kind: "message",
        icon: "alert",
        hue: "coral",
        title: t("home.need.reviewsUnavailable"),
        detail: t("home.need.reviewsUnavailableDetail"),
        count: 1,
        action: {
          label: t("home.need.openReviews"),
          view: "deliveries",
          target: { workspace: "review" },
        },
      });
  }

  for (const [id, age, title] of [
    ["inbox-late", section("inbox").queue_age_seconds, "home.need.inboundLate"],
    [
      "deliveries-late",
      deliveryHealth.queue_age_seconds,
      "home.need.outboundLate",
    ],
  ] as const) {
    const seconds = Number(age ?? 0);
    if (seconds > LATE_SECONDS)
      items.push({
        id,
        kind: "message",
        icon: "clock",
        hue: "amber",
        title: t(title),
        detail: t("home.need.lateDetail", { time: shortWait(seconds, locale) }),
        count: 1,
        action: { label: t("home.need.openMessages"), view: "deliveries" },
      });
  }

  // A failure is one at any age, so the time does not matter here.
  if (caseWorkspaceHealth(health, 0).state === "attention")
    items.push({
      id: "case-health",
      kind: "helpDesk",
      icon: "cases",
      hue: "coral",
      title: t("home.need.helpDesk"),
      detail: t("home.need.helpDeskDetail"),
      count: 1,
      action: canManageTeam
        ? { label: t("tenant.actions.openTeamAccess"), view: "team" }
        : undefined,
    });
  return items;
}

export const attentionTotal = (items: readonly AttentionItem[]) =>
  items.reduce((total, item) => total + item.count, 0);

/** The number on Home in the navigation; always the same as the list behind it. */
export const attentionCount = (data: DashboardData, canReadReview: boolean) =>
  attentionTotal(
    attentionItems(data, { canReadReview, locale: "en", t: (key) => key }),
  );
