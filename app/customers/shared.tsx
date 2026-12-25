"use client";

import { Fragment } from "react";
import {
  formatDateTime as formatLocalizedDateTime,
  formatNumber,
} from "../../lib/i18n/format";
import { operatorResponseFailure } from "../../lib/operator-ui";
import {
  localizedUiError,
  normalizeUiErrorCode,
  type UiErrorCode,
} from "../../lib/ui-error";
import type { ClientRoutingDefinition } from "../../packages/core/src/client-routing";
import { useI18n } from "../I18nProvider";

export type Row = Record<string, unknown>;
export type CatalogPage = { items: Row[]; next_cursor: string | null };
export type RoutingCatalog = {
  groups: Array<{
    id: string;
    name: string;
    active: boolean;
    serviceIdentityCanCreate: boolean;
  }>;
  owners: Array<{
    id: string;
    name: string;
    login: string;
    active: boolean;
    groupIds: string[];
  }>;
};
export type RoutingIntegration = {
  id: string;
  provider: "NOTION" | "ZOHO" | "HTTP_JSON";
  display_name: string;
  auth_scheme: "BEARER" | "HMAC";
  binding_reference: string | null;
  state: string;
  revision: number;
  source_id?: string | null;
  last_success_at?: unknown;
  latest_test_state?: unknown;
  latest_test_safe_error?: unknown;
};
export type RoutingCredentialForm = {
  integrationId: string | null;
  provider: "ZOHO" | "HTTP_JSON";
  displayName: string;
  authScheme: "BEARER" | "HMAC";
  credential: string;
  expectedRevision: number | null;
};
export type IntegrationCallbackHint = {
  result: "refresh" | "failed";
  integrationId: string | null;
};
export type OperatorError = { message: string; code: UiErrorCode | null };

export function syncLabel(
  source: ClientRoutingDefinition["sources"][number],
  locale: "en" | "ar",
  t: ReturnType<typeof useI18n>["t"],
) {
  if (source.syncMode === "MANUAL") return t("routing.sources.sync.manual");
  if (source.syncMode === "WEBHOOK") return t("routing.sources.sync.webhook");
  const interval = t("routing.sources.sync.interval", {
    minutes: formatNumber(Number(source.scheduleMinutes), locale),
  });
  return source.syncMode === "HYBRID"
    ? t("routing.sources.sync.hybrid", { interval })
    : interval;
}
export function sourceKindLabel(
  kind: ClientRoutingDefinition["sources"][number]["kind"],
  t: ReturnType<typeof useI18n>["t"],
) {
  if (kind === "NOTION") return t("routing.sources.kind.notion");
  if (kind === "ZOHO") return t("routing.sources.kind.zoho");
  if (kind === "HTTP_JSON") return t("routing.sources.kind.httpJson");
  return t("routing.sources.kind.manual");
}
export function matcherKindLabel(
  value: string,
  t: ReturnType<typeof useI18n>["t"],
) {
  const key = (
    {
      DOMAIN: "routing.editor.domain",
      EMAIL: "routing.editor.email",
      CLIENT_IDENTIFIER: "routing.editor.identifier",
      WHATSAPP_GROUP: "routing.editor.whatsappGroup",
    } as Record<string, string>
  )[value.toUpperCase()];
  return key ? t(key) : t("routing.clients.unknownMatcher");
}
// Long identifiers wrap after @ . : / _ - rather than mid-word.
export function breakAtSeparators(value: string) {
  return value.split(/(?<=[@.:/_-])/u).map((part, index) => (
    <Fragment key={index}>
      {index ? <wbr /> : null}
      {part}
    </Fragment>
  ));
}
export function groupLabel(
  catalog: RoutingCatalog,
  id: string,
  t: ReturnType<typeof useI18n>["t"],
) {
  return (
    catalog.groups.find((group) => group.id === id)?.name ??
    t("routing.clients.unavailableTeam")
  );
}
export function ownerLabel(
  catalog: RoutingCatalog,
  id: string,
  t: ReturnType<typeof useI18n>["t"],
) {
  return (
    catalog.owners.find((owner) => owner.id === id)?.name ??
    t("routing.clients.unavailableOwner")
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
    : formatLocalizedDateTime(date, locale, { dateStyle: "medium" });
}
export function formatDateTime(
  value: unknown,
  locale: "en" | "ar",
  t: ReturnType<typeof useI18n>["t"],
) {
  const date = new Date(String(value ?? ""));
  return Number.isNaN(date.getTime())
    ? t("automation.common.notRecorded")
    : formatLocalizedDateTime(date, locale, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}
export function message(
  problem: unknown,
  fallback: string,
  locale: "en" | "ar",
) {
  const code = normalizeUiErrorCode(problem);
  return code === "UNKNOWN"
    ? fallback
    : localizedUiError(locale, { code }).message;
}
/** A list is live, waiting as a draft, or an earlier one. */
export function VersionState({ value }: { value: unknown }) {
  const { t } = useI18n();
  const state = String(value);
  const [tone, label] =
    state === "ACTIVE"
      ? ["success", t("customers.state.live")]
      : state === "DRAFT"
        ? ["warning", t("customers.state.draft")]
        : ["neutral", t("customers.state.earlier")];
  return (
    <span className={`status status-${tone}`}>
      <i />
      {label}
    </span>
  );
}
export function State({ value }: { value: unknown }) {
  const { t } = useI18n();
  const normalized = String(value).toLowerCase();
  const tone = ["active", "connected"].includes(normalized)
    ? "success"
    : ["draft", "connecting"].includes(normalized)
      ? "warning"
      : normalized.includes("fail") ||
          ["conflict", "revoked"].includes(normalized)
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
      inactive: "common.status.inactive",
      connected: "common.status.connected",
      connecting: "tenant.status.connecting",
      disconnected: "common.status.disconnected",
      revoked: "tenant.status.revoked",
      pending: "common.status.pending",
      draft: "automation.status.draft",
      paused: "automation.status.paused",
      retired: "automation.status.retired",
      failed: "automation.status.failed",
      failed_terminal: "automation.status.failedTerminal",
      failed_retryable: "automation.status.failedRetryable",
      conflict: "automation.status.conflict",
      valid: "automation.status.valid",
      needs_attention: "automation.status.needsAttention",
      succeeded: "automation.status.succeeded",
      queued: "automation.status.queued",
      ready: "automation.status.ready",
      running: "automation.status.running",
      error: "automation.status.error",
      degraded: "automation.status.degraded",
      waiting: "automation.status.waiting",
    } as Record<string, string>
  )[normalized];
  return key ? t(key) : t("tenant.status.unknown");
}
export function isolate(value: string) {
  return `\u2068${value}\u2069`;
}
export async function routingData(
  requestError: (status: number) => string,
  cursor?: string,
  signal?: AbortSignal,
) {
  const query = cursor
    ? `?limit=25&cursor=${encodeURIComponent(cursor)}`
    : "?limit=25";
  const response = await fetch(`/api/client-routing/catalog${query}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw await operatorResponseFailure(
      response,
      requestError(response.status),
    );
  return (await response.json()) as CatalogPage;
}

export function appendCatalogRows(
  current: Row[],
  incoming: Row[],
  key: string,
) {
  const rows = new Map(current.map((row) => [String(row[key]), row]));
  for (const row of incoming) rows.set(String(row[key]), row);
  return [...rows.values()];
}
export function refreshCatalogRows(
  current: Row[],
  incoming: Row[],
  extended: boolean,
  key: string,
) {
  if (!extended)
    return incoming.map((row) => {
      const existing = current.find(
        (item) => String(item[key]) === String(row[key]),
      );
      return existing?.definition === undefined
        ? row
        : { ...row, definition: existing.definition };
    });
  const refreshed = new Map(incoming.map((row) => [String(row[key]), row]));
  return current
    .map((row) => {
      const replacement = refreshed.get(String(row[key]));
      if (!replacement) return row;
      refreshed.delete(String(row[key]));
      return row.definition === undefined
        ? replacement
        : { ...replacement, definition: row.definition };
    })
    .concat([...refreshed.values()]);
}
export function mergeCatalogDetail(current: Row[], detail: Row, key: string) {
  return current.map((row) =>
    String(row[key]) === String(detail[key]) ? { ...row, ...detail } : row,
  );
}
export async function routingCapabilitiesData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/client-routing/capabilities", {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw await operatorResponseFailure(
      response,
      requestError(response.status),
    );
  const value = (await response.json()) as {
    externalConnectorsEnabled?: unknown;
    notionOAuthEnabled?: unknown;
  };
  return {
    externalConnectorsEnabled: value.externalConnectorsEnabled === true,
    notionOAuthEnabled: value.notionOAuthEnabled === true,
  };
}
export async function routingSourceData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/client-routing/sources", {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw await operatorResponseFailure(
      response,
      requestError(response.status),
    );
  return (await response.json()) as Row[];
}
export async function routingCatalogData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/zammad/routing-catalogs", {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw await operatorResponseFailure(
      response,
      requestError(response.status),
    );
  const value = (await response.json()) as Partial<RoutingCatalog>;
  return {
    groups: Array.isArray(value.groups) ? value.groups : [],
    owners: Array.isArray(value.owners) ? value.owners : [],
  };
}
export async function routingIntegrationData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/client-routing/integrations", {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw await operatorResponseFailure(
      response,
      requestError(response.status),
    );
  return (await response.json()) as RoutingIntegration[];
}
export function operatorError(
  problem: unknown,
  fallback: string,
  locale: "en" | "ar",
): OperatorError {
  const code = normalizeUiErrorCode(problem);
  return {
    message: message(problem, fallback, locale),
    code: code === "UNKNOWN" ? null : code,
  };
}
export function isAbortError(problem: unknown) {
  return problem instanceof DOMException && problem.name === "AbortError";
}
