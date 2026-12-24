import type { TriggerRule } from "../lib/domain";
import { connectionDisplayState, connectionIsReady } from "../lib/connection-readiness.ts";
import { unmatchedReviewItems, type ReviewSummary } from "../lib/operator-ui.ts";
import type { RecordRow } from "./tenant-ui";

export type NavigationTarget = {
  connection?: string;
  delivery?: string;
  ticket?: string;
  group?: string;
  message?: string;
  workspace?: "review" | "groups";
  review?: string;
  tab?: string;
};

export type DashboardData = {
  tenant: RecordRow;
  connections: RecordRow[];
  groups: RecordRow[];
  rules: TriggerRule[];
  deliveries: RecordRow[];
  audit: RecordRow[];
  reviews?: RecordRow[];
  reviewSummary?: ReviewSummary | null;
  reviewQueueAvailable?: boolean;
  health?: RecordRow;
};

export const connectionNeedsAttention = (row: RecordRow) =>
  ["CONNECTING", "ACTION_REQUIRED", "FAILED", "DEGRADED"].includes(connectionDisplayState(row))
  || (connectionDisplayState(row) === "WORKING" && !connectionIsReady(row));

export function issueDeliveries(data: DashboardData) {
  return data.deliveries.filter((delivery) =>
    String(delivery.state).includes("FAILED") || String(delivery.state) === "OUTCOME_UNKNOWN"
  );
}

export function unmatchedReviews(data: DashboardData) {
  return unmatchedReviewItems(issueDeliveries(data), data.reviews ?? []);
}
