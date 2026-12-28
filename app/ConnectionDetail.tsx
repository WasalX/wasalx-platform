"use client";
import { createReplaceableRequestController } from "../lib/meta-capability-request";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { MetaGroupsCapability } from "../lib/control-plane-data";
import { ModalDialog, usePreserveSectionFocus } from "./ModalDialog";
import { guardBusyButton } from "./design-system/primitives";
import { RecordHead, RecordPage, RecordSheet } from "./RecordPage";
import { useI18n } from "./I18nProvider";
import { formatDateTime, formatNumber } from "../lib/i18n/format.ts";
import { operatorFailureMessage, operatorLocalFailure } from "../lib/operator-ui.ts";
import { useVisibleRefresh } from "./use-visible-refresh";
import { isAbortError } from "../lib/bot-conversations";
import { connectionAuthorizationState, connectionInboundIsReady, connectionTransportIsReady } from "../lib/connection-readiness.ts";
import { type ConnectionDetailRow, type RecordRow, isDuplicateIdentityRejection, RelativeTime, type TenantTranslator, connectionMethod, apiError, requiresPrivilegedReauthentication, privilegedStepUpHref, Status, DetailNotFound, SectionLoading } from "./tenant-ui";
import { ConnectionModal, metaAccessTokenError } from "./ConnectNumber";
import { Card, IconButton } from "./design-system/kit";
import { MarketingIcon } from "./MarketingIcon";
import { Fold, isNumberTab, NUMBER_TAB_KEY, NumberTabs, type NumberTab, ReadyToUse, RecentChanges, UsedIn } from "./number/NumberSections";
import { phoneNumberText } from "./number/number-sources";
import styles from "./number/number.module.css";
import { useDialogCloseGuard, DirtyCloseConfirmation } from "./dialog-close-guard";
import { metaAccessTokenProblem, officialGroupTextProblem } from "../packages/core/src/operator-field-rules.ts";

const MetaSignup = lazy(async () => ({ default: (await import("./MetaSignup")).MetaSignup }));
const MetaNumberRelease = lazy(async () => ({ default: (await import("./MetaNumberRelease")).MetaNumberRelease }));
// Once the Meta section code is cached its slot no longer suspends, so the number-release slot must announce instead (#325).
let metaSectionLoaded = false;
const MetaTemplatePreparation = lazy(async () => { const { MetaTemplatePreparation: loaded } = await import("./MetaTemplatePreparation"); metaSectionLoaded = true; return { default: loaded }; });
const MessageTemplates = lazy(async () => { const { MessageTemplates: loaded } = await import("./MessageTemplates"); metaSectionLoaded = true; return { default: loaded }; });
const MetaLegacyMigration = lazy(async () => ({ default: (await import("./MetaLegacyMigration")).MetaLegacyMigration }));
const MetaCoexistence = lazy(async () => ({ default: (await import("./MetaCoexistence")).MetaCoexistence }));
const MetaBillingDiagnostics = lazy(async () => ({ default: (await import("./MetaBillingDiagnostics")).MetaBillingDiagnostics }));
const MetaCostUsage = lazy(async () => ({ default: (await import("./MetaCostUsage")).MetaCostUsage }));
const MetaCustomerPaymentPolicy = lazy(async () => ({ default: (await import("./MetaCustomerPaymentPolicy")).MetaCustomerPaymentPolicy }));
const MetaRoutingConfiguration = lazy(async () => ({ default: (await import("./MetaRouting")).MetaRoutingConfiguration }));
const MetaSavedAccessActivation = lazy(async () => ({ default: (await import("./MetaSavedAccessActivation")).MetaSavedAccessActivation }));

type LifecycleAction = "start" | "restart" | "pause" | "disconnect" | "sync";

type PasskeyAssertionPayload = {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string | null;
  };
};

type PasskeyChallengePayload = {
  challenge: string;
  timeout?: number;
  rpId: "web.whatsapp.com";
  allowCredentials?: Array<{
    id: string;
    type: "public-key";
    transports?: Array<"ble" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb">;
  }>;
  userVerification?: "discouraged" | "preferred" | "required";
};

type AuthorizationRetry =
  | { kind: "qr" }
  | { kind: "pairing"; key: string; phoneNumber: string }
  | { kind: "passkey"; key: string; assertion: PasskeyAssertionPayload }
  | { kind: "confirm"; key: string };

type QrAuthorization = {
  imageDataUrl: string | null;
  providerState: string;
  issuedAt: string | null;
  expiresAt: string | null;
  sequence: number;
  expired: boolean;
};

const CONNECTION_STATE_GUIDANCE: Record<string, { titleKey: string; bodyKey: string }> = {
  PROVISIONING: {
    titleKey: "tenant.connection.guidance.provisioning.title",
    bodyKey: "tenant.connection.guidance.provisioning.body",
  },
  AWAITING_AUTH: {
    titleKey: "tenant.connection.guidance.awaitingAuthorization.title",
    bodyKey: "tenant.connection.guidance.awaitingAuthorization.body",
  },
  CONNECTING: {
    titleKey: "tenant.connection.guidance.connecting.title",
    bodyKey: "tenant.connection.guidance.connecting.body",
  },
  VERIFYING: {
    titleKey: "tenant.connection.guidance.verifying.title",
    bodyKey: "tenant.connection.guidance.verifying.body",
  },
  AWAITING_INBOUND: {
    titleKey: "tenant.connection.guidance.awaitingInbound.title",
    bodyKey: "tenant.connection.guidance.awaitingInbound.body",
  },
  META_ROUTING_REQUIRED: {
    titleKey: "tenant.connection.guidance.metaRoutingRequired.title",
    bodyKey: "tenant.connection.guidance.metaRoutingRequired.body",
  },
  META_ROUTING_HELD: {
    titleKey: "tenant.connection.guidance.metaRoutingHeld.title",
    bodyKey: "tenant.connection.guidance.metaRoutingHeld.body",
  },
  WORKING: {
    titleKey: "tenant.connection.guidance.working.title",
    bodyKey: "tenant.connection.guidance.working.body",
  },
  DEGRADED: {
    titleKey: "tenant.connection.guidance.degraded.title",
    bodyKey: "tenant.connection.guidance.degraded.body",
  },
  ACTION_REQUIRED: {
    titleKey: "tenant.connection.guidance.actionRequired.title",
    bodyKey: "tenant.connection.guidance.actionRequired.body",
  },
  FAILED: {
    titleKey: "tenant.connection.guidance.failed.title",
    bodyKey: "tenant.connection.guidance.failed.body",
  },
  PAUSED: {
    titleKey: "tenant.connection.guidance.paused.title",
    bodyKey: "tenant.connection.guidance.paused.body",
  },
  REVOKED: {
    titleKey: "tenant.connection.guidance.revoked.title",
    bodyKey: "tenant.connection.guidance.revoked.body",
  },
};

function exactTimeWithSeconds(value: unknown, locale: "en" | "ar", fallback: string) {
  if (!value) return fallback;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime())
    ? fallback
    : formatDateTime(date, locale, { dateStyle: "medium", timeStyle: "medium" });
}

const CONNECTION_LIFECYCLE_STATES = new Set([
  "provisioning",
  "awaiting_auth",
  "connecting",
  "working",
  "degraded",
  "action_required",
  "failed",
  "paused",
  "revoked",
  "queued",
  "running",
  "failed_retryable",
]);

function connectionStateText(value: unknown, t: TenantTranslator) {
  const state = String(value ?? "").toLowerCase();
  return t(CONNECTION_LIFECYCLE_STATES.has(state)
    ? `tenant.connection.lifecycle.state.${state}`
    : "tenant.status.unknown");
}

function authorizationState(value: unknown, t: TenantTranslator) {
  const state = String(value ?? "").toUpperCase();
  if (state === "LAST_VERIFIED") return t("tenant.connection.health.lastVerificationPassed");
  if (state === "PAUSED") return t("tenant.status.paused");
  if (state === "ACTION_REQUIRED") return t("tenant.status.actionRequired");
  if (state === "WORKING") return t("common.status.connected");
  if (["STARTING", "CONNECTING"].includes(state)) return t("tenant.status.connecting");
  if (["SCAN_QR_CODE", "PAIRING_CODE_REQUIRED", "PASSKEY_REQUIRED", "PASSKEY_CONFIRMATION_REQUIRED"].includes(state)) return t("tenant.status.actionRequired");
  if (["FAILED", "STOPPED", "REVOKED"].includes(state)) return t("tenant.status.needsAttention");
  return t("tenant.connection.notReported");
}

function authorizationTone(value: unknown) {
  const state = String(value ?? "").toUpperCase();
  if (["LAST_VERIFIED", "WORKING"].includes(state)) return "success";
  if (["FAILED", "STOPPED", "REVOKED"].includes(state)) return "danger";
  if (["ACTION_REQUIRED", "PAUSED", "SCAN_QR_CODE", "PAIRING_CODE_REQUIRED", "PASSKEY_REQUIRED", "PASSKEY_CONFIRMATION_REQUIRED"].includes(state)) return "warning";
  return "neutral";
}

function qrCountdown(milliseconds: number, locale: "en" | "ar") {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1_000));
  return `${formatNumber(Math.floor(seconds / 60), locale, { useGrouping: false })}:${formatNumber(seconds % 60, locale, { minimumIntegerDigits: 2, useGrouping: false })}`;
}

const WAHA_PASSKEY_CHROME_EXTENSION_ID = "ghpdcgnjffaaekflfpcgkgpbafmjldcp";
const PASSKEY_CLIENT_ERROR = {
  unavailable: "PASSKEY_EXTENSION_UNAVAILABLE",
  noResponse: "PASSKEY_EXTENSION_NO_RESPONSE",
  rejected: "PASSKEY_EXTENSION_REJECTED",
  invalidAssertion: "PASSKEY_ASSERTION_INVALID",
} as const;

function passkeyClientErrorMessage(error: unknown, t: TenantTranslator) {
  const code = error instanceof Error ? error.message : "";
  if (code === PASSKEY_CLIENT_ERROR.unavailable) return t("tenant.connection.errors.passkeyExtensionUnavailable");
  if (code === PASSKEY_CLIENT_ERROR.noResponse) return t("tenant.connection.errors.passkeyExtensionNoResponse");
  if (code === PASSKEY_CLIENT_ERROR.invalidAssertion) return t("tenant.connection.errors.assertionInvalid");
  return t("tenant.connection.errors.passkeyStep");
}

async function signPasskeyWithOfficialExtension(
  challenge: PasskeyChallengePayload,
): Promise<PasskeyAssertionPayload> {
  if (/firefox/i.test(navigator.userAgent)) {
    return passkeyAssertionFromUnknown(await callFirefoxPasskeyExtension(challenge));
  }
  const runtime = (window as typeof window & {
    chrome?: {
      runtime?: {
        lastError?: { message?: string };
        sendMessage(
          extensionId: string,
          message: unknown,
          callback: (response: unknown) => void,
        ): void;
      };
    };
  }).chrome?.runtime;
  if (!runtime?.sendMessage) {
    throw new Error(PASSKEY_CLIENT_ERROR.unavailable);
  }
  const response = await new Promise<unknown>((resolve, reject) => {
    runtime.sendMessage(
      WAHA_PASSKEY_CHROME_EXTENSION_ID,
      { type: "waha-passkey-sign", challenge },
      (value) => {
        if (runtime.lastError) {
          reject(new Error(PASSKEY_CLIENT_ERROR.noResponse));
          return;
        }
        resolve(value);
      },
    );
  });
  const record = response && typeof response === "object" ? response as Record<string, unknown> : null;
  if (record?.ok !== true) {
    throw new Error(PASSKEY_CLIENT_ERROR.rejected);
  }
  return passkeyAssertionFromUnknown(record.assertion);
}

function callFirefoxPasskeyExtension(challenge: PasskeyChallengePayload) {
  return new Promise<unknown>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error(PASSKEY_CLIENT_ERROR.noResponse));
    }, 120_000);
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data as Record<string, unknown> | null;
      if (
        !data ||
        data.source !== "waha-passkey-extension" ||
        data.requestId !== requestId
      ) return;
      cleanup();
      if (data.ok !== true) {
        reject(new Error(PASSKEY_CLIENT_ERROR.rejected));
        return;
      }
      resolve(data.assertion);
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    window.addEventListener("message", onMessage);
    window.postMessage(
      {
        source: "waha-passkey-page",
        requestId,
        type: "waha-passkey-sign",
        challenge,
      },
      window.location.origin,
    );
  });
}

function passkeyAssertionFromUnknown(value: unknown): PasskeyAssertionPayload {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
  const response = record?.response && typeof record.response === "object" && !Array.isArray(record.response)
    ? record.response as Record<string, unknown>
    : null;
  const base64 = (candidate: unknown, maxLength = 65_536) =>
    typeof candidate === "string" && candidate.length > 0 && candidate.length <= maxLength && /^[A-Za-z0-9+/_-]+={0,2}$/.test(candidate)
      ? candidate
      : null;
  const id = base64(record?.id, 16_384);
  const rawId = base64(record?.rawId, 16_384);
  const clientDataJSON = base64(response?.clientDataJSON);
  const authenticatorData = base64(response?.authenticatorData);
  const signature = base64(response?.signature);
  const userHandle = response?.userHandle === null ? null : base64(response?.userHandle);
  if (!id || !rawId || record?.type !== "public-key" || !clientDataJSON || !authenticatorData || !signature) {
    throw new Error(PASSKEY_CLIENT_ERROR.invalidAssertion);
  }
  return {
    id,
    rawId,
    type: "public-key",
    response: { clientDataJSON, authenticatorData, signature, userHandle },
  };
}

export { ConnectionModal };

export function ConnectionDetail({
  id,
  tenantId,
  actorId,
  canConfigure,
  canReadSettings,
  canWriteSettings,
  mutationHeaders,
  canReadAudit = false,
  canReadBots = false,
  canReadCosts = false,
  canExportCosts = false,
  groups,
  openView,
  onConnect,
  updated,
  close,
}: {
  id: string;
  tenantId: string;
  actorId: string;
  canConfigure: boolean;
  canReadSettings: boolean;
  canWriteSettings: boolean;
  mutationHeaders: Record<string, string>;
  /** Shows what people changed on this number. */
  canReadAudit?: boolean;
  /** Names the bot that answers private chats. */
  canReadBots?: boolean;
  canReadCosts?: boolean;
  canExportCosts?: boolean;
  /** The groups the workspace already loaded; only complete lists are counted. */
  groups?: RecordRow[];
  /** Opens the bots or groups screen from "Used in". */
  openView?: (view: "automation" | "groups") => void;
  /** Opens Connect number for a disconnected number; given only to roles that may connect numbers. */
  onConnect?: () => void;
  updated: (detail: ConnectionDetailRow) => void;
  close: () => void;
}) {
  const { t, locale } = useI18n();
  const [detail, setDetail] = useState<ConnectionDetailRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Another workspace's connection answers with the same 404 as an unknown one, so both show this one state.
  const [notFound, setNotFound] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<LifecycleAction | null>(null);
  const [checkingState, setCheckingState] = useState(false);
  const actionPending = pendingAction !== null;
  const actionTrigger = useRef<HTMLButtonElement | null>(null);
  const actionResult = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const trigger = actionTrigger.current;
    if (!trigger) return;
    if (notice) {
      actionTrigger.current = null;
      // The refresh can immediately make Start unavailable or remove Disconnect.
      // Move on acceptance, before that refresh, unless the operator moved first.
      if (trigger === document.activeElement || (!trigger.isConnected && document.activeElement === document.body)) {
        actionResult.current?.focus();
      }
      return;
    }
    if (!actionPending) actionTrigger.current = null;
  }, [actionPending, notice]);
  const [disconnecting, setDisconnecting] = useState(false);
  // A sign-in step leaves this page, so the open tab comes back with it; closing the number forgets it.
  const [chosenTab, setChosenTab] = useState<NumberTab | null>(() => {
    try {
      const stored = sessionStorage.getItem(NUMBER_TAB_KEY);
      return isNumberTab(stored) ? stored : null;
    } catch {
      return null;
    }
  });
  const chooseTab = (next: NumberTab) => {
    setChosenTab(next);
    try { sessionStorage.setItem(NUMBER_TAB_KEY, next); } catch { /* The tab just is not remembered. */ }
  };
  const [payment, setPayment] = useState<"PRESENT" | "NONE" | null>(null);
  const disconnectTrigger = useRef<HTMLButtonElement>(null);
  const disconnectInput = useRef<HTMLInputElement>(null);
  const restoreDisconnectFocus = useRef(false);
  const disconnectOpened = useRef(false);
  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => {
    try { sessionStorage.removeItem(NUMBER_TAB_KEY); } catch { /* Nothing was stored. */ }
  }, []);
  useEffect(() => {
    if (disconnecting) {
      disconnectInput.current?.focus();
      disconnectOpened.current = true;
      return;
    }
    if (!disconnectOpened.current) return;
    disconnectOpened.current = false;
    if (restoreDisconnectFocus.current) {
      restoreDisconnectFocus.current = false;
      disconnectTrigger.current?.focus();
    }
    // An accepted disconnect disables or removes the button that opened the question,
    // so focus goes to the next-step heading when revoked, or else the result or title.
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement)
      (
        (shellRef.current?.dataset.connectionState === "REVOKED"
          ? shellRef.current.querySelector<HTMLElement>("h3#connection-state-title")
          : null)
        ?? actionResult.current
        ?? shellRef.current?.querySelector<HTMLElement>("h3#connection-state-title, .modal-head h2")
      )?.focus({ preventScroll: true });
  }, [disconnecting]);
  const [confirmation, setConfirmation] = useState("");
  const [authorizationPending, setAuthorizationPending] = useState(false);
  const [authorizationError, setAuthorizationError] = useState<string | null>(null);
  const [authorizationNotice, setAuthorizationNotice] = useState<string | { kind: "qr" } | null>(null);
  const [qr, setQr] = useState<QrAuthorization | null>(null);
  const [qrExpanded, setQrExpanded] = useState(false);
  const autoLoadedQrReadyAt = useRef<string | null>(null);
  const autoLoadingQrReadyAt = useRef<string | null>(null);
  const autoQrRetryTimer = useRef<number | null>(null);
  const autoQrActive = useRef(true);
  const refreshGeneration = useRef(0);
  const [qrClock, setQrClock] = useState(() => Date.now());
  const [qrPollAttempt, setQrPollAttempt] = useState(0);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingPhone, setPairingPhone] = useState("");
  const [showPairingPhoneError, setShowPairingPhoneError] = useState(false);
  const pairingPhoneInput = useRef<HTMLInputElement>(null);
  const pairingSubmitButton = useRef<HTMLButtonElement>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [passkeyConfirmationCode, setPasskeyConfirmationCode] = useState<string | null>(null);
  const [passkeyChallenge, setPasskeyChallenge] = useState<PasskeyChallengePayload | null>(null);
  const [manualAssertion, setManualAssertion] = useState("");
  const [showManualAssertionError, setShowManualAssertionError] = useState(false);
  const manualAssertionInput = useRef<HTMLTextAreaElement>(null);
  const [advancedPasskeyOpen, setAdvancedPasskeyOpen] = useState(false);
  const [authorizationRetry, setAuthorizationRetry] = useState<AuthorizationRetry | null>(null);
  const [metaCredentialRevision, setMetaCredentialRevision] = useState(0);
  const [metaReconnectOpen, setMetaReconnectOpen] = useState(false);
  const metaReconnectTargetRevoked = useRef(false);
  const [metaReconnectPending, setMetaReconnectPending] = useState(false);
  const [metaNumberReleasePending, setMetaNumberReleasePending] = useState(false);
  const metaReconnectTrigger = useRef<HTMLButtonElement>(null);
  const restoreMetaReconnectFocus = useRef(false);
  useEffect(() => {
    if (!metaReconnectOpen && restoreMetaReconnectFocus.current) {
      restoreMetaReconnectFocus.current = false; metaReconnectTrigger.current?.focus();
    }
  }, [metaReconnectOpen]);
  const [metaGroupsAccepted, setMetaGroupsAccepted] = useState(false);
  const [dirtyDrafts, setDirtyDrafts] = useState<ReadonlySet<"authorization" | "credential" | "reconnect" | "group" | "safety" | "disconnect">>(() => new Set());
  const [retryIntent, setRetryIntent] = useState<{
    action: LifecycleAction;
    key: string;
    body: Record<string, unknown>;
  } | null>(null);
  const setDraftDirty = useCallback((source: "authorization" | "credential" | "reconnect" | "group" | "safety" | "disconnect", dirty: boolean) => {
    setDirtyDrafts((current) => {
      const next = new Set(current);
      if (dirty) next.add(source);
      else next.delete(source);
      return next;
    });
  }, []);
  const setSafetyDraftDirty = useCallback((dirty:boolean) => setDraftDirty("safety",dirty),[setDraftDirty]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const generation = ++refreshGeneration.current;
    try {
      const response = await fetch(`/api/connections/${encodeURIComponent(id)}`, {
        cache: "no-store",
        signal,
      });
      if (!response.ok) {
        if (generation !== refreshGeneration.current) return;
        if (response.status === 401) {
          const message = await apiError(response);
          setSessionExpired(true);
          setQr(null);
          setQrExpanded(false);
          setAuthorizationError(message);
          setLoadError(message);
          return;
        }
        if (response.status === 404) {
          setDetail(null);
          setLoadError(null);
          setNotFound(true);
          // The record is gone, so nothing in its open forms can be saved: drop them
          // rather than ask to discard them on close.
          setDirtyDrafts(new Set());
          setDisconnecting(false);
          setConfirmation("");
          restoreDisconnectFocus.current = false;
          setPairingOpen(false);
          setPairingPhone("");
          setShowPairingPhoneError(false);
          setManualAssertion("");
          setShowManualAssertionError(false);
          setMetaReconnectOpen(false);
          restoreMetaReconnectFocus.current = false;
          setMetaGroupsAccepted(false);
          setRetryIntent(null);
          return;
        }
        throw operatorLocalFailure(await apiError(response));
      }
      const nextDetail = (await response.json()) as ConnectionDetailRow;
      if (generation !== refreshGeneration.current) return;
      metaReconnectTargetRevoked.current = nextDetail.provider === "META" && String(nextDetail.state).toUpperCase() === "REVOKED";
      if (metaReconnectTargetRevoked.current) {
        setMetaReconnectOpen(false);
        setDraftDirty("reconnect", false);
        restoreMetaReconnectFocus.current = false;
      }
      setDetail(nextDetail);
      updated(nextDetail);
      setLoadError(null);
      setNotFound(false);
      setSessionExpired(false);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (generation !== refreshGeneration.current) return;
      setLoadError(
        operatorFailureMessage(error, t("tenant.connection.errors.load")),
      );
    } finally {
      if (generation === refreshGeneration.current) setLoading(false);
    }
  }, [id, t, updated, setDraftDirty]);

  const reload = useCallback(async () => {
    setLoading(true);
    await refresh();
  }, [refresh]);

  const checkState = useCallback(async () => {
    if (checkingState) return;
    setCheckingState(true);
    try {
      await refresh();
    } finally {
      setCheckingState(false);
    }
  }, [checkingState, refresh]);

  useEffect(() => {
    autoQrActive.current = true;
    autoLoadedQrReadyAt.current = null;
    autoLoadingQrReadyAt.current = null;
    if (autoQrRetryTimer.current !== null) window.clearTimeout(autoQrRetryTimer.current);
    autoQrRetryTimer.current = null;
    return () => {
      autoQrActive.current = false;
      if (autoQrRetryTimer.current !== null) window.clearTimeout(autoQrRetryTimer.current);
    };
  }, [id]);

  useEffect(() => {
    const controller = new AbortController();
    const initial = window.setTimeout(() => void refresh(controller.signal), 0);
    return () => {
      controller.abort();
      window.clearTimeout(initial);
    };
  }, [refresh]);
  const captureAction = (event: React.MouseEvent<HTMLButtonElement>) => {
    guardBusyButton(event);
    if (!event.defaultPrevented) {
      actionTrigger.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
    }
  };
  const runAction = async (
    action: LifecycleAction,
    existingIntent?: typeof retryIntent,
  ) => {
    if (actionPending) return;
    const intent = existingIntent ?? {
      action,
      key: crypto.randomUUID(),
      body: action === "disconnect" ? { confirmation: "DISCONNECT" }
        : action === "sync" && detail?.provider === "META" && !detail.disclosure_version && metaGroupsAccepted
          ? { eligibilityAccepted: true, eligibilityVersion: "2026-08-09" } : {},
    };
    if (!intent) return;
    setRetryIntent(intent);
    setPendingAction(intent.action);
    if (!existingIntent) setActionError(null);
    setNotice(null);
    const path = intent.action === "sync" ? "groups/sync" : intent.action;
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/${path}`,
        {
          method: "POST",
          headers: {
            ...mutationHeaders,
            "idempotency-key": intent.key,
          },
          body: JSON.stringify(intent.body),
        },
      );
      if (!response.ok) {
        const rejection: unknown = await response.clone().json().catch(() => null);
        if (rejection && typeof rejection === "object" && "code" in rejection && rejection.code === "META_SIGNUP_ADD_ACCESS_ACTIVATION_REQUIRED") {
          setRetryIntent(null);
          throw operatorLocalFailure(t("tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_ACTIVATION_REQUIRED"));
        }
        throw operatorLocalFailure(await apiError(response));
      }
      const accepted = (await response.json()) as {
        operation?: { type?: string; state?: string };
        duplicate?: boolean;
      };
      setActionError(null);
      setNotice(t(
        accepted.duplicate
          ? "tenant.connection.lifecycle.alreadyAccepted"
          : "tenant.connection.lifecycle.accepted",
        { action: t(`tenant.connection.lifecycle.action.${intent.action}`) },
      ));
      setRetryIntent(null);
      if (intent.body.eligibilityAccepted === true) {
        setMetaGroupsAccepted(false);
        setDraftDirty("group", false);
      }
      if (intent.action === "disconnect") {
        setDisconnecting(false);
        setConfirmation("");
        setDraftDirty("disconnect", false);
      }
      await refresh();
    } catch (error) {
      setActionError(
        operatorFailureMessage(error, t("tenant.connection.errors.lifecycle")),
      );
    } finally {
      setPendingAction(null);
    }
  };

  const loadQr = useCallback(async (silent = false) => {
    if (!silent) setAuthorizationPending(true);
    // A background freshness poll must not erase a visible failure before it
    // has produced a newer successful provider observation.
    if (!silent) {
      setAuthorizationError(null);
      setAuthorizationNotice(null);
    }
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/qr`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        if (response.status === 401) {
          setSessionExpired(true);
          setQr(null);
        }
        throw operatorLocalFailure(await apiError(response));
      }
      const result = (await response.json()) as QrAuthorization;
      setQr(result);
      setQrClock(Date.now());
      setSessionExpired(false);
      setAuthorizationError(null);
      setAuthorizationRetry(null);
      if (!silent) {
        setAuthorizationNotice({ kind: "qr" });
      }
      return true;
    } catch (error) {
      if (silent) {
        // Re-arm the expiry poll after a transient provider/network failure.
        // Without this tick, the one-shot timer would never run again because
        // the last provider QR object intentionally remains unchanged.
        setQrPollAttempt((attempt) => attempt + 1);
      } else {
        const message = operatorFailureMessage(error, t("tenant.connection.errors.qrLoad"));
        const expiresAt = qr?.expiresAt ? new Date(qr.expiresAt).getTime() : 0;
        const validQrPreserved = Boolean(
          !sessionExpired && qr?.imageDataUrl && !qr.expired && expiresAt > Date.now(),
        );
        setAuthorizationRetry({ kind: "qr" });
        setAuthorizationError(
          validQrPreserved
            ? t("tenant.connection.authorization.qr.lastValidPreserved", { message, expiresAt: exactTimeWithSeconds(qr?.expiresAt, locale, t("tenant.time.invalid")) })
            : message,
        );
      }
      return false;
    } finally {
      if (!silent) setAuthorizationPending(false);
    }
  }, [id, locale, qr, sessionExpired, t]);

  const sendPairingCode = async (intent: Extract<AuthorizationRetry, { kind: "pairing" }>) => {
    setAuthorizationPending(true);
    setAuthorizationError(null);
    setAuthorizationNotice(null);
    setAuthorizationRetry(intent);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/pairing-code`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": intent.key },
          body: JSON.stringify({ phoneNumber: intent.phoneNumber }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const result = (await response.json()) as { code: string };
      setPairingCode(result.code);
      setAuthorizationRetry(null);
      setShowPairingPhoneError(false);
      setDraftDirty("authorization", false);
      setAuthorizationNotice(t("tenant.connection.authorization.pairing.issued"));
    } catch (error) {
      setAuthorizationError(
        operatorFailureMessage(error, t("tenant.connection.errors.pairingRequest")),
      );
    } finally {
      setAuthorizationPending(false);
    }
  };

  const recordScanComplete = async () => {
    setAuthorizationPending(true);
    setAuthorizationError(null);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/scan-complete`,
        { method: "POST", headers: mutationHeaders, body: "{}" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const result = (await response.json()) as { providerWorkingAt?: string | null };
      setAuthorizationNotice(
        result.providerWorkingAt
          ? t("tenant.connection.authorization.scan.connected")
          : t("tenant.connection.authorization.scan.waiting"),
      );
      await refresh();
    } catch (error) {
      setAuthorizationError(operatorFailureMessage(error, t("tenant.connection.errors.scanAcknowledge")));
    } finally {
      setAuthorizationPending(false);
    }
  };

  const pairingPhoneTrimmed = pairingPhone.trim();
  const pairingPhoneError = /^\+[1-9]\d{5,19}$/.test(pairingPhoneTrimmed.replace(/[\s()-]/g, ""))
    ? null
    : t("tenant.connection.authorization.pairing.invalidNumber");
  const shownPairingPhoneError = showPairingPhoneError ? pairingPhoneError : null;

  const requestPairingCode = (event?: React.FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (authorizationPending) return;
    if (pairingPhoneError) {
      // Render the field error and its description before focus lands on the phone input (WCAG 3.3.1).
      flushSync(() => setShowPairingPhoneError(true));
      pairingPhoneInput.current?.focus();
      return;
    }
    setShowPairingPhoneError(false);
    // Enter in the phone field submits too; focus the busy button before the input disables.
    ((event?.nativeEvent as SubmitEvent | undefined)?.submitter ?? pairingSubmitButton.current)?.focus();
    void sendPairingCode({ kind: "pairing", key: crypto.randomUUID(), phoneNumber: pairingPhoneTrimmed });
  };

  const sendPasskey = async (intent: Extract<AuthorizationRetry, { kind: "passkey" }>) => {
    setAuthorizationPending(true);
    setAuthorizationError(null);
    setAuthorizationNotice(null);
    setAuthorizationRetry(intent);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/passkey`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": intent.key },
          body: JSON.stringify({ assertion: intent.assertion }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      setAuthorizationRetry(null);
      setShowManualAssertionError(false);
      setDraftDirty("authorization", false);
      setAuthorizationNotice(t("tenant.connection.authorization.passkey.accepted"));
      await refresh();
    } catch (error) {
      setAuthorizationError(
        operatorFailureMessage(error, t("tenant.connection.errors.passkeySubmit")),
      );
    } finally {
      setAuthorizationPending(false);
    }
  };

  const continuePasskey = async () => {
    setAuthorizationPending(true);
    setAuthorizationError(null);
    setAuthorizationNotice(null);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/passkey/challenge`,
        { cache: "no-store" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const challenge = (await response.json()) as PasskeyChallengePayload;
      if (challenge.rpId !== "web.whatsapp.com") {
        throw operatorLocalFailure(t("tenant.connection.errors.passkeyOrigin"));
      }
      setPasskeyChallenge(challenge);
      const assertion = await signPasskeyWithOfficialExtension(challenge);
      const intent: Extract<AuthorizationRetry, { kind: "passkey" }> = {
        kind: "passkey",
        key: crypto.randomUUID(),
        assertion,
      };
      setAuthorizationPending(false);
      await sendPasskey(intent);
    } catch (error) {
      setAuthorizationError(
        passkeyClientErrorMessage(error, t),
      );
      setAuthorizationPending(false);
    }
  };

  const copyPasskeyChallenge = async () => {
    if (!passkeyChallenge) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(passkeyChallenge, null, 2));
      setAuthorizationNotice(t("tenant.connection.authorization.passkey.challengeCopied"));
      setAuthorizationError(null);
    } catch {
      setAuthorizationError(t("tenant.connection.errors.challengeCopy"));
    }
  };

  const parsedManualAssertion = (() => {
    if (!manualAssertion.trim()) {
      return {
        assertion: null,
        error: t("tenant.connection.authorization.passkey.assertionRequired"),
      };
    }
    try {
      return {
        assertion: passkeyAssertionFromUnknown(JSON.parse(manualAssertion)),
        error: null,
      };
    } catch {
      return {
        assertion: null,
        error: t("tenant.connection.errors.assertionInvalid"),
      };
    }
  })();
  const shownManualAssertionError = showManualAssertionError
    ? parsedManualAssertion.error
    : null;

  const submitManualPasskeyAssertion = () => {
    if (authorizationPending) return;
    if (!parsedManualAssertion.assertion) {
      // Render the field error and its description before focus lands on the assertion field (WCAG 3.3.1).
      flushSync(() => setShowManualAssertionError(true));
      manualAssertionInput.current?.focus();
      return;
    }
    setShowManualAssertionError(false);
    void sendPasskey({ kind: "passkey", key: crypto.randomUUID(), assertion: parsedManualAssertion.assertion });
  };

  const loadPasskeyConfirmation = async () => {
    setAuthorizationPending(true);
    setAuthorizationError(null);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/passkey/confirmation`,
        { cache: "no-store" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const result = (await response.json()) as { code: string };
      setPasskeyConfirmationCode(result.code);
    } catch (error) {
      setAuthorizationError(
        operatorFailureMessage(error, t("tenant.connection.errors.confirmationLoad")),
      );
    } finally {
      setAuthorizationPending(false);
    }
  };

  const sendPasskeyConfirmation = async (intent: Extract<AuthorizationRetry, { kind: "confirm" }>) => {
    setAuthorizationPending(true);
    setAuthorizationError(null);
    setAuthorizationNotice(null);
    setAuthorizationRetry(intent);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(id)}/auth/passkey/confirm`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": intent.key },
          body: "{}",
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      setAuthorizationRetry(null);
      setAuthorizationNotice(t("tenant.connection.authorization.passkey.confirmationAccepted"));
      await refresh();
    } catch (error) {
      setAuthorizationError(
        operatorFailureMessage(error, t("tenant.connection.errors.confirmationSubmit")),
      );
    } finally {
      setAuthorizationPending(false);
    }
  };

  const retryAuthorization = () => {
    if (authorizationRetry?.kind === "qr") void loadQr();
    else if (authorizationRetry?.kind === "pairing") void sendPairingCode(authorizationRetry);
    else if (authorizationRetry?.kind === "passkey") void sendPasskey(authorizationRetry);
    else if (authorizationRetry?.kind === "confirm") void sendPasskeyConfirmation(authorizationRetry);
  };

  const state = String(detail?.state ?? "PROVISIONING").toUpperCase();
  const duplicateIdentity = isDuplicateIdentityRejection(detail?.action_reason);
  const providerState = String(
    detail?.provider_state ?? detail?.provider_session_state ?? "",
  ).toUpperCase();
  const transportReady = detail ? connectionTransportIsReady(detail) : false;
  const inboundReady = detail ? connectionInboundIsReady(detail) : false;
  const routingHeld = String(detail?.provider).toUpperCase()==="META" && detail?.meta_routing_configuration_ready!==true;
  const guidanceState = state === "WORKING" ? !transportReady ? "VERIFYING" : routingHeld
    ? detail?.meta_routing_reason==="CONFIGURATION_REQUIRED" ? "META_ROUTING_REQUIRED" : "META_ROUTING_HELD"
    : !inboundReady ? "AWAITING_INBOUND" : state : state;
  const guidance = duplicateIdentity
    ? state === "REVOKED"
      ? {
          titleKey: "tenant.connection.guidance.duplicateRemoved.title",
          bodyKey: "tenant.connection.guidance.duplicateRemoved.body",
        }
      : {
          titleKey: "tenant.connection.guidance.duplicateDetected.title",
          bodyKey: "tenant.connection.guidance.duplicateDetected.body",
        }
    : guidanceState === "WORKING" && String(detail?.provider).toUpperCase() === "META"
      ? { titleKey: "tenant.connection.health.lastVerification", bodyKey: "tenant.connection.health.lastVerificationPassed" }
    : state === "ACTION_REQUIRED" && String(detail?.provider).toUpperCase() === "META"
      ? { titleKey: "tenant.connection.guidance.actionRequired.title", bodyKey: "tenant.connection.guidance.metaActionRequired.body" }
      : CONNECTION_STATE_GUIDANCE[guidanceState] ?? CONNECTION_STATE_GUIDANCE.PROVISIONING;
  const operationState = String(detail?.latest_operation_state ?? "").toUpperCase();
  const operationPending = ["STAGED", "QUEUED", "RUNNING", "FAILED_RETRYABLE"].includes(
    operationState,
  );
  const metaReconnectReview = state === "PAUSED" || (operationPending && detail?.latest_operation_type === "ROTATE_META_CREDENTIAL");
  const lifecycleTransitionPending =
    operationPending ||
    ["PROVISIONING", "CONNECTING"].includes(state) ||
    (state === "AWAITING_AUTH" && ["", "STARTING", "CONNECTING"].includes(providerState));
  const authorizationHealthState = connectionAuthorizationState(detail ?? {});
  useVisibleRefresh(
    (signal) => refresh(signal),
    !actionPending && !authorizationPending && !metaReconnectPending && !metaNumberReleasePending && !disconnecting
      && (dirtyDrafts.size === 0 || (dirtyDrafts.size === 1 && dirtyDrafts.has("reconnect"))),
    lifecycleTransitionPending ? 2_000 : 30_000,
  );
  const closeGuard = useDialogCloseGuard(
    close,
    actionPending || authorizationPending || metaReconnectPending || metaNumberReleasePending,
    dirtyDrafts.size > 0,
    dirtyDrafts,
  );
  // When the body swaps (loading, not found, failed, loaded) and takes the focused
  // control with it, focus moves to the new content's heading, never the page body.
  // DetailNotFound takes focus on its own heading.
  const bodyState = loading ? "loading" : notFound ? "notFound" : loadError && !detail ? "error" : detail ? "loaded" : "empty";
  // Nested provider panels commit independently. A result can replace its
  // button (or an intermediate status) without changing the dialog body.
  usePreserveSectionFocus(shellRef);
  const previousBodyState = useRef(bodyState);
  useLayoutEffect(() => {
    const previous = previousBodyState.current;
    previousBodyState.current = bodyState;
    if (previous === bodyState) return;
    const active = document.activeElement;
    const focusLost = !active || active === document.body || active === document.documentElement;
    if (!focusLost) return;
    const shell = shellRef.current;
    (shell?.querySelector<HTMLElement>("[data-connection-body-heading]") ?? shell?.querySelector<HTMLElement>(".modal-head h2"))
      ?.focus({ preventScroll: true });
  }, [bodyState]);
  const previousState = useRef(state);
  useLayoutEffect(() => {
    const previous = previousState.current;
    previousState.current = state;
    if (previous === state || !detail) return;
    const active = document.activeElement;
    const focusLost = !active || active === document.body || active === document.documentElement;
    // When a section holding focus disappears after disconnect (or disconnect completes to REVOKED),
    // move focus to the next-step heading, never document.body (#1520).
    if (!focusLost && !(state === "REVOKED" && active === actionResult.current)) return;
    const shell = shellRef.current;
    (shell?.querySelector<HTMLElement>("h3#connection-state-title") ?? shell?.querySelector<HTMLElement>(".modal-head h2"))
      ?.focus({ preventScroll: true });
  }, [detail, state]);
  const canStart = ["PAUSED", "FAILED", "ACTION_REQUIRED"].includes(state);
  const canRestart = [
    "AWAITING_AUTH",
    "CONNECTING",
    "WORKING",
    "DEGRADED",
    "ACTION_REQUIRED",
    "FAILED",
    "PAUSED",
  ].includes(state);
  const canPause = [
    "AWAITING_AUTH",
    "CONNECTING",
    "WORKING",
    "DEGRADED",
    "ACTION_REQUIRED",
    "FAILED",
  ].includes(state);
  const syncRecoveryNeeded = state !== "REVOKED" && ((
    String(detail?.latest_operation_type ?? "").toUpperCase() === "SYNC_GROUPS" &&
    operationState === "FAILED_TERMINAL"
  ) || (detail?.provider === "META" && !detail.disclosure_version));
  const canSync = syncRecoveryNeeded && ["WORKING", "DEGRADED"].includes(state);
  const canDisconnect = state !== "REVOKED";
  const scanAcknowledgementNeeded =
    detail?.provider === "WAHA" &&
    detail.onboarding_authorization_method === "QR" &&
    Boolean(detail.onboarding_qr_ready_at) &&
    !detail.onboarding_scan_acknowledged_at &&
    ((state === "AWAITING_AUTH" && providerState === "SCAN_QR_CODE") ||
      (state === "WORKING" &&
        providerState === "WORKING" &&
        Boolean(detail.onboarding_working_at)));
  const authorizationNeeded =
    !duplicateIdentity && detail?.provider === "WAHA" &&
    (Boolean(authorizationError || sessionExpired) || scanAcknowledgementNeeded || Boolean(detail?.onboarding_scan_acknowledged_at && authorizationNotice) ||
      ["AWAITING_AUTH", "ACTION_REQUIRED"].includes(state) ||
      [
        "SCAN_QR_CODE",
        "PASSKEY_REQUIRED",
        "PASSKEY_CONFIRMATION_REQUIRED",
      ].includes(providerState));
  const authorizationReady =
    canConfigure && state === "AWAITING_AUTH" && !operationPending;

  useEffect(() => {
    const clear = window.setTimeout(() => {
      if (providerState !== "SCAN_QR_CODE") {
        setQr(null);
        setQrExpanded(false);
        setPairingCode(null);
        setPairingOpen(false);
        setShowPairingPhoneError(false);
      }
      if (providerState !== "PASSKEY_CONFIRMATION_REQUIRED") {
        setPasskeyConfirmationCode(null);
      }
      if (providerState !== "PASSKEY_REQUIRED") {
        setPasskeyChallenge(null);
        setManualAssertion("");
        setShowManualAssertionError(false);
        setAdvancedPasskeyOpen(false);
      }
    }, 0);
    return () => window.clearTimeout(clear);
  }, [providerState]);

  useEffect(() => {
    const qrReadyAt = String(detail?.onboarding_qr_ready_at ?? "");
    if (
      !qrReadyAt ||
      autoLoadedQrReadyAt.current === qrReadyAt ||
      autoLoadingQrReadyAt.current === qrReadyAt ||
      autoQrRetryTimer.current !== null ||
      !canConfigure ||
      state !== "AWAITING_AUTH" ||
      providerState !== "SCAN_QR_CODE" ||
      operationPending ||
      authorizationPending ||
      qr ||
      sessionExpired
    ) return;
    autoLoadingQrReadyAt.current = qrReadyAt;
    void loadQr().then((loaded) => {
      if (!autoQrActive.current) return;
      autoLoadingQrReadyAt.current = null;
      if (loaded) {
        autoLoadedQrReadyAt.current = qrReadyAt;
        return;
      }
      autoQrRetryTimer.current = window.setTimeout(() => {
        autoQrRetryTimer.current = null;
        setQrPollAttempt((attempt) => attempt + 1);
      }, 2_000);
    });
  }, [authorizationPending, canConfigure, detail?.onboarding_qr_ready_at, loadQr, operationPending, providerState, qr, qrPollAttempt, sessionExpired, state]);

  useEffect(() => {
    if (!qr) return;
    const timer = window.setInterval(() => setQrClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [qr]);

  useEffect(() => {
    if (!qr || providerState !== "SCAN_QR_CODE" || sessionExpired) return;
    const expiresAt = qr.expiresAt ? new Date(qr.expiresAt).getTime() : 0;
    const delay = expiresAt > Date.now()
      ? Math.max(1_000, expiresAt - Date.now() + 750)
      : 5_000;
    const timer = window.setTimeout(() => void loadQr(true), delay);
    return () => window.clearTimeout(timer);
  }, [loadQr, providerState, qr, qrPollAttempt, sessionExpired]);

  const qrExpiresAt = qr?.expiresAt ? new Date(qr.expiresAt).getTime() : 0;
  const qrExpired = Boolean(qr && (qr.expired || !qrExpiresAt || qrClock >= qrExpiresAt));
  useEffect(() => {
    const clear = window.setTimeout(() => {
      if (!qr?.imageDataUrl || qrExpired) setQrExpanded(false);
    }, 0);
    return () => window.clearTimeout(clear);
  }, [qr?.imageDataUrl, qrExpired]);
  const lifecycleActionText = (value: unknown) => {
    const action = String(value ?? "").toLowerCase();
    if (action === "verify_meta_billing") return t("tenant.connection.payment.check");
    return t(["start", "restart", "pause", "sync", "disconnect"].includes(action)
      ? `tenant.connection.lifecycle.action.${action}`
      : "tenant.connection.lifecycle.action.operation");
  };
  const official = detail?.provider === "META";
  const revoked = state === "REVOKED";
  // One primary action per screen: lifecycle actions in the header, or state-led next step in the banner (#1499).
  const nextAction: "start" | "restart" | null =
    !canConfigure || duplicateIdentity || sessionExpired
      ? null
      : canStart && !(official && state === "ACTION_REQUIRED")
        ? "start"
        : state === "DEGRADED"
          ? "restart"
          : null;
  const bannerAction: "connect" | "check" | "authorize" | "metaAccess" | null =
    nextAction || duplicateIdentity || sessionExpired
      ? null
      : revoked
        ? canConfigure && onConnect
          ? "connect"
          : null
        : ["PROVISIONING", "CONNECTING"].includes(state) ||
            (state === "WORKING" && !transportReady) ||
            (state === "AWAITING_AUTH" && operationPending)
          ? "check"
          : state === "AWAITING_AUTH" && detail?.provider === "WAHA" && canConfigure
            ? "authorize"
            : official && state === "ACTION_REQUIRED" && canConfigure && !metaReconnectOpen
              ? "metaAccess"
              : null;
  const lifecycleButton = (action: "start" | "restart" | "pause", primary = false) => (
    <button
      type="button"
      className={primary ? "button primary" : "button"}
      disabled={pendingAction !== action && (metaReconnectOpen || operationPending || actionPending || authorizationPending)}
      aria-busy={(pendingAction === action) || undefined}
      aria-disabled={(pendingAction === action) || undefined}
      onClickCapture={captureAction}
      onClick={() => void runAction(action)}
    >
      {t(action === "pause" ? "number.pauseSending" : `tenant.connection.lifecycle.action.${action}`)}
    </button>
  );
  const receiving = state === "WORKING" && transportReady && !routingHeld;
  const accountNeeded = ["ACTION_REQUIRED", "REVOKED"].includes(state) || state === "WORKING" && transportReady && routingHeld;
  const tab: NumberTab = !official ? "overview"
    : chosenTab && (chosenTab !== "costs" || canReadCosts) ? chosenTab : accountNeeded ? "account" : "overview";
  const runBannerAction = () => {
    if (bannerAction === "connect") onConnect?.();
    else if (bannerAction === "check") void checkState();
    else if (bannerAction === "authorize") {
      const target = shellRef.current?.querySelector<HTMLElement>("#authorization-title");
      target?.scrollIntoView({ block: "nearest" });
      target?.focus({ preventScroll: true });
    } else if (bannerAction === "metaAccess") {
      chooseTab("account");
      window.requestAnimationFrame(() => {
        const target =
          shellRef.current?.querySelector<HTMLElement>('[data-number-section="access"] > summary') ??
          shellRef.current?.querySelector<HTMLElement>("#number-official-title");
        target?.scrollIntoView({ block: "nearest" });
        target?.focus({ preventScroll: true });
      });
    }
  };
  const settled = guidanceState === "WORKING" && !duplicateIdentity;
  const bannerHue = ["FAILED", "ACTION_REQUIRED", "REVOKED"].includes(state) ? "coral"
    : lifecycleTransitionPending || guidanceState === "VERIFYING" ? "sky" : "amber";
  const cancelDisconnect = () => {
    if (actionPending) return;
    restoreDisconnectFocus.current = true;
    setDisconnecting(false);
    setConfirmation("");
    setDraftDirty("disconnect", false);
  };
  const actionErrorNotice = actionError ? (
      <div className="connection-detail-alert connection-detail-alert-danger" role="alert">
        <span aria-hidden="true">!</span>
        <div>
          <b>{t("tenant.connection.requestFailedTitle")}</b>
          <p>{actionError}</p>
          <div className="connection-detail-inline-actions">
            {requiresPrivilegedReauthentication(actionError) ? (
              <a className="button small secondary" href={privilegedStepUpHref(`/app?view=connections&connection=${encodeURIComponent(id)}`)}>
                {t("tenant.connection.reauthenticate")}
              </a>
            ) : null}
            {retryIntent ? (
              <button
                type="button"
                className="button small"
                aria-busy={actionPending || undefined}
                aria-disabled={actionPending || undefined}
                onClickCapture={captureAction}
                onClick={() => void runAction(retryIntent.action, retryIntent)}
              >
                {t("tenant.actions.retrySameRequest")}
              </button>
            ) : null}
            <button
              type="button"
              className="text-button"
              disabled={actionPending}
              onClick={() => {
                setActionError(null);
                setRetryIntent(null);
              }}
            >
              {t("tenant.connection.dismiss")}
            </button>
          </div>
        </div>
      </div>
  ) : null;
  const connectionReturnTo = `/app?view=connections&connection=${encodeURIComponent(id)}`;
  const signInHref = `/auth/login?return_to=${encodeURIComponent(connectionReturnTo)}`;
  return (
    <RecordPage
      close={closeGuard.requestClose}
      returnFocus={() => document.querySelector<HTMLElement>(`[data-connection-action="${CSS.escape(id)}"]`)}
      aria-label={t("tenant.connection.detailsLabel")}
    >
      <RecordSheet ref={shellRef} className={`connection-detail-shell ${styles.numberPage}`} data-connection-state={state} data-unsaved={dirtyDrafts.size > 0 || undefined}>
        <div className={styles.top}>
          <RecordHead back={t("shell.place.channels")} onBack={closeGuard.requestClose} title={<>
              <h2 tabIndex={-1}>{detail?.name ? <bdi dir="auto">{detail.name}</bdi> : t("tenant.connection.detailsLabel")}</h2>
              {detail ? (
                <p><bdi dir="ltr">{phoneNumberText(detail.phone_e164 ?? detail.phone) || t("tenant.connection.numberPending")}</bdi></p>
              ) : loading ? (
                <p>{t("tenant.connection.loadingLatestState")}</p>
              ) : null}
            </>}>
            {detail && !loading ? <Status value={state === "WORKING" && !transportReady ? "CONNECTING" : state} /> : null}
            {detail && !loading && nextAction ? lifecycleButton(nextAction, true) : null}
          </RecordHead>
          <DirtyCloseConfirmation guard={closeGuard} />
            {notice && detail ? (
              <div ref={actionResult} tabIndex={-1} className="connection-detail-alert connection-detail-alert-success" role="status" aria-live="polite">
                <span aria-hidden="true">✓</span>
                <p>{notice}</p>
              </div>
            ) : null}
          {disconnecting ? null : detail ? actionErrorNotice : null}
        </div>

        {loading ? (
          <div className="connection-detail-loading" role="status" aria-live="polite">
            <span className="radar">
              <i />
            </span>
            <b>{t("tenant.connection.loadingState")}</b>
            <small>{t("tenant.connection.loadingStateBody")}</small>
          </div>
        ) : notFound ? (
          <DetailNotFound
            title={t("tenant.connection.notFoundTitle")}
            body={t("tenant.connection.notFoundBody")}
            backLabel={t("tenant.connection.backToConnections")}
            close={closeGuard.requestClose}
          />
        ) : loadError && !detail ? (
          <div className="connection-detail-error" role="alert">
            <span className="warning-box" aria-hidden="true">!</span>
            <div>
              <h3 tabIndex={-1} data-connection-body-heading>{t("tenant.connection.unavailable")}</h3>
              <p>{loadError}</p>
              {sessionExpired ? (
                <a className="button small secondary" href={signInHref}>{t("tenant.connection.signInAgain")}</a>
              ) : (
                <button type="button" className="button small" onClick={() => void reload()}>
                  {t("common.actions.retry")}
                </button>
              )}
            </div>
          </div>
        ) : detail ? (
          <div className={`connection-detail-body ${styles.body}`}>
            {loadError ? (
              <div className="connection-detail-alert connection-detail-alert-warning" role={sessionExpired ? "alert" : "status"}>
                {sessionExpired
                  ? t("tenant.connection.sessionExpiredStatePreserved")
                  : t("tenant.connection.refreshFailedStatePreserved", { message: loadError })}
                {sessionExpired ? (
                  <a className="button small secondary" href={signInHref}>{t("tenant.connection.signInAgain")}</a>
                ) : (
                  <button
                    type="button"
                    aria-busy={checkingState || undefined}
                    aria-disabled={checkingState || undefined}
                    onClickCapture={guardBusyButton}
                    onClick={() => void checkState()}
                  >{t("tenant.connection.retryRefresh")}</button>
                )}
              </div>
            ) : null}
            {settled ? null : (
              <section className={`connection-detail-state ${styles.banner}`} data-hue={bannerHue} aria-labelledby="connection-state-title">
                <MarketingIcon name={bannerHue === "sky" ? "clock" : "alert"} />
                <div className={styles.bannerText}>
                  <h3 id="connection-state-title" tabIndex={-1} data-connection-body-heading>{t(guidance.titleKey)}</h3>
                  <p>{t(guidance.bodyKey)}</p>
                </div>
                {bannerAction ? (
                  <button
                    type="button"
                    className={`button primary ${styles.bannerAction}`}
                    disabled={
                      bannerAction === "check"
                        ? false
                        : bannerAction === "connect"
                          ? operationPending || actionPending || authorizationPending || metaNumberReleasePending
                          : actionPending || authorizationPending
                    }
                    aria-busy={(bannerAction === "check" && checkingState) || undefined}
                    aria-disabled={(bannerAction === "check" && checkingState) || undefined}
                    onClickCapture={bannerAction === "check" ? guardBusyButton : undefined}
                    onClick={runBannerAction}
                  >
                    {t(
                      bannerAction === "connect"
                        ? "tenant.connections.connect"
                        : `tenant.connection.next.${bannerAction}`,
                    )}
                  </button>
                ) : null}
              </section>
            )}
            {detail.action_reason && detail.state !== "PAUSED" && !duplicateIdentity ? (
              <div className="connection-detail-alert connection-detail-alert-danger" role="alert">
                <span aria-hidden="true">!</span>
                <div>
                  <b>{t("tenant.connection.actionReason")}</b>
                  <p>{t("tenant.errors.connectionReview")}</p>
                </div>
              </div>
            ) : null}
            {official ? <NumberTabs value={tab} canReadCosts={canReadCosts} onChange={chooseTab} /> : null}
            <div className={styles.columns} data-wide={tab === "templates" || tab === "costs" || undefined}
              {...(official ? { id: "number-panel", role: "tabpanel", "aria-labelledby": `number-tab-${tab}` } : {})}>
              <div className={styles.column}>
            {detail.provider === "META" && state === "REVOKED" && canConfigure && !sessionExpired ? <Suspense fallback={<SectionLoading quiet={!metaSectionLoaded} />}><MetaNumberRelease
              tenantId={tenantId} actorId={actorId} connectionId={id} connectionName={String(detail.name ?? "")} mutationHeaders={mutationHeaders} busyChanged={setMetaNumberReleasePending}
            /></Suspense> : null}
            {authorizationNeeded ? (
              <section className="connection-detail-section connection-detail-authorization" aria-labelledby="authorization-title">
                <div className="connection-detail-section-head">
                  <div>
                    <h3 id="authorization-title" tabIndex={-1}>{t("tenant.connection.authorization.title")}</h3>
                  </div>
                  <span className={`status status-${authorizationTone(authorizationHealthState)}`}><i />{authorizationState(authorizationHealthState, t)}</span>
                </div>
                {!canConfigure ? (
                  <p className="connection-detail-note">
                    {t("tenant.connection.authorization.ownerRequired")}
                  </p>
                ) : operationPending ? (
                  <p className="connection-detail-note">
                    {t("tenant.connection.authorization.waitForLifecycle")}
                  </p>
                ) : scanAcknowledgementNeeded && state === "WORKING" ? (
                  <div className="connection-detail-auth-step">
                    <div className="connection-detail-note" role="status">
                      <b>{t("tenant.connection.authorization.scan.connectedTitle")}</b>
                      <p>{t("tenant.connection.authorization.scan.connectedBody")}</p>
                      <button
                        type="button"
                        className="button small secondary connection-detail-qr-restart"
                        aria-busy={authorizationPending || undefined}
                        aria-disabled={authorizationPending || undefined}
                        onClickCapture={guardBusyButton}
                        onClick={() => void recordScanComplete()}
                      >
                        {t("tenant.connection.authorization.scan.finished")}
                      </button>
                    </div>
                  </div>
                ) : state === "WORKING" && detail.onboarding_scan_acknowledged_at && authorizationNotice ? (
                  <p className="connection-detail-note">
                    {t("tenant.connection.authorization.scan.recorded")}
                  </p>
                ) : state !== "AWAITING_AUTH" ? (
                  <p className="connection-detail-note">
                    {t("tenant.connection.authorization.unavailableForState", { state: connectionStateText(state, t) })}
                  </p>
                ) : providerState === "SCAN_QR_CODE" ? (
                  <div className="connection-detail-auth-step">
                    {qr && !qrExpired && qr.imageDataUrl ? (
                      <div className="connection-detail-qr" role="group" aria-label={t("tenant.connection.authorization.qr.currentLabel")}>
                        <button
                          type="button"
                          className={`connection-detail-qr-image${qrExpanded ? " is-expanded" : ""}`}
                          aria-expanded={qrExpanded}
                          aria-label={t(qrExpanded ? "tenant.connection.authorization.qr.reduce" : "tenant.connection.authorization.qr.expand")}
                          onClick={() => setQrExpanded((value) => !value)}
                        >
                          {/* A validated, no-store PNG data URL is the only image shape accepted by the API. */}
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={qr.imageDataUrl} alt={t("tenant.connection.authorization.qr.alt")} />
                        </button>
                        <div>
                          <b>{t("tenant.connection.authorization.qr.scanTitle")}</b>
                          <p>{t("tenant.connection.authorization.qr.scanBody")}</p>
                          <div className="connection-detail-qr-expiry">
                            <span>{t("tenant.connection.authorization.qr.sequence", { current: formatNumber(qr.sequence, locale), total: formatNumber(6, locale) })}</span>
                            <time dateTime={qr.expiresAt ?? undefined} title={exactTimeWithSeconds(qr.expiresAt, locale, t("tenant.time.invalid"))}>
                              {t("tenant.connection.authorization.qr.validFor", { duration: qrCountdown(qrExpiresAt - qrClock, locale) })}
                            </time>
                            <small>{t("tenant.connection.authorization.qr.issued", { time: exactTimeWithSeconds(qr.issuedAt, locale, t("tenant.time.invalid")) })}</small>
                            <small>{t("tenant.connection.authorization.qr.until", { time: exactTimeWithSeconds(qr.expiresAt, locale, t("tenant.time.invalid")) })}</small>
                          </div>
                          <button
                            type="button"
                            className="button small secondary connection-detail-qr-restart"
                            disabled={Boolean(detail.onboarding_scan_acknowledged_at)}
                            aria-busy={authorizationPending || undefined}
                            aria-disabled={authorizationPending || undefined}
                            onClickCapture={guardBusyButton}
                            onClick={() => void recordScanComplete()}
                          >
                            {t(detail.onboarding_scan_acknowledged_at ? "tenant.connection.authorization.scan.acknowledged" : "tenant.connection.authorization.scan.finished")}
                          </button>
                        </div>
                      </div>
                    ) : qr ? (
                      <div className="connection-detail-qr connection-detail-qr-expired" role="status" aria-live="polite">
                        <span aria-hidden="true">!</span>
                        <div>
                          <b>{t("tenant.connection.authorization.qr.expiredTitle")}</b>
                          <p>{qr.expiresAt ? t("tenant.connection.authorization.qr.expiredAt", { time: exactTimeWithSeconds(qr.expiresAt, locale, t("tenant.time.invalid")) }) : t("tenant.connection.authorization.qr.expiredUnknown")}</p>
                          {canConfigure ? (
                            <button
                              type="button"
                              className="button small secondary connection-detail-qr-restart"
                              disabled={pendingAction !== "restart" && (actionPending || operationPending || sessionExpired)}
                              aria-busy={(pendingAction === "restart") || undefined}
                              aria-disabled={(pendingAction === "restart") || undefined}
                              onClickCapture={captureAction}
                              onClick={() => void runAction("restart")}
                            >
                              {t("tenant.connection.authorization.qr.restart")}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    <div className="connection-detail-authorization-actions connection-detail-auth-methods">
                      <button
                        type="button"
                        className="button"
                        aria-pressed={!pairingOpen}
                        disabled={!authorizationReady}
                        aria-busy={authorizationPending || undefined}
                        aria-disabled={authorizationPending || undefined}
                        onClickCapture={guardBusyButton}
                        onClick={() => {
                          setPairingOpen(false);
                          void loadQr();
                        }}
                      >
                        {authorizationPending
                          ? t("tenant.connection.authorization.qr.refreshing")
                          : qrExpired
                            ? t("tenant.connection.authorization.qr.checkNew")
                            : qr
                              ? t("tenant.connection.authorization.qr.refresh")
                              : t("tenant.connection.authorization.qr.show")}
                      </button>
                      <button
                        type="button"
                        className="button"
                        aria-pressed={pairingOpen}
                        disabled={!authorizationReady || authorizationPending}
                        onClick={() => {
                          setPairingOpen((value) => {
                            if (value) setShowPairingPhoneError(false);
                            return !value;
                          });
                        }}
                      >
                        {t("tenant.connection.authorization.pairing.useInstead")}
                      </button>
                    </div>
                    {pairingOpen ? (
                      <form
                        className="connection-detail-pairing"
                        noValidate
                        onSubmit={requestPairingCode}
                      >
                        <label htmlFor="connection-pairing-phone">
                          <span id="connection-pairing-phone-label">
                            {t("tenant.connection.authorization.pairing.number")}{" "}
                            <small aria-hidden="true">{t("common.forms.required")}</small>
                          </span>
                          <input
                            ref={pairingPhoneInput}
                            id="connection-pairing-phone"
                            type="tel"
                            inputMode="tel"
                            autoComplete="tel"
                            dir="ltr"
                            required
                            aria-labelledby="connection-pairing-phone-label"
                            aria-invalid={Boolean(shownPairingPhoneError) || undefined}
                            aria-describedby={shownPairingPhoneError ? "connection-pairing-phone-error" : undefined}
                            placeholder={t("tenant.connection.authorization.pairing.numberExample")}
                            value={pairingPhone}
                            onChange={(event) => {
                              setPairingPhone(event.target.value);
                              setDraftDirty("authorization", event.target.value.length > 0);
                            }}
                            disabled={authorizationPending}
                          />
                          {shownPairingPhoneError ? (
                            <small id="connection-pairing-phone-error" className="field-error">
                              {shownPairingPhoneError}
                            </small>
                          ) : null}
                        </label>
                        <button
                          ref={pairingSubmitButton}
                          type="submit"
                          className="button"
                          aria-busy={authorizationPending || undefined}
                          aria-disabled={authorizationPending || undefined}
                          onClickCapture={guardBusyButton}
                        >
                          {t("tenant.connection.authorization.pairing.request")}
                        </button>
                      </form>
                    ) : null}
                    {pairingCode ? (
                      <div className="connection-detail-auth-code" role="status" aria-live="polite">
                        <small>{t("tenant.connection.authorization.pairing.codeLabel")}</small>
                        <code dir="ltr">{pairingCode}</code>
                        <p>{t("tenant.connection.authorization.pairing.codeBody")}</p>
                      </div>
                    ) : null}
                  </div>
                ) : providerState === "PASSKEY_REQUIRED" ? (
                  <div className="connection-detail-auth-step">
                    <p className="connection-detail-note">
                      {t("tenant.connection.authorization.passkey.intro")}
                    </p>
                    <div className="connection-detail-authorization-actions">
                      <button
                        type="button"
                        className="button"
                        disabled={!authorizationReady}
                        aria-busy={authorizationPending || undefined}
                        aria-disabled={authorizationPending || undefined}
                        onClickCapture={guardBusyButton}
                        onClick={() => void continuePasskey()}
                      >
                        {t("tenant.connection.authorization.passkey.continueExtension")}
                      </button>
                      <a
                        className="button secondary"
                        href="https://chromewebstore.google.com/detail/ghpdcgnjffaaekflfpcgkgpbafmjldcp"
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("tenant.connection.authorization.passkey.installChromium")}
                      </a>
                      <a
                        className="button secondary"
                        href="https://addons.mozilla.org/firefox/addon/whatsapp-browser-extension/"
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("tenant.connection.authorization.passkey.installFirefox")}
                      </a>
                    </div>
                    <p className="connection-detail-note">
                      {t("tenant.connection.authorization.passkey.extensionBoundary")}
                    </p>
                    <button
                      type="button"
                      className="text-button connection-detail-advanced-toggle"
                      aria-expanded={advancedPasskeyOpen}
                      onClick={() => {
                        setAdvancedPasskeyOpen((value) => {
                          if (value) setShowManualAssertionError(false);
                          return !value;
                        });
                      }}
                    >
                      {t(advancedPasskeyOpen ? "tenant.connection.authorization.passkey.hideAdvanced" : "tenant.connection.authorization.passkey.showAdvanced")}
                    </button>
                    {advancedPasskeyOpen ? (
                      <div className="connection-detail-passkey-advanced">
                        <div className="connection-detail-alert connection-detail-alert-warning">
                          <span aria-hidden="true">!</span>
                          <div>
                            <b>{t("tenant.connection.authorization.passkey.advancedTitle")}</b>
                            <p>{t("tenant.connection.authorization.passkey.advancedBody")}</p>
                          </div>
                        </div>
                        <ol>
                          <li>{t("tenant.connection.authorization.passkey.stepFetch")}</li>
                          <li>{t("tenant.connection.authorization.passkey.stepSign")}</li>
                          <li>{t("tenant.connection.authorization.passkey.stepPaste")}</li>
                        </ol>
                        <div className="connection-detail-authorization-actions">
                          <button
                            type="button"
                            className="button secondary"
                            disabled={!passkeyChallenge || authorizationPending}
                            onClick={() => void copyPasskeyChallenge()}
                          >
                            {t("tenant.connection.authorization.passkey.copyChallenge")}
                          </button>
                          <a
                            className="button secondary"
                            href="https://waha.devlike.pro/blog/waha-passkey/"
                            target="_blank"
                            rel="noreferrer"
                          >
                            {t("tenant.connection.authorization.passkey.openGuide")}
                          </a>
                        </div>
                        {passkeyChallenge ? (
                          <textarea
                            className="connection-detail-challenge"
                            dir="ltr"
                            value={JSON.stringify(passkeyChallenge, null, 2)}
                            readOnly
                            aria-label={t("tenant.connection.authorization.passkey.challengeLabel")}
                            spellCheck={false}
                          />
                        ) : null}
                        <label htmlFor="connection-passkey-assertion">
                          <span id="connection-passkey-assertion-label">
                            {t("tenant.connection.authorization.passkey.assertionLabel")}{" "}
                            <small aria-hidden="true">{t("common.forms.required")}</small>
                          </span>
                          <textarea
                            ref={manualAssertionInput}
                            id="connection-passkey-assertion"
                            dir="ltr"
                            required
                            aria-labelledby="connection-passkey-assertion-label"
                            aria-invalid={Boolean(shownManualAssertionError) || undefined}
                            aria-describedby={shownManualAssertionError ? "connection-passkey-assertion-error" : undefined}
                            value={manualAssertion}
                            onChange={(event) => {
                              setManualAssertion(event.target.value);
                              setDraftDirty("authorization", event.target.value.length > 0);
                            }}
                            placeholder={t("tenant.connection.authorization.passkey.assertionPlaceholder")}
                            spellCheck={false}
                            autoComplete="off"
                          />
                          {shownManualAssertionError ? (
                            <small id="connection-passkey-assertion-error" className="field-error">
                              {shownManualAssertionError}
                            </small>
                          ) : null}
                        </label>
                        <button
                          type="button"
                          className="button"
                          aria-busy={authorizationPending || undefined}
                          aria-disabled={authorizationPending || undefined}
                          onClickCapture={guardBusyButton}
                          onClick={submitManualPasskeyAssertion}
                        >
                          {t("tenant.connection.authorization.passkey.submitAssertion")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : providerState === "PASSKEY_CONFIRMATION_REQUIRED" ? (
                  <div className="connection-detail-auth-step">
                    {passkeyConfirmationCode ? (
                      <div className="connection-detail-auth-code" role="status" aria-live="polite">
                        <small>{t("tenant.connection.authorization.passkey.confirmationCode")}</small>
                        <code><bdi dir="ltr">{passkeyConfirmationCode}</bdi></code>
                        <p>{t("tenant.connection.authorization.passkey.confirmationBody")}</p>
                      </div>
                    ) : null}
                    <div className="connection-detail-authorization-actions">
                      <button
                        type="button"
                        className="button secondary"
                        disabled={!authorizationReady}
                        aria-busy={authorizationPending || undefined}
                        aria-disabled={authorizationPending || undefined}
                        onClickCapture={guardBusyButton}
                        onClick={() => void loadPasskeyConfirmation()}
                      >
                        {t(passkeyConfirmationCode ? "tenant.connection.authorization.passkey.refreshCode" : "tenant.connection.authorization.passkey.showCode")}
                      </button>
                      <button
                        type="button"
                        className="button"
                        disabled={!authorizationReady || !passkeyConfirmationCode}
                        aria-busy={authorizationPending || undefined}
                        aria-disabled={authorizationPending || undefined}
                        onClickCapture={guardBusyButton}
                        onClick={() => void sendPasskeyConfirmation({ kind: "confirm", key: crypto.randomUUID() })}
                      >
                        {t("tenant.connection.authorization.passkey.confirmCode")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="connection-detail-note">
                    {t("tenant.connection.authorization.refreshForAction")}
                  </p>
                )}
                {authorizationPending ? (
                  <p className="connection-detail-note" role="status" aria-live="polite">
                    {t("tenant.connection.authorization.completing")}
                  </p>
                ) : null}
                {authorizationNotice ? (
                  <div className="connection-detail-alert connection-detail-alert-success connection-detail-auth-feedback" role="status" aria-live="polite">
                    <span aria-hidden="true">✓</span>
                    <p>{typeof authorizationNotice === "string" ? authorizationNotice : !qr || qrExpired
                      ? t("tenant.connection.authorization.qr.notReady")
                      : t("tenant.connection.authorization.qr.refreshed", { expiresAt: exactTimeWithSeconds(qr.expiresAt, locale, t("tenant.time.invalid")) })}</p>
                  </div>
                ) : null}
                {authorizationError || sessionExpired ? (
                  <div className="connection-detail-alert connection-detail-alert-danger connection-detail-auth-feedback" role="alert">
                    <span aria-hidden="true">!</span>
                    <div>
                      <b>{t("tenant.connection.authorization.failedTitle")}</b>
                      <p>{authorizationError ?? t("tenant.connection.authorization.signInRequired")}</p>
                      <div className="connection-detail-inline-actions">
                        {authorizationRetry ? (
                          <button
                            type="button"
                            className="button small"
                            aria-busy={authorizationPending || undefined}
                            aria-disabled={authorizationPending || undefined}
                            onClickCapture={guardBusyButton}
                            onClick={retryAuthorization}
                          >
                            {t("tenant.actions.retrySameRequest")}
                          </button>
                        ) : null}
                        {sessionExpired ? (
                          <a className="button small secondary" href={signInHref}>
                            {t("tenant.connection.signInAgain")}
                          </a>
                        ) : null}
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => {
                            setAuthorizationError(null);
                            setAuthorizationRetry(null);
                          }}
                        >
                          {t("tenant.connection.dismiss")}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </section>
            ) : null}
                {official && !revoked ? (
                  <div hidden={tab !== "overview"}>
                    <ReadyToUse receiving={receiving} access={authorizationHealthState} accessText={authorizationState(authorizationHealthState, t)} payment={payment} openAccount={() => chooseTab("account")} />
                  </div>
                ) : null}
                <div hidden={tab !== "overview"}>
                <UsedIn
                  canReadBots={canReadBots}
                  connectionId={id}
                  groupCount={Number(detail.group_count ?? 0)}
                  groups={groups}
                  openView={openView}
                />
                </div>
                {official ? (
                  <div data-number-account hidden={tab !== "account"}>
                  <Card aria-labelledby="number-official-title" className={styles.list} flush>
                    <h3 id="number-official-title">{t("number.official.title")}</h3>
                    {revoked ? <p className={styles.revokedNote}>{t("number.official.revokedNote")}</p> : null}
                    <Suspense fallback={<SectionLoading />}>
                    <Fold id="access" title={t("number.official.access")} attention={state === "ACTION_REQUIRED"}>
                      {canConfigure && !revoked ? <div className="connection-detail-section">
                  {metaReconnectOpen && !sessionExpired ? null : <div className="connection-detail-section-head"><div>
                    <h3 id="meta-reconnect-title">{t("tenant.metaSignup.reconnect.title")}</h3>
                    <p>{t("tenant.metaSignup.reconnect.body")}</p>
                  </div></div>}
                  {metaReconnectOpen && !sessionExpired ? <Suspense fallback={<SectionLoading />}><MetaSignup
                    key={id} name={t("tenant.metaSignup.reconnect.title")} target={{ connectionId: id, name: String(detail.name ?? ""), canPrepare: state === "PAUSED" && !operationPending, canContinue: state === "PAUSED" }}
                    isTargetConnectionRevoked={() => metaReconnectTargetRevoked.current}
                    mutationHeaders={mutationHeaders} busyChanged={setMetaReconnectPending}
                    created={() => {
                      setMetaReconnectOpen(false); setDraftDirty("reconnect", false);
                      setMetaCredentialRevision(revision => revision + 1); void refresh();
                      restoreMetaReconnectFocus.current = true;
                    }}
                    back={() => {
                      setMetaReconnectOpen(false); setDraftDirty("reconnect", false);
                      restoreMetaReconnectFocus.current = true;
                    }}
                  /></Suspense> : <>
                    {metaReconnectReview && !sessionExpired ? <button ref={metaReconnectTrigger} type="button" className="button secondary"
                      disabled={actionPending || authorizationPending || dirtyDrafts.size > 0}
                      onClick={() => { setMetaReconnectOpen(true); setDraftDirty("reconnect", true); }}>
                      {t("tenant.metaSignup.reconnect.open")}
                    </button> : !sessionExpired ? <p role="status">{t("tenant.metaSignup.reason.META_SIGNUP_RECONNECT_PAUSE_REQUIRED")}</p> : null}
                    {dirtyDrafts.size > 0 ? <p>{t("tenant.metaSignup.reconnect.finishChanges")}</p> : null}
                  </>}
                </div> : null}
                      {!metaReconnectOpen && !revoked ? <MetaCredentialRotation
                  connectionId={id}
                  canConfigure={canConfigure}
                  mutationHeaders={mutationHeaders}
                  draftChanged={(dirty) => setDraftDirty("credential", dirty)}
                  rotated={async () => {
                    setDraftDirty("credential", false);
                    setMetaCredentialRevision((revision) => revision + 1);
                    await refresh();
                  }}
                /> : null}
                      {!metaReconnectOpen ? <MetaSavedAccessActivation connectionId={id} canConfigure={canConfigure} connectionRevoked={revoked}
                  mutationHeaders={mutationHeaders} refreshKey={metaCredentialRevision} changed={refresh}/> : null}
                    </Fold>
                    {!revoked ? (
                      <>
                        <Fold id="routing" title={t("number.official.routing")} attention={state === "WORKING" && transportReady && routingHeld}>
                          {!sessionExpired ? <MetaRoutingConfiguration connectionId={id} canConfigure={canConfigure} mutationHeaders={mutationHeaders} /> : null}
                        </Fold>
                        <Fold id="payment" title={t("number.official.payment")}>
                          <MetaBillingDiagnostics key={id} connectionId={id} canConfigure={canConfigure} mutationHeaders={mutationHeaders} refreshKey={metaCredentialRevision} observed={setPayment} />
                          <MetaCustomerPaymentPolicy key={`policy-${tenantId}-${actorId}-${id}`} tenantId={tenantId} actorId={actorId} connectionId={id} canConfigure={canConfigure} mutationHeaders={mutationHeaders} refreshKey={metaCredentialRevision} />
                        </Fold>
                        <Fold id="groups" title={t("number.official.groups")}>
                          <MetaOfficialGroups
                            connectionId={id}
                            connectionState={state}
                            canConfigure={canConfigure}
                            mutationHeaders={mutationHeaders}
                            refreshKey={metaCredentialRevision + (detail.disclosure_version ? 1 : 0)}
                            draftChanged={(dirty) => setDraftDirty("group", dirty)}
                            committed={() => setDraftDirty("group", false)}
                          />
                        </Fold>
                        {canConfigure ? <Fold id="phone-app" title={t("number.official.phoneApp")}>
                          {canConfigure && !sessionExpired ? <MetaCoexistence connectionId={id} mutationHeaders={mutationHeaders} /> : null}
                        </Fold> : null}
                        <Fold id="move" title={t("number.official.move")}>
                          {!sessionExpired ? <MetaLegacyMigration connectionId={id} tenantId={tenantId} actorId={actorId} canWrite={canConfigure} mutationHeaders={mutationHeaders} /> : null}
                        </Fold>
                      </>
                    ) : null}
                    </Suspense>
                  </Card>
                  </div>
                ) : null}
                {official ? (
                  <div className={styles.templates} data-number-templates hidden={tab !== "templates"}>
                    {revoked ? <p className={styles.quiet}>{t("number.official.revokedNote")}</p> : null}
                    <Suspense fallback={<SectionLoading />}>
                      {!sessionExpired ? <MessageTemplates key={`${tenantId}:${id}`} connectionId={id} canWrite={canConfigure && !revoked} mutationHeaders={mutationHeaders} /> : null}
                      {!sessionExpired && !revoked ? <MetaTemplatePreparation connectionId={id} tenantId={tenantId} actorId={actorId} canWrite={canConfigure} mutationHeaders={mutationHeaders} /> : null}
                    </Suspense>
                  </div>
                ) : null}
                {official && canReadCosts && !sessionExpired ? (
                  <div className={styles.costs} hidden={tab !== "costs"}>
                    <Suspense fallback={<SectionLoading />}>
                      <MetaCostUsage open={tab === "costs"} canExport={canExportCosts} connectionName={String(detail.name ?? "")} />
                    </Suspense>
                  </div>
                ) : null}
                <div hidden={tab !== "overview"}>
                <RecentChanges
                  canReadAudit={canReadAudit}
                  connectionId={id}
                  operation={detail.latest_operation_id ? {
                    label: lifecycleActionText(detail.latest_operation_type),
                    requestedAt: detail.latest_operation_created_at,
                    state: detail.latest_operation_state,
                  } : null}
                  revision={`${detail.latest_operation_id}:${metaCredentialRevision}`}
                >
                  {detail.latest_operation_safe_error ? (
                    <p className="connection-detail-operation-error" role="alert">{t("tenant.errors.operationUnavailable")}</p>
                  ) : null}
                </RecentChanges>
                </div>
              </div>
              <div className={styles.column} hidden={tab === "templates" || tab === "costs"}>
                <Card aria-labelledby="number-sending-title" className={styles.list} flush>
                  <h3 id="number-sending-title">{t("number.sending")}</h3>
                  <dl className={styles.facts}>
                    {settled ? (
                      <div>
                        <dt>{t("number.status")}</dt>
                        <dd id="connection-state-title">{t(String(detail.provider).toUpperCase() === "META" ? guidance.bodyKey : guidance.titleKey)}</dd>
                      </div>
                    ) : null}
                    <div>
                      <dt>{t("tenant.connection.health.lastConnection")}</dt>
                      <dd><RelativeTime value={detail.last_provider_event_at} pastOnly /></dd>
                    </div>
                  </dl>
            {detail.provider === "WAHA" && !revoked && canReadSettings ? (
              <WahaGroupInitiationPolicy
                connectionId={id}
                canWrite={canWriteSettings}
                mutationHeaders={mutationHeaders}
                draftChanged={setSafetyDraftDirty}
              />
            ) : null}
                </Card>
                {/* A disconnected number has nothing left to do here. */}
                {revoked && canConfigure && !duplicateIdentity && !operationPending && !canStart && !canDisconnect ? null : <Card aria-labelledby="lifecycle-title" className={styles.actions}>
                  <h3 id="lifecycle-title">{t("number.connection")}</h3>
                  {duplicateIdentity ? (
                    <p className={styles.quiet}>{t("tenant.connection.lifecycle.duplicateDisabled")}</p>
                  ) : !canConfigure ? (
                    <p className={styles.quiet}>{t("tenant.connection.lifecycle.readOnly")}</p>
                  ) : (
                    <div className={`connection-detail-lifecycle-actions ${styles.buttons}`}>
                      {canPause ? lifecycleButton("pause") : null}
                      {canRestart && nextAction !== "restart" ? lifecycleButton("restart") : null}
                  {detail.provider === "META" && !revoked && !detail.disclosure_version ? (
                    <label className="check">
                      <input type="checkbox" checked={metaGroupsAccepted}
                        disabled={metaReconnectOpen || operationPending || actionPending || Boolean(retryIntent)}
                        onChange={(event) => { setMetaGroupsAccepted(event.target.checked); setDraftDirty("group", event.target.checked); }} />
                      {t("tenant.setup.review.metaGroupsAccept")}
                    </label>
                  ) : null}
                  {syncRecoveryNeeded ? (
                    <button
                      type="button"
                      className="button"
                      disabled={pendingAction !== "sync" && (metaReconnectOpen || !canSync || operationPending || actionPending || authorizationPending || (detail.provider === "META" && !detail.disclosure_version && !metaGroupsAccepted))}
                      aria-busy={(pendingAction === "sync") || undefined}
                      aria-disabled={(pendingAction === "sync") || undefined}
                      onClickCapture={captureAction}
                      onClick={() => void runAction("sync")}
                      title={!canSync ? t("tenant.connection.lifecycle.syncUnavailable") : undefined}
                    >
                      {t("tenant.connection.lifecycle.action.sync")}
                    </button>
                  ) : null}
                    </div>
                  )}
                  {operationPending ? (
                    <p className={styles.quiet} role="status">
                      {t("tenant.connection.lifecycle.pending", { action: lifecycleActionText(detail.latest_operation_type), state: connectionStateText(operationState, t) })}
                    </p>
                  ) : null}
                  {canConfigure && canDisconnect ? (
                    <button
                      type="button"
                      className="button connection-detail-danger-button"
                      disabled={metaReconnectOpen || operationPending || actionPending || authorizationPending}
                      ref={disconnectTrigger}
                      onClick={() => setDisconnecting(true)}
                    >
                      {t("tenant.connection.disconnect.open")}
                    </button>
                  ) : null}
                </Card>}
                <Fold id="details" title={t("number.details")}>
                  <h3 id="connection-health-title">{t("tenant.connection.health.title")}</h3>
                  <dl className={styles.facts} aria-labelledby="connection-health-title">
                    <div>
                      <dt>{t("number.connectedThrough")}</dt>
                      <dd>{connectionMethod(detail.provider, t)}</dd>
                    </div>
                    <div>
                      <dt>{t(String(detail.provider).toUpperCase() === "META" ? "tenant.connection.health.lastVerification" : "tenant.connection.health.lastHealth")}</dt>
                      <dd><RelativeTime value={detail.last_heartbeat_at} pastOnly /></dd>
                    </div>
                    <div>
                      <dt>{t("tenant.connection.health.secureRoute")}</dt>
                      <dd>{String(detail.webhook_state ?? "").toUpperCase() === "ACTIVE" ? t("tenant.connection.protected") : t("tenant.connection.notReported")}</dd>
                    </div>
                    <div>
                      <dt>{t("tenant.connection.health.authorization")}</dt>
                      <dd>{authorizationState(authorizationHealthState, t)}</dd>
                    </div>
                    {detail.onboarding_provider_seconds !== null && detail.onboarding_provider_seconds !== undefined ? (
                      <div>
                        <dt>{t("tenant.connection.health.connectionTime")}</dt>
                        <dd>{t("tenant.connection.seconds", { count: formatNumber(Math.round(Number(detail.onboarding_provider_seconds)), locale) })}</dd>
                      </div>
                    ) : null}
                    <div>
                      <dt>{t("tenant.connection.health.mode")}</dt>
                      <dd>{t(String(detail.engine).toUpperCase() === "NOWEB" ? "tenant.connection.mode.compatibility" : "tenant.connection.mode.recommended")}</dd>
                    </div>
                    {detail.latest_operation_id ? (
                      <div>
                        <dt>{t("tenant.connection.latestOperation.attempts")}</dt>
                        <dd>{formatNumber(Number(detail.latest_operation_attempts ?? 0), locale)}</dd>
                      </div>
                    ) : null}
                  </dl>
                  {detail.provider === "WAHA" ? <p className={styles.quiet}>{t("tenant.connection.lifecycle.automaticGroups")}</p> : null}
                </Fold>
              </div>
            </div>
            {disconnecting ? (
              <ModalDialog
                close={cancelDisconnect}
                returnFocus={() => (
                  (shellRef.current?.dataset.connectionState === "REVOKED"
                    ? shellRef.current.querySelector<HTMLElement>("h3#connection-state-title")
                    : null)
                  ?? (actionResult.current?.isConnected ? actionResult.current : null)
                  ?? shellRef.current?.querySelector<HTMLElement>("[data-connection-body-heading], h3#connection-state-title, .modal-head h2")
                ) ?? null}
                className="modal-backdrop"
                aria-labelledby="disconnect-title"
              >
                <div className={`modal connection-detail-disconnect ${styles.disconnect}`}>
                  <div className="modal-head">
                    <h2 id="disconnect-title">{t("number.disconnect.title", { name: String(detail.name ?? "") })}</h2>
                    <IconButton icon="close" label={t("common.actions.close")} disabled={actionPending} onClick={cancelDisconnect} />
                  </div>
                  <p>{t("number.disconnect.body")}</p>
                  <label htmlFor="connection-disconnect-phrase">
                    <span id="connection-disconnect-label">{t("tenant.connection.disconnect.confirmationLabel")}</span>
                    <small id="connection-disconnect-instruction">{t("tenant.connection.disconnect.typePrefix")} <code dir="ltr">{t("tenant.connection.disconnect.phrase")}</code> {t("tenant.connection.disconnect.typeSuffix")}</small>
                    <input
                      ref={disconnectInput}
                      id="connection-disconnect-phrase"
                      dir="ltr"
                      data-modal-initial-focus
                      aria-labelledby="connection-disconnect-label"
                      aria-describedby="connection-disconnect-instruction"
                      value={confirmation}
                      onChange={(event) => {
                        setConfirmation(event.target.value);
                        setDraftDirty("disconnect", event.target.value.length > 0);
                      }}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  {actionErrorNotice}
                  <div className={styles.choice}>
                    <button type="button" className="button secondary" disabled={actionPending} onClick={cancelDisconnect}>
                      {t("number.disconnect.keep")}
                    </button>
                    <button
                      type="button"
                      className={`button ${styles.danger}`}
                      disabled={pendingAction !== "disconnect" && (metaReconnectOpen || confirmation !== "DISCONNECT" || actionPending || authorizationPending)}
                      aria-describedby={confirmation !== "DISCONNECT" ? "connection-disconnect-instruction" : undefined}
                      aria-busy={(pendingAction === "disconnect") || undefined}
                      aria-disabled={(pendingAction === "disconnect") || undefined}
                      onClickCapture={captureAction}
                      onClick={() => void runAction("disconnect")}
                    >
                      {t("tenant.connection.disconnect.confirm")}
                    </button>
                  </div>
                </div>
              </ModalDialog>
            ) : null}
          </div>
        ) : null}
      </RecordSheet>
    </RecordPage>
  );
}

type WahaOutboundPolicy={
  connection_id:string;enabled:boolean;inbound_response_only:boolean;allow_human_group_workspace_initiation:boolean;
  response_window_seconds:number;connection_capacity:number;connection_refill_tokens:number;connection_refill_seconds:number;
  number_capacity:number;number_refill_tokens:number;number_refill_seconds:number;minimum_spacing_seconds:number;version:number;
};

/** The slower of the number's two sending limits. */
function sendingLimit(policy: WahaOutboundPolicy, t: TenantTranslator, locale: Parameters<typeof formatNumber>[1]) {
  if (!policy.enabled) return t("number.limitOff");
  const perHour = Math.min(
    policy.connection_refill_tokens * 3_600 / policy.connection_refill_seconds,
    policy.number_refill_tokens * 3_600 / policy.number_refill_seconds,
  );
  const minutes = perHour >= 60;
  return t(minutes ? "number.limitMinute" : "number.limitHour", {
    count: formatNumber(perHour / (minutes ? 60 : 1), locale, { maximumFractionDigits: 1 }),
  });
}

function WahaGroupInitiationPolicy({
  connectionId,
  canWrite,
  mutationHeaders,
  draftChanged,
}: {
  connectionId: string;
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
  draftChanged: (dirty: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [policy, setPolicy] = useState<WahaOutboundPolicy | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [reason, setReason] = useState("");
  const [showReasonError, setShowReasonError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const reasonInput = useRef<HTMLInputElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const loadGeneration = useRef(0);
  const saveAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const dirty = Boolean(
    policy && enabled !== policy.allow_human_group_workspace_initiation,
  );
  const trimmedReason = reason.trim();
  const reasonError =
    trimmedReason.length < 3
      ? t("tenant.connection.sendPolicy.reasonTooShort", {
          min: formatNumber(3, locale),
        })
      : trimmedReason.length > 500
        ? t("common.forms.tooLong", { max: formatNumber(500, locale) })
        : /[\p{Cc}\p{Cf}]/u.test(trimmedReason)
          ? t("common.forms.controlCharacters")
          : null;
  const shownReasonError = showReasonError ? reasonError : null;
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      const generation = ++loadGeneration.current;
      if (!background) setLoading(true);
      try {
        const response = await fetch("/api/waha-outbound-safety", {
          cache: "no-store",
          signal,
        });
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const body = (await response.json()) as {
          policies?: WahaOutboundPolicy[];
        };
        const next = body.policies?.find(
          (item) => item.connection_id === connectionId,
        );
        if (!next)
          throw operatorLocalFailure(
            t("tenant.connection.sendPolicy.unavailable"),
          );
        if (signal?.aborted || generation !== loadGeneration.current) return;
        setPolicy(next);
        setEnabled(next.allow_human_group_workspace_initiation);
        setReason("");
        setShowReasonError(false);
        setError(null);
      } catch (loadError) {
        if (
          isAbortError(loadError) ||
          signal?.aborted ||
          generation !== loadGeneration.current
        )
          return;
        setError(
          operatorFailureMessage(
            loadError,
            t("tenant.connection.sendPolicy.errors.load"),
          ),
        );
      } finally {
        if (!background && generation === loadGeneration.current)
          setLoading(false);
      }
    },
    [connectionId, t],
  );
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(false, controller.signal), 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [load]);
  useVisibleRefresh((signal) => load(true, signal), !dirty && !pending);
  useEffect(() => {
    draftChanged(dirty);
    return () => draftChanged(false);
  }, [dirty, draftChanged]);
  const focusAfterSave = useRef(false);
  useLayoutEffect(() => {
    if (!pending && !dirty && focusAfterSave.current) {
      focusAfterSave.current = false;
      const active = document.activeElement;
      if (
        !active ||
        active === document.body ||
        active === document.documentElement
      ) {
        toggleRef.current?.focus({ preventScroll: true });
      }
    }
  }, [pending, dirty]);
  const restoreToggleFocus = () =>
    window.requestAnimationFrame(() =>
      toggleRef.current?.focus({ preventScroll: true }),
    );
  const discard = () => {
    setEnabled(policy?.allow_human_group_workspace_initiation ?? false);
    setReason("");
    setShowReasonError(false);
    setError(null);
    setNotice(null);
    saveAttempt.current = null;
    restoreToggleFocus();
  };
  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!policy || !dirty || !canWrite || pending) return;
    if (reasonError) {
      // Render the field error and its description before focus lands on the reason field (WCAG 3.3.1).
      flushSync(() => setShowReasonError(true));
      reasonInput.current?.focus();
      return;
    }
    setShowReasonError(false);
    // Enter in the reason field submits too; move focus to the busy Save button while saving.
    (
      (event.nativeEvent as SubmitEvent | undefined)?.submitter ??
      saveButtonRef.current
    )?.focus();
    const body = {
      connectionId,
      expectedVersion: policy.version,
      enabled: policy.enabled,
      inboundResponseOnly: policy.inbound_response_only,
      allowHumanGroupWorkspaceInitiation: enabled,
      responseWindowSeconds: policy.response_window_seconds,
      connectionCapacity: policy.connection_capacity,
      connectionRefillTokens: policy.connection_refill_tokens,
      connectionRefillSeconds: policy.connection_refill_seconds,
      numberCapacity: policy.number_capacity,
      numberRefillTokens: policy.number_refill_tokens,
      numberRefillSeconds: policy.number_refill_seconds,
      minimumSpacingSeconds: policy.minimum_spacing_seconds,
      reason: trimmedReason,
    };
    const fingerprint = JSON.stringify(body);
    if (saveAttempt.current?.fingerprint !== fingerprint)
      saveAttempt.current = { fingerprint, key: crypto.randomUUID() };
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/waha-outbound-safety", {
        method: "PATCH",
        headers: {
          ...mutationHeaders,
          "idempotency-key": saveAttempt.current.key,
        },
        body: fingerprint,
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as WahaOutboundPolicy;
      saveAttempt.current = null;
      setPolicy(next);
      setEnabled(next.allow_human_group_workspace_initiation);
      setReason("");
      setShowReasonError(false);
      setNotice(t("tenant.connection.sendPolicy.saved"));
      focusAfterSave.current = true;
    } catch (saveError) {
      setError(
        operatorFailureMessage(
          saveError,
          t("tenant.connection.sendPolicy.errors.save"),
        ),
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <section
      className="connection-detail-section"
      aria-labelledby="waha-send-policy-title"
    >
      <div className="connection-detail-section-head">
        <div>
          <h3 id="waha-send-policy-title">
            {t("tenant.connection.sendPolicy.title")}
          </h3>
        </div>
      </div>
      {loading ? (
        <p className="connection-detail-note" role="status">
          {t("tenant.connection.sendPolicy.loading")}
        </p>
      ) : policy ? (
        <>
          <dl className={styles.facts}>
            <div>
              <dt>{t("number.limit")}</dt>
              <dd>{sendingLimit(policy, t, locale)}</dd>
            </div>
          </dl>
          <form data-unsaved={dirty || undefined} noValidate onSubmit={save}>
            <div className="setting-row">
              <span>
                <b>{t("tenant.connection.sendPolicy.initiationTitle")}</b>
                <small id="waha-group-initiation-help">
                  {t("tenant.connection.sendPolicy.initiationBody")}
                </small>
              </span>
              <button
                ref={toggleRef}
                type="button"
                className={`switch ${enabled ? "on" : ""}`}
                aria-pressed={enabled}
                aria-expanded={dirty}
                aria-controls="waha-send-policy-change"
                aria-describedby="waha-group-initiation-help"
                aria-label={t("tenant.connection.sendPolicy.initiationToggle")}
                disabled={!canWrite || pending}
                onClick={() => {
                  setEnabled((value) => !value);
                  setReason("");
                  setShowReasonError(false);
                  setError(null);
                  setNotice(null);
                }}
              >
                <span />
              </button>
            </div>
            {dirty ? (
              <div id="waha-send-policy-change" role="status" aria-live="polite">
                <label htmlFor="waha-send-policy-reason">
                  <span id="waha-send-policy-reason-label">
                    {t("tenant.connection.sendPolicy.reason")}{" "}
                    <small aria-hidden="true">{t("common.forms.required")}</small>
                  </span>
                  <input
                    ref={reasonInput}
                    id="waha-send-policy-reason"
                    value={reason}
                    required
                    dir="auto"
                    aria-labelledby="waha-send-policy-reason-label"
                    aria-invalid={Boolean(shownReasonError) || undefined}
                    aria-describedby={
                      shownReasonError
                        ? "waha-send-policy-reason-error waha-send-policy-reason-help"
                        : "waha-send-policy-reason-help"
                    }
                    onChange={(event) => setReason(event.target.value)}
                  />
                  {shownReasonError ? (
                    <small
                      id="waha-send-policy-reason-error"
                      className="field-error"
                    >
                      {shownReasonError}
                    </small>
                  ) : null}
                  <small id="waha-send-policy-reason-help">
                    {t("tenant.connection.sendPolicy.reasonHelp")}
                  </small>
                </label>
              </div>
            ) : null}
            {!canWrite ? (
              <p className="connection-detail-note">
                {t("tenant.connection.sendPolicy.readOnly")}
              </p>
            ) : null}
            {error ? (
              <div
                className="connection-detail-alert connection-detail-alert-danger"
                role="alert"
              >
                <span aria-hidden="true">!</span>
                <p>{error}</p>
              </div>
            ) : null}
            {notice ? (
              <div
                className="connection-detail-alert connection-detail-alert-success"
                role="status"
                aria-live="polite"
              >
                <span aria-hidden="true">✓</span>
                <p>{notice}</p>
              </div>
            ) : null}
            {dirty ? (
              <div className="connection-detail-inline-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={pending}
                  onClick={discard}
                >
                  {t("tenant.settings.actions.discard")}
                </button>
                <button
                  ref={saveButtonRef}
                  className="button primary"
                  type="submit"
                  aria-busy={pending || undefined}
                  aria-disabled={pending || undefined}
                  onClickCapture={guardBusyButton}
                >
                  {t(
                    pending
                      ? "tenant.settings.actions.saving"
                      : "tenant.settings.actions.save",
                  )}
                </button>
              </div>
            ) : null}
          </form>
        </>
      ) : (
        <div
          className="connection-detail-alert connection-detail-alert-danger"
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.connection.sendPolicy.unavailableTitle")}</b>
            <p>{error}</p>
            <button
              type="button"
              className="button small"
              onClick={() => void load()}
            >
              {t("common.actions.retry")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function MetaCredentialRotation({
  connectionId,
  canConfigure,
  mutationHeaders,
  draftChanged,
  rotated,
}: {
  connectionId: string;
  canConfigure: boolean;
  mutationHeaders: Record<string, string>;
  draftChanged: (dirty: boolean) => void;
  rotated: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [accessToken, setAccessToken] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attemptToken, setAttemptToken] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [showTokenError, setShowTokenError] = useState(false);
  const tokenInput = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const inputId = `meta-access-token-${connectionId}`;
  const helpId = `${inputId}-help`;
  const errorId = `${inputId}-error`;
  // A retry resends the stored attempt; only a new token is checked here (WCAG 3.3.1).
  const tokenError = attemptToken !== null ? null : metaAccessTokenError(accessToken, t, locale);
  const shownTokenError = showTokenError ? tokenError : null;

  const replace = async (submitter?: HTMLElement | null) => {
    if (tokenError) {
      // Render the error and its description before focus lands on the token.
      flushSync(() => setShowTokenError(true));
      tokenInput.current?.focus();
      return;
    }
    const token = attemptToken ?? accessToken;
    if (!canConfigure || metaAccessTokenProblem(token) !== null || pending) return;
    // Enter in the token field submits too; focus the busy button before the input disables.
    (submitter ?? submitButton.current)?.focus();
    setShowTokenError(false);
    setAttemptToken(token);
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(connectionId)}/meta/credentials`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": idempotencyKey },
          body: JSON.stringify({ accessToken: token }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      setAccessToken("");
      setAttemptToken(null);
      setIdempotencyKey(crypto.randomUUID());
      setNotice(t("tenant.connection.metaCredential.success"));
      await rotated();
    } catch (requestError) {
      setError(
        operatorFailureMessage(requestError, t("tenant.connection.metaCredential.error")),
      );
    } finally {
      setPending(false);
    }
  };

  const resetAttempt = () => {
    if (pending) return;
    setAccessToken("");
    setAttemptToken(null);
    setIdempotencyKey(crypto.randomUUID());
    setError(null);
    setNotice(null);
    setShowTokenError(false);
    draftChanged(false);
  };

  return (
    <section className="connection-detail-section" aria-labelledby={`${inputId}-title`}>
      <div className="connection-detail-section-head">
        <div>
          <h3 id={`${inputId}-title`}>{t("tenant.connection.metaCredential.title")}</h3>
          <p>{t("tenant.connection.metaCredential.body")}</p>
        </div>
      </div>
      {canConfigure ? (
        <form
          className="meta-credential-grid"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void replace((event.nativeEvent as SubmitEvent | undefined)?.submitter);
          }}
        >
          <label className="meta-token-field" htmlFor={inputId}>
            <span id={`${inputId}-label`}>{t("tenant.connection.metaCredential.label")} <small aria-hidden="true">{t("common.forms.required")}</small></span>
            <small id={helpId}>{t("tenant.connection.metaCredential.help")}</small>
            <input
              ref={tokenInput}
              id={inputId}
              type="password"
              dir="ltr"
              autoComplete="new-password"
              spellCheck={false}
              required
              minLength={16}
              maxLength={4096}
              aria-labelledby={`${inputId}-label`}
              aria-invalid={Boolean(shownTokenError) || undefined}
              aria-describedby={shownTokenError ? `${errorId} ${helpId}` : helpId}
              value={accessToken}
              disabled={pending || attemptToken !== null}
              onChange={(event) => {
                setAccessToken(event.target.value);
                draftChanged(event.target.value.length > 0);
              }}
            />
            {shownTokenError ? <small id={errorId} className="field-error">{shownTokenError}</small> : null}
          </label>
          <div className="connection-detail-inline-actions">
            {attemptToken !== null && !pending ? (
              <button className="button secondary" type="button" onClick={resetAttempt}>
                {t("tenant.dialog.discard.confirm")}
              </button>
            ) : null}
            <button
              ref={submitButton}
              className="button primary"
              type="submit"
              aria-busy={pending || undefined}
              aria-disabled={pending || undefined}
              onClickCapture={guardBusyButton}
            >
              {t(pending
                ? "tenant.connection.metaCredential.replacing"
                : attemptToken !== null
                  ? "tenant.actions.retrySameRequest"
                  : "tenant.connection.metaCredential.replace")}
            </button>
          </div>
        </form>
      ) : (
        <p className="connection-detail-note">{t("tenant.connection.metaCredential.readOnly")}</p>
      )}
      {notice ? (
        <div className="connection-detail-alert connection-detail-alert-success meta-groups-feedback" role="status" aria-live="polite">
          <span aria-hidden="true">✓</span><p>{notice}</p>
        </div>
      ) : null}
      {error ? (
        <div className="connection-detail-alert connection-detail-alert-danger meta-groups-feedback" role="alert">
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.connection.metaCredential.errorTitle")}</b>
            <p>{error}</p>
            {requiresPrivilegedReauthentication(error) ? (
              <a className="button small secondary" href={privilegedStepUpHref(`/app?view=connections&connection=${encodeURIComponent(connectionId)}`)}>
                {t("tenant.connection.reauthenticate")}
              </a>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

type MetaCapabilityView = MetaGroupsCapability;

function MetaOfficialGroups({
  connectionId,
  connectionState,
  canConfigure,
  mutationHeaders,
  refreshKey,
  draftChanged,
  committed,
}: {
  connectionId: string;
  connectionState: string;
  canConfigure: boolean;
  mutationHeaders: Record<string, string>;
  refreshKey: number;
  draftChanged: (dirty: boolean) => void;
  committed: () => void;
}) {
  const { locale, t } = useI18n();
  const [capability, setCapability] = useState<MetaCapabilityView | null>(null);
  const [loadingCapability, setLoadingCapability] = useState(false);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const [subject, setSubject] = useState("");
  const [showGroupErrors, setShowGroupErrors] = useState(false);
  const subjectInput = useRef<HTMLInputElement>(null);
  const descriptionInput = useRef<HTMLTextAreaElement>(null);
  const [description, setDescription] = useState("");
  // The control API's own group-text rule (operator-field-rules) decides each catalogue sentence, on the trimmed text the form sends.
  const groupTextError = (value: string, maximum: number, allowEmpty: boolean) => {
    const problem = officialGroupTextProblem(value, maximum, allowEmpty);
    return problem === "required" ? t("tenant.connection.officialGroups.subjectRequired")
      : problem === "control" ? t("common.forms.controlCharacters")
        : problem === "long" ? t("common.forms.tooLong", { max: formatNumber(maximum, locale) })
          : null;
  };
  const subjectProblem = groupTextError(subject.trim(), 128, false);
  const descriptionProblem = groupTextError(description.trim(), 2048, true);
  const subjectError = showGroupErrors ? subjectProblem : null;
  const descriptionError = showGroupErrors ? descriptionProblem : null;
  const [joinApprovalMode, setJoinApprovalMode] = useState<
    "approval_required" | "auto_approve"
  >("approval_required");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  const capabilityRequest = useRef<ReturnType<typeof createReplaceableRequestController> | null>(null);
  const requests = capabilityRequest.current ??= createReplaceableRequestController();

  const loadCapability = useCallback(async () => {
    const controller = requests.begin();
    setLoadingCapability(true);
    setCapabilityError(null);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(connectionId)}/meta/capabilities`,
        { cache: "no-store", signal: controller.signal },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as MetaCapabilityView;
      if (controller.signal.aborted) return;
      setCapability(next);
    } catch (error) {
      if (controller.signal.aborted) return;
      setCapability(null);
      setCapabilityError(
        operatorFailureMessage(error, t("tenant.connection.officialGroups.errors.eligibility")),
      );
    } finally {
      requests.finish(controller);
      if (!controller.signal.aborted) setLoadingCapability(false);
    }
  }, [connectionId, requests, t]);

  useEffect(() => {
    if (connectionState !== "WORKING" && connectionState !== "DEGRADED") return;
    const timer = window.setTimeout(() => void loadCapability(), 0);
    return () => {
      requests.abort();
      window.clearTimeout(timer);
    };
  }, [connectionState, loadCapability, refreshKey, requests]);

  const createGroup = async () => {
    if (subjectProblem || descriptionProblem) {
      // Render the errors and their descriptions before focus lands on the first rejected field (WCAG 3.3.1).
      flushSync(() => setShowGroupErrors(true));
      (subjectProblem ? subjectInput : descriptionInput).current?.focus();
      return;
    }
    if (!capability?.eligible || !canConfigure || !subject.trim()) return;
    setShowGroupErrors(false);
    setCreating(true);
    setCreateError(null);
    setCreateNotice(null);
    try {
      const response = await fetch(
        `/api/connections/${encodeURIComponent(connectionId)}/meta/groups`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": createKey },
          body: JSON.stringify({
            subject: subject.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
            joinApprovalMode,
          }),
        },
      );
      if (!response.ok) {
        // The server records a rejected create under its key; a definite rejection needs a fresh key so a corrected retry is not replayed as the same failure.
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) setCreateKey(crypto.randomUUID());
        throw operatorLocalFailure(await apiError(response));
      }
      const accepted = (await response.json()) as {
        requestId?: string;
        duplicate?: boolean;
      };
      setCreateNotice(
        t(accepted.duplicate
          ? "tenant.connection.officialGroups.existingAccepted"
          : "tenant.connection.officialGroups.newAccepted"),
      );
      setSubject("");
      setDescription("");
      setCreateKey(crypto.randomUUID());
      committed();
    } catch (error) {
      setCreateError(
        operatorFailureMessage(error, t("tenant.connection.officialGroups.errors.create")),
      );
    } finally {
      setCreating(false);
    }
  };

  const canProbe = connectionState === "WORKING" || connectionState === "DEGRADED";
  return (
    <section className="connection-detail-section meta-groups-panel" aria-labelledby="meta-groups-title">
      <div className="connection-detail-section-head">
        <div>
          <h3 id="meta-groups-title">{t("tenant.connection.officialGroups.title")}</h3>
          <p>{t("tenant.connection.officialGroups.body")}</p>
        </div>
        {capability ? <Status value={capability.state} /> : null}
      </div>
      {!canProbe ? (
        <p className="connection-detail-note">
          {t("tenant.connection.officialGroups.waitForConnection")}
        </p>
      ) : loadingCapability ? (
        <p className="connection-detail-note" role="status">{t("tenant.connection.officialGroups.verifying")}</p>
      ) : capabilityError ? (
        <div className="connection-detail-alert connection-detail-alert-danger meta-groups-feedback" role="alert">
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.connection.officialGroups.unverifiedTitle")}</b>
            <p>{t("tenant.connection.officialGroups.unverifiedBody", { message: capabilityError })}</p>
            <button type="button" className="button small" onClick={() => void loadCapability()}>
              {t("tenant.connection.officialGroups.checkAgain")}
            </button>
          </div>
        </div>
      ) : capability?.state === "CONSENT_REQUIRED" ? (
        <p className="connection-detail-note">{t("tenant.connection.officialGroups.consentRequired")}</p>
      ) : capability && !capability.eligible ? (
        <div className="connection-detail-alert connection-detail-alert-warning meta-groups-feedback" role="status">
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.connection.officialGroups.unavailableTitle")}</b>
            <p>{t("tenant.connection.officialGroups.unavailableBody")}</p>
            <button type="button" className="button small" onClick={() => void loadCapability()}>
              {t("tenant.connection.officialGroups.recheck")}
            </button>
          </div>
        </div>
      ) : capability?.eligible ? (
        <>
          <ul className="meta-constraints" aria-label={t("tenant.connection.officialGroups.constraintsLabel")}>
            <li>{t("tenant.connection.officialGroups.businessAccountRequired")}</li>
            <li>{t("tenant.connection.officialGroups.inviteOnly")}</li>
            <li>{t("tenant.connection.officialGroups.maxParticipants", { count: formatNumber(capability.constraints.maxParticipants, locale) })}</li>
            <li>{t("tenant.connection.officialGroups.unsupportedNumbers")}</li>
          </ul>
          {canConfigure ? (
            <div className="meta-group-form">
              <label>
                <span id="meta-group-subject-label">{t("tenant.connection.officialGroups.subject")} <small aria-hidden="true">{t("common.forms.required")}</small></span>
                <input
                  ref={subjectInput}
                  required
                  dir="auto"
                  value={subject}
                  maxLength={128}
                  aria-labelledby="meta-group-subject-label"
                  aria-invalid={Boolean(subjectError) || undefined}
                  aria-describedby={subjectError ? "meta-group-subject-error" : undefined}
                  onChange={(event) => {
                    const next = event.target.value;
                    setSubject(next);
                    draftChanged(Boolean(next || description || joinApprovalMode !== "approval_required"));
                  }}
                  placeholder={t("tenant.connection.officialGroups.subjectPlaceholder")}
                />
                {subjectError ? <small id="meta-group-subject-error" className="field-error">{subjectError}</small> : null}
              </label>
              <label>
                {t("tenant.connection.officialGroups.joinApproval")}
                <select
                  value={joinApprovalMode}
                  onChange={(event) => {
                    const next = event.target.value as "approval_required" | "auto_approve";
                    setJoinApprovalMode(next);
                    draftChanged(Boolean(subject || description || next !== "approval_required"));
                  }}
                >
                  <option value="approval_required">{t("tenant.connection.officialGroups.approvalRequired")}</option>
                  <option value="auto_approve">{t("tenant.connection.officialGroups.autoApprove")}</option>
                </select>
              </label>
              <label className="meta-description-field">
                <span>{t("tenant.connection.officialGroups.description")} <small>{t("tenant.connection.optional")}</small></span>
                <textarea
                  ref={descriptionInput}
                  dir="auto"
                  value={description}
                  maxLength={2048}
                  aria-invalid={Boolean(descriptionError) || undefined}
                  aria-describedby={descriptionError ? "meta-group-description-error" : undefined}
                  onChange={(event) => {
                    const next = event.target.value;
                    setDescription(next);
                    draftChanged(Boolean(subject || next || joinApprovalMode !== "approval_required"));
                  }}
                  placeholder={t("tenant.connection.officialGroups.descriptionPlaceholder")}
                />
                {descriptionError ? <small id="meta-group-description-error" className="field-error">{descriptionError}</small> : null}
              </label>
              <div className="meta-group-actions">
                <a href={capability.documentationUrl} target="_blank" rel="noreferrer">
                  {t("tenant.connection.officialGroups.requirements")}
                </a>
                <button
                  type="button"
                  className="button primary"
                  aria-busy={creating || undefined}
                  aria-disabled={creating || undefined}
                  onClickCapture={guardBusyButton}
                  onClick={() => void createGroup()}
                >
                  {t(creating ? "tenant.connection.officialGroups.requesting" : "tenant.connection.officialGroups.create")}
                </button>
              </div>
            </div>
          ) : (
            <p className="connection-detail-note">{t("tenant.connection.officialGroups.readOnly")}</p>
          )}
          {createNotice ? (
            <div className="connection-detail-alert connection-detail-alert-success meta-groups-feedback" role="status">
              <span aria-hidden="true">✓</span><p>{createNotice}</p>
            </div>
          ) : null}
          {createError ? (
            <div className="connection-detail-alert connection-detail-alert-danger meta-groups-feedback" role="alert">
              <span aria-hidden="true">!</span>
              <div>
                <b>{t("tenant.connection.officialGroups.requestFailedTitle")}</b>
                <p>{createError}</p>
                <button type="button" className="button small" aria-busy={creating || undefined} aria-disabled={creating || undefined} onClickCapture={guardBusyButton} onClick={() => void createGroup()}>
                  {t("tenant.actions.retrySameRequest")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
