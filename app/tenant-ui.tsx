"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n, useRelativeClock } from "./I18nProvider";
import { MarketingIcon, type IconName } from "./MarketingIcon";
import { formatDateTime, formatNativeDateValue, formatPastRelativeTime, formatRelativeTime } from "../lib/i18n/format.ts";
import { localizedUiError } from "../lib/ui-error.ts";
import { hasOpenModalDialog, isEditableShortcutTarget } from "./quick-jump-access.ts";
import { useSlashShortcut } from "./slash-shortcut";

export type RecordRow = Record<string, unknown>;
export type ConnectionDetailRow = RecordRow & {
  id: string;
  name: string;
  provider: string;
  state: string;
  phone?: string;
  phone_e164?: string;
  group_count?: number;
  last_heartbeat_at?: string | null;
  last_provider_event_at?: string | null;
  last_processed_provider_message_at?: string | null;
  meta_routing_configuration_ready?: boolean | null;
  meta_routing_reason?: string | null;
  action_reason?: string | null;
  disclosure_version?: string | null;
  provider_session_state?: string | null;
  provider_state?: string | null;
  onboarding_qr_ready_at?: string | null;
  onboarding_authorization_method?: "QR" | "PAIRING_CODE" | "PASSKEY" | null;
  onboarding_scan_acknowledged_at?: string | null;
  onboarding_scan_completed_at?: string | null;
  onboarding_working_at?: string | null;
  onboarding_timing_eligible?: boolean | null;
  onboarding_late_acknowledgement?: boolean | null;
  onboarding_human_seconds?: number | string | null;
  onboarding_provider_seconds?: number | string | null;
  worker_id?: string | null;
  worker_ready?: boolean | null;
  webhook_state?: string | null;
  webhook_admission_opened_at?: string | null;
  latest_operation_id?: string | null;
  latest_operation_type?: string | null;
  latest_operation_state?: string | null;
  latest_operation_attempts?: number | null;
  latest_operation_safe_error?: string | null;
  latest_operation_created_at?: string | null;
};

export const isDuplicateIdentityRejection = (reason: unknown) =>
  String(reason ?? "").startsWith("This WhatsApp account is already connected");

export const connectionNotReadyReasonKey = (row: RecordRow) =>
  String(row.provider).toUpperCase() === "META" && row.meta_routing_configuration_ready !== true
    ? row.meta_routing_reason === "CONFIGURATION_REQUIRED"
      ? "tenant.connection.guidance.metaRoutingRequired.title"
      : "tenant.connection.guidance.metaRoutingHeld.title"
    : "tenant.connections.inboundNotVerified";

export function RelativeTime({ value, pastOnly = false }: { value: unknown; pastOnly?: boolean }) {
  const { locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  if (!value) return <>{t("tenant.time.never")}</>;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return <>{t("tenant.time.invalid")}</>;
  return (
    <time dateTime={date.toISOString()} title={formatDateTime(date, locale)}>
      {pastOnly ? formatPastRelativeTime(date, locale, renderedAt) : formatRelativeTime(date, locale, renderedAt)}
    </time>
  );
}

export function exactTime(value: unknown, locale: "en" | "ar", fallback: string) {
  if (!value) return fallback;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? fallback : formatDateTime(date, locale);
}

export type TenantTranslator = ReturnType<typeof useI18n>["t"];

export function connectionMethod(value: unknown, t: TenantTranslator) {
  return String(value ?? "").toLowerCase() === "meta"
    ? t("tenant.connection.method.official")
    : t("tenant.connection.method.linkedDevice");
}

export async function apiError(response: Response) {
  const body = (await response.json().catch(() => ({}))) as { code?: unknown };
  const locale = typeof document !== "undefined" && document.documentElement.lang.toLowerCase().startsWith("ar") ? "ar" : "en";
  return localizedUiError(locale, { status: response.status, code: body.code }).message;
}

export function isOpaqueIdentifier(value: unknown) {
  const text = String(value ?? "").trim();
  return (
    /^[0-9a-f]{8}-[0-9a-f-]{27,}$/iu.test(text) ||
    /@(?:g\.us|c\.us)$/iu.test(text) ||
    /^(?:aud|conn|del|grp|req|review|tenant|user)[_-]/iu.test(text)
  );
}

export function requiresPrivilegedReauthentication(message: string | null) {
  return Boolean(message && /reauthenticate|authentication|sign in again|recent sign-in|سجّل الدخول مرة أخرى/i.test(message));
}

export function privilegedStepUpHref(returnTo: string) {
  return `/auth/login?step_up=privileged&return_to=${encodeURIComponent(returnTo)}`;
}

/** Shown next to an error that only a fresh sign-in can clear. */
export function ReauthenticateLink({ error, returnTo }: { error: string | null; returnTo: string }) {
  const { t } = useI18n();
  return requiresPrivilegedReauthentication(error) ? (
    <a className="button small secondary" href={privilegedStepUpHref(returnTo)}>
      {t("tenant.support.actions.reauthenticate")}
    </a>
  ) : null;
}

export function statusPresentation(value: unknown) {
  const normalized = String(value).toLowerCase();
  const parts = new Set(normalized.split(/[^a-z]+/u).filter(Boolean));
  const presentation = [
    [["disconnected", "stopped", "logged_out"], "common.status.disconnected", "danger"],
    [["inactive", "disabled", "consent_required"], "common.status.inactive", "neutral"],
    [["working"], "tenant.status.working", "success"],
    [["delivered"], "tenant.status.delivered", "success"],
    [["read"], "tenant.status.read", "success"],
    [["succeeded", "completed"], "tenant.status.completed", "success"],
    [["approved"], "tenant.status.approved", "success"],
    [["connected"], "common.status.connected", "success"],
    [["active"], "common.status.active", "success"],
    [["resolved"], "tenant.status.resolved", "success"],
    [["accepted"], "tenant.status.accepted", "success"],
    [["added"], "tenant.status.added", "success"],
    [["awaiting_auth", "scan_qr_code", "pairing_code_required", "passkey_required", "passkey_confirmation_required", "action"], "tenant.status.actionRequired", "warning"],
    [["retry"], "tenant.status.retrying", "warning"],
    [["connecting", "starting"], "tenant.status.connecting", "warning"],
    [["degraded"], "tenant.status.degraded", "warning"],
    [["outcome_unknown"], "tenant.status.outcomeUnknown", "warning"],
    [["unknown"], "tenant.status.unknown", "warning"],
    [["sent"], "tenant.status.sent", "warning"],
    [["blocked"], "tenant.status.blocked", "warning"],
    [["expired"], "tenant.status.expired", "warning"],
    [["draft"], "tenant.status.draft", "warning"],
    [["changed"], "tenant.status.changed", "warning"],
    [["pending", "queued", "staged", "provisioning", "running", "processing", "claimed", "sending"], "tenant.status.inProgress", "warning"],
    [["failed"], "common.status.failed", "danger"],
    [["revoked"], "tenant.status.revoked", "danger"],
    [["denied"], "tenant.status.denied", "danger"],
    [["discarded"], "tenant.status.discarded", "neutral"],
    [["cancelled", "canceled"], "tenant.status.cancelled", "danger"],
    [["removed"], "tenant.status.removed", "danger"],
    [["paused"], "tenant.status.paused", "neutral"],
    [["suspended"], "tenant.status.suspended", "warning"],
    [["released"], "tenant.status.released", "neutral"],
    [["retired"], "tenant.status.retired", "neutral"],
    [["open"], "tenant.status.open", "neutral"],
    [["unchanged"], "tenant.status.unchanged", "neutral"],
  ].find(([tokens]) => (tokens as string[]).some((token) => normalized === token || parts.has(token))) as [string[], string, string] | undefined;
  const [, label = "tenant.status.unknown", tone = "neutral"] = presentation ?? [];
  return [label, tone] as const;
}

export function Status({ value, tone: toneOverride }: { value: unknown; tone?: string }) {
  const { t } = useI18n();
  const [label, presentedTone] = statusPresentation(value);
  const tone = toneOverride ?? presentedTone;
  return (
    <span className={`status status-${tone}`}>
      <i />
      {t(label)}
    </span>
  );
}

export function Empty({
  title,
  body,
  action,
  icon = "box",
}: {
  title: string;
  body: string;
  action?: React.ReactNode;
  icon?: IconName;
}) {
  return (
    <div className="empty">
      <span className="empty-icon" aria-hidden="true"><MarketingIcon name={icon} /></span>
      <strong>{title}</strong>
      <p>{body}</p>
      {action}
    </div>
  );
}

/** A record whose detail request answers 404: the way back to its list, never retry. Its heading takes focus. */
export function DetailNotFound({
  title,
  body,
  backLabel,
  close,
}: {
  title: string;
  body: string;
  backLabel: string;
  close: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="connection-detail-error" role="alert">
      <span className="warning-box" aria-hidden="true">!</span>
      <div>
        <h3 ref={heading} tabIndex={-1}>{title}</h3>
        <p>{body}</p>
        <button type="button" className="button small secondary" onClick={close}>
          {backLabel}
        </button>
      </div>
    </div>
  );
}

export function WorkspaceLoading() {
  const { t } = useI18n();
  return (
    <div className="review-loading workspace-loading" role="status">
      <span aria-hidden="true" />
      <b>{t("tenant.loading.workspace")}</b>
    </div>
  );
}

// Lazy slots inside panels, drawers and dialogs: compact and labelled for the section, not the workspace.
// quiet: a slot that always loads beside another slot shows the same text without a second announcement.
export function SectionLoading({ quiet = false }: { quiet?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="review-loading compact" role={quiet ? undefined : "status"}>
      <span aria-hidden="true" />
      <b>{t("tenant.loading.section")}</b>
    </div>
  );
}

type ScrollRegionName = { "aria-label": string; "aria-labelledby"?: never } | { "aria-labelledby": string; "aria-label"?: never };

/** A named overflow area that keyboard users can focus and scroll (WCAG 2.1.1). */
export function ScrollRegion(props: Omit<React.ComponentPropsWithRef<"div">, "role" | "tabIndex" | "aria-label" | "aria-labelledby"> & ScrollRegionName) {
  return <div {...props} role="region" tabIndex={0} />;
}

/** Every native date or time field in app/ (#1445, DESIGN.md Inputs). The browser draws a native field's value in its
 * own interface language, so a line after the label repeats the chosen value once in the page locale. The line is the
 * field's description and sits outside the <label>, so it never joins the field's name. help: the field's own help
 * text, also outside the label and described before the value line (#1480), so the name is the label alone.
 * Controlled (value) or uncontrolled (defaultValue). */
export function NativeDateField({ label, help, error, value, defaultValue = "", onChange, ...props }: Omit<React.ComponentProps<"input">, "value" | "defaultValue" | "children" | "aria-describedby"> & { type: "date" | "datetime-local" | "time"; label: React.ReactNode; help?: React.ReactNode; error?: string | null; value?: string; defaultValue?: string }) {
  const { locale } = useI18n();
  const id = useId();
  const [own, setOwn] = useState(defaultValue);
  const shown = formatNativeDateValue(value ?? own, props.type, locale);
  const described = [error ? `${id}-error` : "", help ? `${id}-help` : "", shown ? `${id}-value` : ""].filter(Boolean).join(" ");
  return <div className="native-date-field">
    <label>{label}<input {...props} value={value} defaultValue={value === undefined ? defaultValue : undefined} aria-invalid={error ? true : undefined} aria-describedby={described || undefined} onChange={event => { setOwn(event.currentTarget.value); onChange?.(event); }} /></label>
    {error ? <small id={`${id}-error`} className="field-error">{error}</small> : null}
    {help ? <small id={`${id}-help`} className="native-date-help">{help}</small> : null}
    {shown ? <small id={`${id}-value`} className="native-date-value">{shown}</small> : null}
  </div>;
}

export function WideTable({ children, label }: { children: React.ReactNode; label?: string }) {
  const { t } = useI18n();
  return (
    <ScrollRegion className="table-scroll" aria-label={label ?? t("tenant.accessibility.scrollTable")}>
      <span className="table-scroll-cue" aria-hidden="true">
        {t("tenant.accessibility.scrollTableCue")}
      </span>
      {children}
    </ScrollRegion>
  );
}

export function Toolbar({
  query,
  setQuery,
  placeholder,
  children,
}: {
  query: string;
  setQuery: (q: string) => void;
  placeholder: string;
  children?: React.ReactNode;
}) {
  const { t } = useI18n();
  const searchRef = useRef<HTMLInputElement>(null);
  const slashOn = useSlashShortcut();
  useEffect(() => {
    if (!slashOn) return;
    const focusSearch = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.key !== "/"
      ) {
        return;
      }
      if (isEditableShortcutTarget(event.target) || hasOpenModalDialog(document)) {
        return;
      }
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [slashOn]);
  return (
    <div className="toolbar">
      <label className="search">
        <MarketingIcon name="search" />
        <input
          ref={searchRef}
          aria-label={placeholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder}
        />
        {/* Slash focuses the active list filter while Ctrl+K opens the global Quick-Jump palette. */}
        {slashOn ? <kbd aria-hidden="true">{t("common.shortcut.filter")}</kbd> : null}
      </label>
      {children}
    </div>
  );
}

export const REVIEW_REASON_KEYS = new Set([
  "identifier_limit_exceeded",
  "media_malware_detected",
  "media_too_large",
  "media_type_unsafe",
  "media_download_rejected",
  "outbound_media_rejected",
  "provider_delivery_failed",
  "provider_outcome_unknown",
  "non_retryable_review",
  "group_action_outcome_unknown",
]);
const REVIEW_STATE_KEYS = new Set(["open", "resolved", "discarded", "reprocess_queued"]);

export function reviewOriginalReason(row: RecordRow, t: TenantTranslator) {
  const reason = String(row.reason_code ?? "").toLowerCase();
  return REVIEW_REASON_KEYS.has(reason)
    ? t(`tenant.deliveries.review.reason.${reason}`)
    : t("tenant.deliveries.review.reason.unknown");
}

export function reviewReason(row: RecordRow, t: TenantTranslator) {
  const state = reviewState(row.state);
  return state === "resolved" || state === "discarded"
    ? t(`tenant.deliveries.review.closed.${state}`)
    : reviewOriginalReason(row, t);
}

export function reviewState(value: unknown) {
  const state = String(value ?? "").toLowerCase();
  return REVIEW_STATE_KEYS.has(state) ? state : "unknown";
}

// A note takes its status tag's color, so the two never disagree (#819).
export function safeNavigationTarget(value: string | null, kind: "connection" | "delivery" | "review" | "ticket" | "group" | "message") {
  const normalized = value?.trim().replace(/^#/u, "") ?? "";
  const hasControlCharacter = [...normalized].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 31 || codePoint === 127;
  });
  if (!normalized || normalized.length > 128 || hasControlCharacter) return null;
  if (kind === "ticket") return /^[1-9][0-9]{0,15}$/u.test(normalized) ? normalized : null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(normalized)) return null;
  return normalized.toLowerCase();
}
