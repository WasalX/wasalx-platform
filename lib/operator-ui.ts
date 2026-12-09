import type { Locale } from "./i18n/locales.ts";
import { localizedUiError, type UiErrorCode } from "./ui-error.ts";

export type CodedOperatorError = Error & { code: UiErrorCode };
export type OperatorFailure = { code: UiErrorCode; message: string };

// Only errors created from local translations may retain their message at the UI boundary.
const localOperatorFailures = new WeakSet<Error>();

export function operatorLocalFailure(message: string): Error {
  const error = new Error(message);
  localOperatorFailures.add(error);
  return error;
}

export function operatorFailure(
  error: unknown,
  fallback: string,
  locale: Locale = documentLocale(),
): OperatorFailure {
  const { code, message } = localizedUiError(locale, error);
  if (error instanceof Error && localOperatorFailures.has(error))
    return { code, message: error.message };
  return { code, message: code === "UNKNOWN" ? fallback : message };
}

export function operatorFailureMessage(
  error: unknown,
  fallback: string,
  locale?: Locale,
): string {
  return operatorFailure(error, fallback, locale).message;
}

export async function operatorResponseFailure(
  response: Response,
  fallback: string,
  locale: Locale = documentLocale(),
): Promise<CodedOperatorError> {
  const body = (await response.json().catch(() => ({}))) as { code?: unknown };
  const localized = localizedUiError(locale, {
    status: response.status,
    code: body.code,
  });
  return Object.assign(operatorLocalFailure(localized.message || fallback), {
    code: localized.code,
  });
}

const PUBLIC_REVIEW_METADATA_KEYS = new Set([
  "reference_count",
  "configured_limit",
  "media_type",
  "media_size",
  "attempt_count",
  "retry_requires_confirmation",
]);

export function visibleReviewMetadata(
  value: unknown,
  showDiagnostics: boolean,
  reviewState?: unknown,
): Array<[string, unknown]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const closed = reviewState === "RESOLVED" || reviewState === "DISCARDED";
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([key]) => !closed || key !== "retry_requires_confirmation",
  );
  if (showDiagnostics) return entries;
  return entries.filter(
    ([key, item]) =>
      PUBLIC_REVIEW_METADATA_KEYS.has(key) &&
      (typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"),
  );
}

export function unmatchedReviewItems(
  failedDeliveries: Array<Record<string, unknown>>,
  reviews: Array<Record<string, unknown>>,
) {
  const deliveryTickets = new Set(
    failedDeliveries
      .map(ticketReference)
      .filter((value): value is string => value !== null),
  );
  return reviews.filter((review) => {
    const ticket = ticketReference(review);
    return ticket === null || !deliveryTickets.has(ticket);
  });
}

export type ReviewSummary = { open: number; attention: number };

export function createLatestRequestFence() {
  let current = 0;
  return {
    begin() {
      current += 1;
      return current;
    },
    invalidate() {
      current += 1;
    },
    isCurrent(request: number) {
      return request === current;
    },
  };
}

export type LatestRequestFence = ReturnType<typeof createLatestRequestFence>;

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseReviewSummary(value: unknown): ReviewSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    !isNonNegativeSafeInteger(candidate.open) ||
    !isNonNegativeSafeInteger(candidate.attention)
  ) {
    return null;
  }
  return { open: candidate.open + 0, attention: candidate.attention + 0 };
}

export type ReviewSummaryResponse = { ok: boolean; json(): Promise<unknown> };

export type ReviewSummaryFetcher = (
  input: string,
  init?: { cache?: "no-store"; signal?: AbortSignal },
) => Promise<ReviewSummaryResponse>;

export async function readReviewSummaryResponse(
  response: ReviewSummaryResponse,
): Promise<ReviewSummary | null> {
  if (!response.ok) return null;
  try {
    return parseReviewSummary(await response.json());
  } catch {
    return null;
  }
}

export async function refreshReviewSummary(options: {
  fence: LatestRequestFence;
  apply: (summary: ReviewSummary | null) => void;
  fetcher?: ReviewSummaryFetcher;
  signal?: AbortSignal;
}): Promise<ReviewSummary | null | undefined> {
  const {
    fence,
    apply,
    fetcher = (input, init) => fetch(input, init),
    signal,
  } = options;
  const request = fence.begin();
  const isCurrent = () => !signal?.aborted && fence.isCurrent(request);
  try {
    const response = await fetcher("/api/reviews/summary", {
      cache: "no-store",
      signal,
    });
    const summary = await readReviewSummaryResponse(response);
    if (!isCurrent()) return undefined;
    apply(summary);
    return summary;
  } catch (problem) {
    if (
      (problem instanceof DOMException || problem instanceof Error) &&
      problem.name === "AbortError"
    ) {
      return undefined;
    }
    if (!isCurrent()) return undefined;
    apply(null);
    return null;
  }
}

export function confirmUnsavedNavigation(
  message: string,
  root: Pick<Document, "querySelector"> = document,
  confirm: (message: string) => boolean = window.confirm,
) {
  return !root.querySelector('[data-unsaved="true"]') || confirm(message);
}

export function shouldPauseAutomaticRefresh(
  root: Pick<Document, "querySelector"> = document,
) {
  return Boolean(
    root.querySelector(
      '[data-unsaved="true"], dialog[open] form, [contenteditable="true"]',
    ),
  );
}

function ticketReference(row: Record<string, unknown>) {
  const value =
    row.ticket_number ?? row.zammad_ticket_number ?? row.zammad_ticket_id;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const normalized = String(value).trim().replace(/^#/u, "");
  return normalized || null;
}

function documentLocale(): Locale {
  return typeof document !== "undefined" &&
    document.documentElement.lang.toLowerCase().startsWith("ar")
    ? "ar"
    : "en";
}

export function deliveryFailureGuidance(
  row: Record<string, unknown>,
): string | null {
  if (row.state !== "FAILED_TERMINAL" || !Array.isArray(row.delivery_attempts))
    return null;
  const latest = row.delivery_attempts.reduce<Record<string, unknown> | null>(
    (selected, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return selected;
      const attempt = value as Record<string, unknown>;
      return Number.isInteger(attempt.attempt_number) &&
        (!selected ||
          Number(attempt.attempt_number) > Number(selected.attempt_number))
        ? attempt
        : selected;
    },
    null,
  );
  return latest?.state === "FAILED_TERMINAL" &&
    latest.provider_code === "META_CUSTOMER_WINDOW_CLOSED"
    ? "tenant.deliveries.windowClosedGuidance"
    : null;
}

/**
 * The Overview case workspace row. Only a failing workspace state needs
 * attention. Any other state is verified only when the workspace was set up or
 * resumed, because nothing re-checks it on a schedule yet (#1511), so it is
 * never presented as a live "Working" reading (#1491).
 */
export function caseWorkspaceHealth(state: unknown): "attention" | "verifiedAtSetup" {
  const normalized = String(state ?? "").trim().toUpperCase();
  return normalized && normalized !== "WORKING" ? "attention" : "verifiedAtSetup";
}

/**
 * The shell status (top-bar environment and sidebar health card). Live
 * connection and delivery health comes from the reported status; the case
 * workspace is verified only at setup or resume until #1511, so it never turns
 * the status green on its own (#1491). A failing case workspace is danger, a
 * clear status with a setup-only case workspace is neutral, anything else is
 * warning.
 */
export function shellHealth(
  reportedStatus: unknown,
  caseWorkspaceState: unknown,
): { coreHealthy: boolean; tone: "danger" | "neutral" | "warning" } {
  const reported = String(reportedStatus ?? "").toLowerCase();
  const state = String(caseWorkspaceState ?? "").trim().toUpperCase();
  const coreHealthy = ["operational", "healthy", "ok"].includes(reported) && state === "WORKING";
  const tone = caseWorkspaceHealth(state) === "attention" ? "danger" : coreHealthy ? "neutral" : "warning";
  return { coreHealthy, tone };
}
