"use client";

import { useI18n } from "../I18nProvider";
import { formatDateTime } from "../../lib/i18n/format";
import { localizedUiError } from "../../lib/ui-error";
export type Row = Record<string, unknown>;

export type SupportTeam = {
  id: string;
  name: string;
  active: boolean;
  serviceIdentityCanCreate: boolean;
};

export type SupportOwner = {
  id: string;
  name: string;
  active: boolean;
  groupIds: string[];
};

export type BotMediaAsset = {
  id: string;
  filename: string;
  mime_type: string;
  byte_size: number;
  state: string;
};

export function isTicketEventFlowRow(row: Row) {
  return (
    row.kind === "TICKET_EVENT" ||
    Boolean(
      row.definition &&
      typeof row.definition === "object" &&
      "kind" in row.definition &&
      row.definition.kind === "TICKET_EVENT",
    )
  );
}

export function State({ value }: { value: unknown }) {
  const { t } = useI18n();
  const normalized = String(value).toLowerCase();
  const tone =
    normalized.includes("active") ||
    normalized.includes("valid") ||
    normalized.includes("working")
      ? "success"
      : normalized.includes("pause") ||
          normalized.includes("draft") ||
          normalized.includes("attention") ||
          normalized.includes("connecting") ||
          normalized.includes("action_required") ||
          normalized.includes("degraded")
        ? "warning"
        : normalized.includes("fail") || normalized.includes("revoked")
          ? "danger"
          : "neutral";
  return (
    <span className={`status status-${tone}`}>
      <i />
      {statusLabel(value, t)}
    </span>
  );
}

export function statusLabel(
  value: unknown,
  t: ReturnType<typeof useI18n>["t"],
) {
  const normalized = String(value).toLowerCase();
  const key = (
    {
      active: "automation.status.active",
      draft: "automation.status.draft",
      paused: "automation.status.paused",
      retired: "automation.status.retired",
      valid: "automation.status.valid",
      needs_attention: "automation.status.needsAttention",
      human: "automation.status.human",
      handoff_pending: "automation.status.handoffPending",
      action_pending: "automation.status.actionPending",
      outcome_unknown: "automation.status.outcomeUnknown",
      failed_terminal: "automation.status.failedTerminal",
      failed_retryable: "automation.status.failedRetryable",
      failed: "automation.status.failed",
      succeeded: "automation.status.succeeded",
      queued: "automation.status.queued",
      handoff_succeeded: "automation.status.handoffSucceeded",
      handoff_requested: "automation.status.handoffRequested",
      action_outcome_unknown: "automation.status.actionOutcomeUnknown",
      bot: "automation.status.bot",
      resolved: "automation.status.resolved",
      ready: "automation.status.ready",
      running: "automation.status.running",
      error: "automation.status.error",
      degraded: "automation.status.degraded",
      waiting: "automation.status.waiting",
      conflict: "automation.status.conflict",
      working: "tenant.status.working",
      connecting: "tenant.status.connecting",
      action_required: "tenant.status.actionRequired",
      revoked: "tenant.status.revoked",
      start: "bot.conversations.start",
      end: "bot.conversations.end",
    } as Record<string, string>
  )[normalized];
  return key ? t(key) : t("tenant.status.unknown");
}

export function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      <p>{body}</p>
    </div>
  );
}

export function formatTime(
  value: unknown,
  locale: "en" | "ar",
  t: ReturnType<typeof useI18n>["t"],
) {
  const date = new Date(String(value ?? ""));
  return Number.isNaN(date.getTime())
    ? t("automation.common.notRecorded")
    : formatDateTime(date, locale, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

export function isolate(value: string) {
  return `\u2068${value}\u2069`;
}

export function actionParts(value: unknown) {
  const key = String(value ?? "");
  const separator = key.indexOf(".");
  return separator > 0
    ? { plugin: key.slice(0, separator), action: key.slice(separator + 1) }
    : { plugin: "general", action: key };
}

export function actionPart(value: unknown) {
  return actionParts(value).action;
}

export function pluginLabel(value: string) {
  return value
    .replace(/[._-]+/gu, " ")
    .replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}

export function groupActions(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = actionParts(row.action_key).plugin;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups].map(([key, actions]) => ({ key, actions }));
}

export async function responseError(response: Response, fallback: string) {
  const body = (await response.json().catch(() => ({}))) as {
    code?: unknown;
  };
  const locale =
    typeof document !== "undefined" &&
    document.documentElement.lang.toLowerCase().startsWith("ar")
      ? "ar"
      : "en";
  return (
    localizedUiError(locale, { status: response.status, code: body.code })
      .message || fallback
  );
}
