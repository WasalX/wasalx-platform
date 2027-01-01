"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { isAbortError } from "../../lib/bot-conversations";
import { formatNativeDateValue, formatNumber } from "../../lib/i18n/format.ts";
import { deadlineMessages } from "../../lib/i18n/messages/privacy-deadline.ts";
import { can, isTenantRole } from "../../lib/tenant-permissions.ts";
import { privacyExtensionDaysAvailable } from "../../packages/core/src/operator-field-rules.ts";
import { listAccessDenied } from "../../lib/list-page.ts";
import { createReplaceableRequestController } from "../../lib/meta-capability-request";
import {
  confirmUnsavedNavigation,
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { Card, IconTile, Row, SectionHead } from "../design-system/kit";
import { Button, busyButton } from "../design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { EditorField, focusFirstInvalidField } from "../EditorForm";
import { useI18n } from "../I18nProvider";
import { ListPagingControl, useListPaging } from "../list-paging";
import { useIncrementalWindow } from "../table-window";
import { MarketingIcon } from "../MarketingIcon";
import { focusResult, ModalDialog } from "../ModalDialog";
import {
  DetailNotFound,
  NativeDateField,
  RelativeTime,
  Status,
  type TenantTranslator,
  apiError,
  exactTime,
  privilegedStepUpHref,
  requiresPrivilegedReauthentication,
} from "../tenant-ui";
import { useVisibleRefresh } from "../use-visible-refresh";
import { Fact, SwitchRow, formatHours, formatRetention } from "./parts";
import {
  ExtensionHistory,
  PrivacyExtensionDialog,
  type PrivacyExtension,
} from "./PrivacyDeadline";
import styles from "./Settings.module.css";

type GroupWorkspaceDefaults = {
  group_workspace_enabled: boolean;
  group_history_default_retention_days: number;
  group_history_default_visibility: "RESTRICTED" | "ALL_AGENTS";
  version: number;
};
/** One fact in the retention card; its own form, with its own version, while editing. */
export function GroupHistoryDefaults({
  editable,
  mutationHeaders,
}: {
  editable: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const [settings, setSettings] = useState<GroupWorkspaceDefaults | null>(null);
  const [form, setForm] = useState<{
    enabled: boolean;
    retentionDays: string;
    visibility: "RESTRICTED" | "ALL_AGENTS";
  } | null>(null);
  const [saved, setSaved] = useState<typeof form>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saveKey = useRef<string | null>(null);
  const noticeElement = useRef<HTMLDivElement>(null);
  // Saving removes the Save button with the unsaved change.
  useLayoutEffect(() => {
    if (notice) focusResult(noticeElement.current);
  }, [notice]);
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      if (!background) setLoading(true);
      setError(null);
      try {
        const response = await fetch("/api/group-workspace/settings", {
          cache: "no-store",
          signal,
        });
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const next = (await response.json()) as GroupWorkspaceDefaults;
        const nextForm = {
          enabled: next.group_workspace_enabled,
          retentionDays: String(next.group_history_default_retention_days),
          visibility: next.group_history_default_visibility,
        };
        setSettings(next);
        setForm(nextForm);
        setSaved(nextForm);
      } catch (loadError) {
        if (
          loadError instanceof DOMException &&
          loadError.name === "AbortError"
        )
          return;
        setError(
          operatorFailureMessage(
            loadError,
            t("tenant.settings.groupHistory.errors.load"),
          ),
        );
      } finally {
        if (!background) setLoading(false);
      }
    },
    [t],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);
  const dirty = Boolean(
    form && saved && JSON.stringify(form) !== JSON.stringify(saved),
  );
  useVisibleRefresh((signal) => load(true, signal), !dirty && !saving);
  const retentionInvalid = Boolean(
    form &&
    (!Number.isInteger(Number(form.retentionDays)) ||
      Number(form.retentionDays) < 1 ||
      Number(form.retentionDays) > 3650),
  );
  const update = <K extends keyof NonNullable<typeof form>>(
    key: K,
    value: NonNullable<typeof form>[K],
  ) => {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setError(null);
    setNotice(null);
  };
  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!settings || !form || !editable || saving) return;
    if (retentionInvalid) {
      focusFirstInvalidField(event.currentTarget);
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const idempotencyKey = saveKey.current ?? crypto.randomUUID();
      saveKey.current = idempotencyKey;
      const response = await fetch("/api/group-workspace/settings", {
        method: "PUT",
        headers: { ...mutationHeaders, "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          ...form,
          retentionDays: Number(form.retentionDays),
          expectedVersion: settings.version,
        }),
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as GroupWorkspaceDefaults;
      saveKey.current = null;
      const nextForm = {
        enabled: next.group_workspace_enabled,
        retentionDays: String(next.group_history_default_retention_days),
        visibility: next.group_history_default_visibility,
      };
      setSettings(next);
      setForm(nextForm);
      setSaved(nextForm);
      setNotice(t("tenant.settings.groupHistory.saved"));
    } catch (saveError) {
      setError(
        operatorFailureMessage(
          saveError,
          t("tenant.settings.groupHistory.errors.save"),
        ),
      );
    } finally {
      setSaving(false);
    }
  };
  if (!editable)
    return (
      <Fact label={t("tenant.settings.sections.groupHistory")}>
        {loading ? (
          <span role="status">{t("tenant.settings.groupHistory.loading")}</span>
        ) : !settings ? (
          <span className={styles.end} role="alert">
            {t("tenant.settings.groupHistory.unavailable")}
            <Button onClick={() => void load()}>
              {t("common.actions.retry")}
            </Button>
          </span>
        ) : settings.group_workspace_enabled ? (
          formatRetention(settings.group_history_default_retention_days, locale)
        ) : (
          t("security.privacy.off")
        )}
      </Fact>
    );
  if (loading)
    return (
      <p className={styles.note} role="status">
        {t("tenant.settings.groupHistory.loading")}
      </p>
    );
  if (!settings || !form)
    return (
      <section className="settings-load-error" role="alert">
        <span aria-hidden="true">!</span>
        <div>
          <b>{t("tenant.settings.groupHistory.unavailable")}</b>
          <p>{error}</p>
          <Button onClick={() => void load()}>
            {t("common.actions.retry")}
          </Button>
        </div>
      </section>
    );
  return (
    <form
      className={styles.editGroup}
      aria-labelledby="group-history-defaults-title"
      data-unsaved={dirty || undefined}
      noValidate
      onSubmit={save}
    >
      <SectionHead
        id="group-history-defaults-title"
        title={t("tenant.settings.groupHistory.title")}
      />
      <SwitchRow
        label={t("tenant.settings.groupHistory.enableTitle")}
        on={form.enabled}
        toggle={() => update("enabled", !form.enabled)}
      />
      <div className={`settings-fields ${styles.fields}`}>
        <EditorField
          label={t("tenant.settings.groupHistory.retention")}
          help={t("tenant.settings.groupHistory.retentionHelp")}
          immediateError={
            retentionInvalid
              ? t("tenant.group.configuration.blockers.retention", {
                  min: formatNumber(1, locale),
                  max: formatNumber(3650, locale),
                })
              : null
          }
        >
          <input
            id="group-history-default-retention"
            type="number"
            min="1"
            max="3650"
            required
            value={form.retentionDays}
            onChange={(event) => update("retentionDays", event.target.value)}
          />
        </EditorField>
        <label htmlFor="group-history-default-visibility">
          {t("tenant.settings.groupHistory.visibility")}
          <select
            id="group-history-default-visibility"
            value={form.visibility}
            onChange={(event) =>
              update(
                "visibility",
                event.target.value as NonNullable<typeof form>["visibility"],
              )
            }
          >
            <option value="RESTRICTED">
              {t("tenant.group.history.visibilityRestricted")}
            </option>
            <option value="ALL_AGENTS">
              {t("tenant.group.history.visibilityAll")}
            </option>
          </select>
        </label>
      </div>
      <p className={styles.note}>
        {t("tenant.settings.groupHistory.noBackfillBody")}
      </p>
      {error ? (
        <div
          className={`settings-feedback error ${styles.feedback}`}
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <p>{error}</p>
        </div>
      ) : null}
      {notice ? (
        <div
          className={`settings-feedback success ${styles.feedback}`}
          ref={noticeElement}
          role="status"
          tabIndex={-1}
        >
          <span aria-hidden="true">✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {dirty ? (
        <div className={styles.save}>
          <Button onClick={() => setForm(saved)}>
            {t("tenant.settings.actions.discard")}
          </Button>
          <Button type="submit" variant="primary" loading={saving}>
            {t("tenant.settings.actions.save")}
          </Button>
        </div>
      ) : null}
    </form>
  );
}

type PrivacyPolicy = {
  state: "ACTIVE" | "PAUSED";
  resolved_case_days: number;
  include_open_cases: boolean;
  media_days: number;
  unmatched_diagnostic_hours: number;
  export_ttl_hours: number;
  privacy_request_due_days?: number;
  next_sweep_at: string;
  version: number;
  updated_at: string;
  zammad_privacy_configured: boolean;
};
type PrivacyHold = {
  id: string;
  scope_type: string;
  scope_value: string | null;
  scope_sha256: string;
  reason: string;
  state: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
};
const privacyRequestMessages = {
  EXPORT: {
    title: "tenant.privacy.requestDialog.exportTitle",
    submit: "tenant.privacy.action.requestExport",
    submitted: "tenant.privacy.notice.exportSubmitted",
    type: "tenant.privacy.request.export",
    working: "security.privacy.step.preparing",
    finished: "security.privacy.step.ready",
  },
  DELETE: {
    title: "tenant.privacy.requestDialog.deleteTitle",
    submit: "tenant.privacy.action.permanentDelete",
    submitted: "tenant.privacy.notice.deleteSubmitted",
    type: "tenant.privacy.request.delete",
    working: "security.privacy.step.deleting",
    finished: "security.privacy.step.deleted",
  },
  CORRECTION: {
    title: "people.roles.may.privacy:correction",
    submit: "tenant.privacy.action.requestCorrection",
    submitted: "tenant.privacy.notice.correctionSubmitted",
    type: "tenant.privacy.request.correction",
    working: "tenant.status.inProgress",
    finished: "tenant.privacy.stage.completed",
  },
} as const;
type PrivacyRequestType = keyof typeof privacyRequestMessages;
type PrivacyRequest = {
  id: string;
  request_type: PrivacyRequestType;
  scope_type: string;
  scope_value: string | null;
  scope_sha256: string;
  disposition: string;
  state: string;
  error_code: string | null;
  safe_error: string | null;
  received_at?: string;
  due_at?: string;
  due_days?: number;
  due_day_source?: string;
  overdue?: boolean;
  extension_count?: number;
  extensions?: PrivacyExtension[];
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  stage?: string;
  attempts?: number;
  max_attempts?: number;
  summary?: Record<string, unknown>;
  /** Which file this is, when an export was written as several. */
  export_part?: number | null;
  artifact_id: string | null;
  artifact_byte_size: number | null;
  artifact_expires_at: string | null;
};
type PrivacyPolicyForm = {
  state: "ACTIVE" | "PAUSED";
  resolvedCaseDays: string;
  includeOpenCases: boolean;
  mediaDays: string;
  unmatchedDiagnosticHours: string;
  exportTtlHours: string;
  privacyRequestDueDays: string;
};

function privacyPolicyForm(policy: PrivacyPolicy): PrivacyPolicyForm {
  return {
    state: policy.state,
    resolvedCaseDays: String(policy.resolved_case_days),
    includeOpenCases: policy.include_open_cases,
    mediaDays: String(policy.media_days),
    unmatchedDiagnosticHours: String(policy.unmatched_diagnostic_hours),
    exportTtlHours: String(policy.export_ttl_hours),
    privacyRequestDueDays: String(policy.privacy_request_due_days ?? 30),
  };
}

export function PrivacySettings({
  recoveryScope,
  role,
  isPrivateDemo,
  isFixturePreview,
  mutationHeaders,
}: {
  recoveryScope: string;
  role: string;
  isPrivateDemo: boolean;
  isFixturePreview: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const [policy, setPolicy] = useState<PrivacyPolicy | null>(null);
  const [policyForm, setPolicyForm] = useState<PrivacyPolicyForm | null>(null);
  const [savedPolicyForm, setSavedPolicyForm] =
    useState<PrivacyPolicyForm | null>(null);
  const holdsPage = useListPaging<PrivacyHold>(
    "/api/privacy/holds",
    t("tenant.privacy.error.load"),
  );
  const requestsPage = useListPaging<PrivacyRequest>(
    "/api/privacy/requests",
    t("tenant.privacy.error.load"),
  );
  const {
    items: holds,
    setItems: setHolds,
    read: readHolds,
    replace: replaceHolds,
    clear: clearHolds,
    pending: holdsPending,
  } = holdsPage;
  const {
    items: requests,
    setItems: setRequests,
    read: readRequests,
    replace: replaceRequests,
    clear: clearRequests,
    pending: requestsPending,
  } = requestsPage;
  const [loading, setLoading] = useState(!isPrivateDemo);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [holdOpen, setHoldOpen] = useState(false);
  const [requestType, setRequestType] = useState<PrivacyRequestType | null>(
    null,
  );
  const [releaseHold, setReleaseHold] = useState<PrivacyHold | null>(null);
  const [retryRequest, setRetryRequest] = useState<PrivacyRequest | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [download, setDownload] = useState<{
    requestId: string;
    url: string;
    expiresIn: number;
  } | null>(null);
  const canManagePolicy = role === "tenant_owner";
  const canManageHolds = role === "tenant_owner";
  const canExport = role === "tenant_owner" || role === "tenant_admin";
  const canDelete = role === "tenant_owner";
  const privacyLoadFence = useRef(createLatestRequestFence());
  const privacyLifetime = useRef({ mounted: false });
  const policyFields = useRef<HTMLDivElement>(null);
  const noticeElement = useRef<HTMLDivElement>(null);
  // Saving the policy removes its Save button with the unsaved change.
  useLayoutEffect(() => {
    if (notice) focusResult(noticeElement.current);
  }, [notice]);
  const dirty = Boolean(
    policyForm &&
    savedPolicyForm &&
    JSON.stringify(policyForm) !== JSON.stringify(savedPolicyForm),
  );
  const privacyDirty = useRef(dirty);
  useLayoutEffect(() => {
    privacyDirty.current = dirty;
  }, [dirty]);
  useEffect(() => {
    const state = privacyLifetime.current,
      fence = privacyLoadFence.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      fence.invalidate();
    };
  }, []);
  const accessDenied = useCallback(
    (cause: unknown) => {
      privacyLoadFence.current.invalidate();
      clearHolds();
      clearRequests();
      setPolicy(null);
      setPolicyForm(null);
      setSavedPolicyForm(null);
      setHoldOpen(false);
      setRequestType(null);
      setReleaseHold(null);
      setRetryRequest(null);
      setDetailId(null);
      setDownload(null);
      setBusy(null);
      setLoading(false);
      setError(operatorFailureMessage(cause, t("tenant.privacy.error.load")));
    },
    [clearHolds, clearRequests, t],
  );
  const beforeMore = () => {
    privacyLoadFence.current.invalidate();
    setLoading(false);
  };
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      if (isPrivateDemo || holdsPending() || requestsPending()) return;
      const execution = privacyLoadFence.current.begin();
      const current = () =>
        privacyLifetime.current.mounted &&
        !signal?.aborted &&
        privacyLoadFence.current.isCurrent(execution);
      if (!background) setLoading(true);
      setError(null);
      try {
        const [nextPolicy, nextHolds, nextRequests] = await Promise.all([
          fetch("/api/privacy/policy", { cache: "no-store", signal }).then(
            async (response) => {
              if (!response.ok)
                throw Object.assign(
                  operatorLocalFailure(await apiError(response)),
                  { status: response.status },
                );
              return response.json() as Promise<PrivacyPolicy>;
            },
          ),
          readHolds(signal),
          readRequests(signal),
        ]);
        if (!current()) return;
        if (!privacyDirty.current) {
          const nextForm = privacyPolicyForm(nextPolicy);
          setPolicy(nextPolicy);
          setPolicyForm(nextForm);
          setSavedPolicyForm(nextForm);
        }
        replaceHolds(nextHolds);
        replaceRequests(nextRequests);
      } catch (cause) {
        if (!current() || isAbortError(cause)) return;
        if (listAccessDenied(cause)) accessDenied(cause);
        else
          setError(
            operatorFailureMessage(cause, t("tenant.privacy.error.load")),
          );
      } finally {
        if (current()) setLoading(false);
      }
    },
    [
      isPrivateDemo,
      t,
      holdsPending,
      requestsPending,
      readHolds,
      readRequests,
      replaceHolds,
      replaceRequests,
      accessDenied,
    ],
  );
  useEffect(() => {
    if (isPrivateDemo) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => void load(false, controller.signal),
      0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isPrivateDemo, load]);
  useVisibleRefresh(
    (signal) => load(true, signal),
    !isPrivateDemo &&
      !dirty &&
      busy === null &&
      !holdOpen &&
      !requestType &&
      !releaseHold &&
      !retryRequest &&
      !detailId,
  );
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const {
    limit: requestsShown,
    hasMore: moreRequests,
    bindEnd: bindRequestsEnd,
  } = useIncrementalWindow(requests.length);
  const {
    limit: holdsShown,
    hasMore: moreHolds,
    bindEnd: bindHoldsEnd,
  } = useIncrementalWindow(holds.length);
  // Stable handlers, so a memoized row is not drawn again while something else on the page changes.
  const openDialog = useCallback((open: () => void) => {
    setError(null);
    setNotice(null);
    privacyLoadFence.current.invalidate();
    setLoading(false);
    open();
  }, []);
  const openRequest = useCallback((request: PrivacyRequest) => {
    privacyLoadFence.current.invalidate();
    setLoading(false);
    setDetailId(request.id);
  }, []);
  const askRetry = useCallback(
    (request: PrivacyRequest) => openDialog(() => setRetryRequest(request)),
    [openDialog],
  );
  const askRelease = useCallback(
    (hold: PrivacyHold) => openDialog(() => setReleaseHold(hold)),
    [openDialog],
  );
  const prepareDownload = useCallback(
    async (request: PrivacyRequest) => {
      if (busy) return;
      setBusy(`download:${request.id}`);
      setError(null);
      setDownload(null);
      try {
        const response = await fetch(
          `/api/privacy/requests/${encodeURIComponent(request.id)}/download`,
          { method: "POST", headers: mutationHeaders, body: "{}" },
        );
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const result = (await response.json()) as {
          url?: string;
          expiresIn?: number;
        };
        const ttl = Number(result.expiresIn);
        if (
          !result.url ||
          !Number.isInteger(ttl) ||
          ttl < 1 ||
          ttl > 300 ||
          new URL(result.url).protocol !== "https:"
        )
          throw operatorLocalFailure(t("tenant.privacy.error.invalidDownload"));
        setDownload({ requestId: request.id, url: result.url, expiresIn: ttl });
        window.setTimeout(
          () =>
            setDownload((current) =>
              current?.url === result.url ? null : current,
            ),
          ttl * 1000,
        );
        setNotice(t("tenant.privacy.notice.downloadReady"));
      } catch (downloadError) {
        setError(
          operatorFailureMessage(
            downloadError,
            t("tenant.privacy.error.prepareDownload"),
          ),
        );
      } finally {
        setBusy(null);
      }
    },
    [busy, mutationHeaders, t],
  );
  const scopeNames = useMemo<Record<string, string>>(
    () => ({
      TENANT: t("tenant.privacy.scope.tenant"),
      ZAMMAD_TICKET: t("tenant.privacy.scope.case"),
      REFERENCE: t("tenant.privacy.scope.reference"),
      PARTICIPANT: t("tenant.privacy.scope.participant"),
      GROUP_BINDING: t("tenant.privacy.scope.group"),
      WHATSAPP_GROUP: t("tenant.privacy.scope.groupHistory"),
      ZAMMAD_USER: t("tenant.privacy.scope.user"),
    }),
    [t],
  );
  if (isPrivateDemo)
    return (
      <section
        className="panel privacy-demo-state"
        aria-labelledby="privacy-demo-heading"
      >
        <div className="panel-heading">
          <div>
            <h2 id="privacy-demo-heading">{t("tenant.privacy.demo.title")}</h2>
            <p>{t("tenant.privacy.demo.body")}</p>
          </div>
          <span className="tag">{t("tenant.privacy.demo.readOnly")}</span>
        </div>
        <div className="demo-boundary">
          <span aria-hidden="true">◇</span>
          <p>
            <b>{t("tenant.privacy.demo.noOperations")}</b>
            <small>{t("tenant.privacy.demo.noOperationsBody")}</small>
          </p>
        </div>
        <div className="privacy-demo-grid">
          <div>
            <small>{t("tenant.privacy.policy.label")}</small>
            <b>{t("tenant.privacy.demo.liveOnly")}</b>
            <span>{t("tenant.privacy.demo.liveOnlyBody")}</span>
          </div>
          <div>
            <small>{t("tenant.privacy.demo.content")}</small>
            <b>{t("tenant.privacy.demo.hidden")}</b>
            <span>{t("tenant.privacy.demo.hiddenBody")}</span>
          </div>
          <div>
            <small>{t("tenant.privacy.demo.destructive")}</small>
            <b>{t("tenant.privacy.common.unavailable")}</b>
            <span>{t("tenant.privacy.demo.destructiveBody")}</span>
          </div>
        </div>
      </section>
    );
  if (loading && !policy)
    return (
      <section className="panel privacy-loading" aria-busy="true">
        <p
          className="sr-only"
          role="status"
          aria-label={t("tenant.privacy.loading")}
        >
          {t("tenant.privacy.loading")}
        </p>
        <span
          aria-hidden="true"
          className="group-skeleton group-skeleton-title"
        />
        <span aria-hidden="true" className="group-skeleton" />
        <span aria-hidden="true" className="group-skeleton" />
        <span aria-hidden="true" className="group-skeleton" />
      </section>
    );
  if (!policy || !policyForm)
    return (
      <section className="panel settings-load-error" role="alert">
        <span aria-hidden="true">!</span>
        <div>
          <b>{t("tenant.privacy.error.unavailable")}</b>
          <p>{error ?? t("tenant.privacy.error.missingPolicy")}</p>
          <button className="button small" onClick={() => void load()}>
            {t("tenant.privacy.common.tryAgain")}
          </button>
        </div>
      </section>
    );
  const policyErrors: Partial<Record<keyof PrivacyPolicyForm, string>> = {};
  for (const [field, min, max, name] of [
    ["resolvedCaseDays", 1, 3650, t("tenant.privacy.policy.resolvedRetention")],
    ["mediaDays", 1, 3650, t("tenant.privacy.policy.mediaRetention")],
    [
      "unmatchedDiagnosticHours",
      1,
      24,
      t("tenant.privacy.policy.unmatchedDiagnostics"),
    ],
    ["exportTtlHours", 1, 168, t("tenant.privacy.policy.exportLifetime")],
    ["privacyRequestDueDays", 1, 90, t("tenant.team.invite.expiry")],
  ] as const) {
    const number = Number(policyForm[field]);
    if (!Number.isInteger(number) || number < min || number > max)
      policyErrors[field] = t("tenant.privacy.validation.range", {
        name,
        min: formatNumber(min, locale),
        max: formatNumber(max, locale),
      });
  }
  const policyBlockers = Object.values(policyErrors);
  const updatePolicy = <K extends keyof PrivacyPolicyForm>(
    key: K,
    value: PrivacyPolicyForm[K],
  ) => {
    if (busy === "policy") return;
    privacyDirty.current = true;
    setPolicyForm((current) =>
      current ? { ...current, [key]: value } : current,
    );
    setError(null);
    setNotice(null);
  };
  const savePolicy = async () => {
    if (!canManagePolicy || !dirty || busy) return;
    if (policyBlockers.length) {
      if (policyFields.current) focusFirstInvalidField(policyFields.current);
      return;
    }
    privacyLoadFence.current.invalidate();
    setBusy("policy");
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/privacy/policy", {
        method: "PUT",
        headers: mutationHeaders,
        body: JSON.stringify({
          state: policyForm.state,
          resolvedCaseDays: Number(policyForm.resolvedCaseDays),
          includeOpenCases: policyForm.includeOpenCases,
          mediaDays: Number(policyForm.mediaDays),
          unmatchedDiagnosticHours: Number(policyForm.unmatchedDiagnosticHours),
          exportTtlHours: Number(policyForm.exportTtlHours),
          ...(policy.privacy_request_due_days !== undefined ||
          policyForm.privacyRequestDueDays !== "30"
            ? { privacyRequestDueDays: Number(policyForm.privacyRequestDueDays) }
            : {}),
          expectedVersion: policy.version,
        }),
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const updated = (await response.json()) as PrivacyPolicy;
      if (!privacyLifetime.current.mounted) return;
      privacyLoadFence.current.invalidate();
      const next = privacyPolicyForm(updated);
      setPolicy(updated);
      setPolicyForm(next);
      setSavedPolicyForm(next);
      setNotice(t("tenant.privacy.notice.policySaved"));
    } catch (saveError) {
      setError(
        operatorFailureMessage(saveError, t("tenant.privacy.error.savePolicy")),
      );
    } finally {
      setBusy(null);
    }
  };
  const release = async () => {
    if (!releaseHold || busy) return;
    setBusy(`hold:${releaseHold.id}`);
    setError(null);
    try {
      const response = await fetch(
        `/api/privacy/holds/${encodeURIComponent(releaseHold.id)}/release`,
        { method: "POST", headers: mutationHeaders, body: "{}" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const releasedId = releaseHold.id;
      setHolds((current) =>
        current.map((hold) =>
          hold.id === releasedId
            ? {
                ...hold,
                state: "RELEASED",
                updated_at: new Date().toISOString(),
              }
            : hold,
        ),
      );
      setReleaseHold(null);
      setNotice(t("tenant.privacy.notice.holdReleased"));
    } catch (releaseError) {
      setReleaseHold(null);
      setError(
        operatorFailureMessage(
          releaseError,
          t("tenant.privacy.error.releaseHold"),
        ),
      );
    } finally {
      setBusy(null);
    }
  };
  const retry = async (
    confirmation: string | undefined,
    idempotencyKey: string,
  ) => {
    if (!retryRequest || busy) return;
    setBusy(`retry:${retryRequest.id}`);
    setError(null);
    try {
      const response = await fetch(
        `/api/privacy/requests/${encodeURIComponent(retryRequest.id)}/retry`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": idempotencyKey },
          body: JSON.stringify({ confirmation }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const retriedId = retryRequest.id;
      setRequests((current) =>
        current.map((request) =>
          request.id === retriedId
            ? {
                ...request,
                state: "QUEUED",
                error_code: null,
                safe_error: null,
                updated_at: new Date().toISOString(),
              }
            : request,
        ),
      );
      setRetryRequest(null);
      setNotice(t("tenant.privacy.notice.requestRetried"));
    } catch (retryError) {
      setRetryRequest(null);
      setError(
        operatorFailureMessage(
          retryError,
          t("tenant.privacy.error.retryRequest"),
        ),
      );
    } finally {
      setBusy(null);
    }
  };
  const closeEditor = () => {
    if (
      busy === "policy" ||
      !confirmUnsavedNavigation(t("tenant.settings.confirmLeave"))
    )
      return;
    setPolicyForm(savedPolicyForm);
    setError(null);
    setNotice(null);
    setEditing(false);
  };
  const target = (type: string, value: string | null) =>
    type === "TENANT" || privacyScopeRestricted(type, value)
      ? (scopeNames[type] ?? t("tenant.privacy.common.unavailable"))
      : privacyScopeReadback(type, value, t);
  const targetKind = (type: string, value: string | null) =>
    type === "TENANT"
      ? null
      : privacyScopeRestricted(type, value)
        ? privacyScopeReadback(type, value, t)
        : (scopeNames[type] ?? t("tenant.privacy.common.unavailable"));
  return (
    <div className="privacy-settings" data-unsaved={dirty || undefined}>
      {error ? (
        <div className="settings-feedback error privacy-feedback" role="alert">
          <span aria-hidden="true">!</span>
          <p>{error}</p>
          <button
            className="button small"
            onClick={() => {
              if (confirmUnsavedNavigation(t("tenant.settings.confirmLeave"))) {
                privacyDirty.current = false;
                setPolicyForm(savedPolicyForm);
                void load();
              }
            }}
          >
            {t("tenant.privacy.action.reload")}
          </button>
          {requiresPrivilegedReauthentication(error) ? (
            <a
              className="button small secondary"
              href={privilegedStepUpHref("/app?view=settings&tab=privacy")}
            >
              {t("tenant.privacy.action.reauthenticate")}
            </a>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <div
          className="settings-feedback success privacy-feedback"
          ref={noticeElement}
          role="status"
          tabIndex={-1}
        >
          <span aria-hidden="true">✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {download ? (
        <div className="privacy-download-ready" role="status">
          <span className="mirror-rtl" aria-hidden="true">
            ↗
          </span>
          <p>
            <b>{t("tenant.privacy.download.title")}</b>
            <small>
              {t("tenant.privacy.download.body", {
                seconds: formatNumber(download.expiresIn, locale),
              })}
            </small>
          </p>
          {isFixturePreview ? (
            <span className="tag">
              {t("tenant.privacy.download.previewVerified")}
            </span>
          ) : (
            <a
              className="button small primary"
              href={download.url}
              target="_blank"
              rel="noreferrer"
            >
              {t("tenant.privacy.action.openExport")}
            </a>
          )}
        </div>
      ) : null}
      <div className={canExport || canDelete ? styles.top : undefined}>
        <Card aria-labelledby="privacy-policy-title" className={styles.card}>
          <SectionHead
            id="privacy-policy-title"
            title={t("tenant.privacy.policy.title")}
            action={
              canManagePolicy ? (
                editing ? (
                  <Button disabled={busy === "policy"} onClick={closeEditor}>
                    {t("security.privacy.done")}
                  </Button>
                ) : (
                  <Button
                    onClick={() => {
                      setNotice(null);
                      setEditing(true);
                    }}
                  >
                    {t("security.privacy.edit")}
                  </Button>
                )
              ) : (
                <span className={styles.owner}>
                  <MarketingIcon name="lock" />
                  {t("tenant.privacy.policy.readOnly")}
                </span>
              )
            }
          />
          {policy.state === "PAUSED" ? (
            <p className={styles.warning}>
              <MarketingIcon name="pause" />
              {t("security.privacy.paused")}
            </p>
          ) : null}
          {policy.zammad_privacy_configured ? null : (
            <p className={styles.warning}>
              <MarketingIcon name="alert" />
              {t("tenant.privacy.policy.accessMissing")}
            </p>
          )}
          {editing ? (
            <>
              <div
                className={`privacy-policy-fields ${styles.fields}`}
                ref={policyFields}
              >
                <EditorField
                  label={t("tenant.privacy.policy.resolvedDays")}
                  help={t("tenant.privacy.policy.resolvedHelp")}
                  immediateError={policyErrors.resolvedCaseDays}
                >
                  <input
                    required
                    type="number"
                    min={1}
                    max={3650}
                    value={policyForm.resolvedCaseDays}
                    readOnly={!canManagePolicy}
                    disabled={busy === "policy"}
                    onChange={(event) =>
                      updatePolicy("resolvedCaseDays", event.target.value)
                    }
                  />
                </EditorField>
                <EditorField
                  label={t("tenant.privacy.policy.mediaDays")}
                  immediateError={policyErrors.mediaDays}
                >
                  <input
                    required
                    type="number"
                    min={1}
                    max={3650}
                    value={policyForm.mediaDays}
                    readOnly={!canManagePolicy}
                    disabled={busy === "policy"}
                    onChange={(event) =>
                      updatePolicy("mediaDays", event.target.value)
                    }
                  />
                </EditorField>
                <EditorField
                  label={t("tenant.privacy.policy.exportHours")}
                  immediateError={policyErrors.exportTtlHours}
                >
                  <input
                    required
                    type="number"
                    min={1}
                    max={168}
                    value={policyForm.exportTtlHours}
                    readOnly={!canManagePolicy}
                    disabled={busy === "policy"}
                    onChange={(event) =>
                      updatePolicy("exportTtlHours", event.target.value)
                    }
                  />
                </EditorField>
                <EditorField
                  label={t("tenant.privacy.policy.diagnosticHours")}
                  immediateError={policyErrors.unmatchedDiagnosticHours}
                >
                  <input
                    required
                    type="number"
                    min={1}
                    max={24}
                    value={policyForm.unmatchedDiagnosticHours}
                    readOnly={!canManagePolicy}
                    disabled={busy === "policy"}
                    onChange={(event) =>
                      updatePolicy(
                        "unmatchedDiagnosticHours",
                        event.target.value,
                      )
                    }
                  />
                </EditorField>
                <EditorField
                  label={t("tenant.team.invite.expiry")}
                  immediateError={policyErrors.privacyRequestDueDays}
                >
                  <input required type="number" min={1} max={90} value={policyForm.privacyRequestDueDays}
                    readOnly={!canManagePolicy} disabled={busy === "policy"}
                    onChange={(event) => updatePolicy("privacyRequestDueDays", event.target.value)} />
                </EditorField>
                <label>
                  {t("tenant.privacy.policy.lifecycle")}
                  <select
                    value={policyForm.state}
                    disabled={!canManagePolicy || busy === "policy"}
                    onChange={(event) =>
                      updatePolicy(
                        "state",
                        event.target.value as PrivacyPolicyForm["state"],
                      )
                    }
                  >
                    <option value="ACTIVE">
                      {t("tenant.privacy.value.active")}
                    </option>
                    <option value="PAUSED">
                      {t("tenant.privacy.value.paused")}
                    </option>
                  </select>
                </label>
              </div>
              <SwitchRow
                label={t("tenant.privacy.policy.includeOpen")}
                on={policyForm.includeOpenCases}
                disabled={!canManagePolicy || busy === "policy"}
                toggle={() =>
                  updatePolicy("includeOpenCases", !policyForm.includeOpenCases)
                }
              />
              {dirty ? (
                <div className={styles.save}>
                  <Button
                    disabled={busy === "policy"}
                    onClick={() => {
                      if (busy === "policy") return;
                      setPolicyForm(savedPolicyForm);
                      setError(null);
                    }}
                  >
                    {t("tenant.privacy.action.discard")}
                  </Button>
                  <Button
                    variant="primary"
                    loading={busy === "policy"}
                    disabled={!canManagePolicy || busy !== null}
                    onClick={() => void savePolicy()}
                  >
                    {t("tenant.privacy.action.savePolicy")}
                  </Button>
                </div>
              ) : null}
              <GroupHistoryDefaults
                key="edit"
                editable={canManagePolicy}
                mutationHeaders={mutationHeaders}
              />
            </>
          ) : (
            <>
              <dl className={styles.facts}>
                <Fact label={t("tenant.privacy.policy.resolvedRetention")}>
                  {formatRetention(policy.resolved_case_days, locale)}
                </Fact>
                <Fact label={t("tenant.privacy.policy.mediaRetention")}>
                  {formatRetention(policy.media_days, locale)}
                </Fact>
                <GroupHistoryDefaults
                  key="read"
                  editable={false}
                  mutationHeaders={mutationHeaders}
                />
              </dl>
              <details className={styles.more}>
                <summary>{t("security.privacy.more")}</summary>
                <dl className={styles.facts}>
                  <Fact label={t("tenant.privacy.policy.exportLifetime")}>
                    {formatHours(policy.export_ttl_hours, locale)}
                  </Fact>
                  <Fact label={t("tenant.privacy.policy.unmatchedDiagnostics")}>
                    {formatHours(policy.unmatched_diagnostic_hours, locale)}
                  </Fact>
                  <Fact label={t("tenant.privacy.policy.includeOpen")}>
                    {t(
                      policy.include_open_cases
                        ? "security.privacy.yes"
                        : "security.privacy.no",
                    )}
                  </Fact>
                  <Fact label={t("security.privacy.nextCleanup")}>
                    {policy.state === "ACTIVE" ? (
                      <RelativeTime value={policy.next_sweep_at} />
                    ) : (
                      t("tenant.privacy.value.paused")
                    )}
                  </Fact>
                </dl>
              </details>
            </>
          )}
        </Card>
        {canExport || canDelete || role === "tenant_owner" || role === "tenant_admin" ? (
          <Card
            aria-labelledby="privacy-customer-title"
            className={styles.card}
          >
            <SectionHead
              id="privacy-customer-title"
              title={t("security.privacy.customerRequests")}
            />
            <div className={styles.stack}>
              {canExport ? (
                <Button
                  onClick={() => openDialog(() => setRequestType("EXPORT"))}
                >
                  {t("tenant.privacy.action.requestExport")}
                </Button>
              ) : null}
              {canDelete ? (
                <Button
                  className={styles.danger}
                  onClick={() => openDialog(() => setRequestType("DELETE"))}
                >
                  {t("tenant.privacy.action.requestDeletion")}
                </Button>
              ) : null}
              {role === "tenant_owner" || role === "tenant_admin" ? (
                <Button onClick={() => openDialog(() => setRequestType("CORRECTION"))}>
                  {t("people.roles.may.privacy:correction")}
                </Button>
              ) : null}
            </div>
          </Card>
        ) : null}
      </div>
      <Card aria-labelledby="privacy-requests-title" className={styles.card}>
        <SectionHead
          id="privacy-requests-title"
          title={t("tenant.privacy.requests.title")}
        />
        {requests.length ? (
          <ul className={styles.list}>
            {requests.slice(0, requestsShown).map((request) => (
              <PrivacyRequestRow
                key={request.id}
                request={request}
                locale={locale}
                busy={busy}
                canExport={canExport}
                canDelete={canDelete}
                targetLabel={target(request.scope_type, request.scope_value)}
                kindLabel={targetKind(request.scope_type, request.scope_value)}
                onOpen={openRequest}
                onDownload={prepareDownload}
                onRetry={askRetry}
              />
            ))}
            {moreRequests ? (
              <li ref={bindRequestsEnd} aria-hidden="true" />
            ) : null}
          </ul>
        ) : (
          <p className={styles.empty}>
            {t("tenant.privacy.requests.emptyTitle")}
          </p>
        )}
        <ListPagingControl
          {...requestsPage}
          onLoad={() => void requestsPage.loadMore(beforeMore, accessDenied)}
        />
      </Card>
      <Card aria-labelledby="privacy-holds-title" className={styles.card}>
        <SectionHead
          id="privacy-holds-title"
          title={t("tenant.privacy.holds.title")}
          action={
            canManageHolds ? (
              <Button
                className={styles.add}
                onClick={() => openDialog(() => setHoldOpen(true))}
              >
                <MarketingIcon name="plus" />
                {t("tenant.privacy.action.createHold")}
              </Button>
            ) : undefined
          }
        />
        {holds.length ? (
          <ul className={styles.list}>
            {holds.slice(0, holdsShown).map((hold) => (
              <PrivacyHoldRow
                key={hold.id}
                hold={hold}
                locale={locale}
                canManageHolds={canManageHolds}
                targetLabel={target(hold.scope_type, hold.scope_value)}
                kindLabel={targetKind(hold.scope_type, hold.scope_value)}
                onRelease={askRelease}
              />
            ))}
            {moreHolds ? <li ref={bindHoldsEnd} aria-hidden="true" /> : null}
          </ul>
        ) : (
          <p className={styles.empty}>{t("tenant.privacy.holds.emptyTitle")}</p>
        )}
        <ListPagingControl
          {...holdsPage}
          onLoad={() => void holdsPage.loadMore(beforeMore, accessDenied)}
        />
      </Card>
      {holdOpen ? (
        <PrivacyHoldDialog
          recoveryScope={recoveryScope}
          recovered={() => {
            privacyLoadFence.current.invalidate();
            setHoldOpen(false);
            setRequestType(null);
            setNotice(t("tenant.privacy.recovery.confirmed"));
            void load(true);
          }}
          beforeSubmit={() => {
            privacyLoadFence.current.invalidate();
            setLoading(false);
          }}
          mutationHeaders={mutationHeaders}
          close={() => setHoldOpen(false)}
          complete={async (hold) => {
            privacyLoadFence.current.invalidate();
            setLoading(false);
            setHolds((current) => [hold, ...current]);
            setHoldOpen(false);
            setNotice(t("tenant.privacy.notice.holdCreated"));
          }}
        />
      ) : null}
      {requestType ? (
        <PrivacyRequestDialog
          recoveryScope={recoveryScope}
          recovered={() => {
            privacyLoadFence.current.invalidate();
            setHoldOpen(false);
            setRequestType(null);
            setNotice(t("tenant.privacy.recovery.confirmed"));
            void load(true);
          }}
          beforeSubmit={() => {
            privacyLoadFence.current.invalidate();
            setLoading(false);
          }}
          key={requestType}
          requestType={requestType}
          mutationHeaders={mutationHeaders}
          close={() => setRequestType(null)}
          complete={async (request) => {
            privacyLoadFence.current.invalidate();
            setLoading(false);
            setRequests((current) => [request, ...current]);
            setRequestType(null);
            setNotice(t(privacyRequestMessages[requestType].submitted));
          }}
        />
      ) : null}
      {releaseHold ? (
        <ModalDialog
          close={() => setReleaseHold(null)}
          className="modal-backdrop"
          aria-labelledby="release-hold-title"
        >
          <div className="modal privacy-confirm-dialog">
            <div className="modal-head">
              <div>
                <h2 id="release-hold-title">
                  {t("tenant.privacy.release.title")}
                </h2>
              </div>
              <button
                aria-label={t("tenant.privacy.release.cancelAria")}
                onClick={() => setReleaseHold(null)}
              >
                ×
              </button>
            </div>
            <div className="privacy-confirm-facts">
              <span>
                <small>{t("tenant.privacy.table.scope")}</small>
                <b>
                  {scopeNames[releaseHold.scope_type] ??
                    t("tenant.privacy.common.unavailable")}
                </b>
              </span>
              <span>
                <small>{t("tenant.privacy.release.value")}</small>
                <b
                  className={
                    privacyScopeRestricted(
                      releaseHold.scope_type,
                      releaseHold.scope_value,
                    )
                      ? undefined
                      : "mono"
                  }
                >
                  <bdi>
                    {privacyScopeReadback(
                      releaseHold.scope_type,
                      releaseHold.scope_value,
                      t,
                    )}
                  </bdi>
                </b>
              </span>
            </div>
            <div className="privacy-danger-note">
              <span aria-hidden="true">!</span>
              <p>
                <b>{t("tenant.privacy.release.confirmOwner")}</b>
                <small>{t("tenant.privacy.release.confirmOwnerBody")}</small>
              </p>
            </div>
            <div className="modal-actions">
              <button
                className="button secondary"
                onClick={() => setReleaseHold(null)}
              >
                {t("tenant.privacy.action.keepHold")}
              </button>
              <button
                className="button connection-detail-danger-button"
                disabled={busy !== null && busy !== `hold:${releaseHold.id}`}
                {...busyButton(busy === `hold:${releaseHold.id}`)}
                onClick={() => void release()}
              >
                {busy === `hold:${releaseHold.id}`
                  ? t("tenant.privacy.action.releasing")
                  : t("tenant.privacy.action.releaseHold")}
              </button>
            </div>
          </div>
        </ModalDialog>
      ) : null}
      {retryRequest ? (
        <PrivacyRetryDialog
          request={retryRequest}
          blocked={busy !== null}
          busy={busy === `retry:${retryRequest.id}`}
          close={() => setRetryRequest(null)}
          retry={retry}
        />
      ) : null}
      {detailId ? (
        <PrivacyRequestDetail
          key={JSON.stringify([recoveryScope, role, detailId])}
          id={detailId}
          canExtend={isTenantRole(role) && can(role, "privacy:correction")}
          mutationHeaders={mutationHeaders}
          accessDenied={accessDenied}
          refreshList={() => void load(true)}
          close={() => setDetailId(null)}
        />
      ) : null}
    </div>
  );
}

type PrivacySubmissionKind = PrivacyRequestType | "HOLD";

const PrivacyRequestRow = memo(function PrivacyRequestRow({
  request,
  locale,
  busy,
  canExport,
  canDelete,
  targetLabel,
  kindLabel,
  onOpen,
  onDownload,
  onRetry,
}: {
  request: PrivacyRequest;
  locale: "en" | "ar";
  busy: string | null;
  canExport: boolean;
  canDelete: boolean;
  targetLabel: string;
  kindLabel: string | null;
  onOpen: (request: PrivacyRequest) => void;
  onDownload: (request: PrivacyRequest) => void;
  onRetry: (request: PrivacyRequest) => void;
}) {
  const { t } = useI18n();
  const failed = [
    "FAILED_RETRYABLE",
    "FAILED_TERMINAL",
    "BLOCKED_LEGAL_HOLD",
  ].includes(request.state);
  const isExport = request.request_type === "EXPORT";
  const isCorrection = request.request_type === "CORRECTION";
  return (
    <li>
      <Row
        lead={<IconTile icon={isExport || isCorrection ? "file" : "trash"} />}
        title={
          <>
            {t(
              isExport
                ? "security.privacy.exportFor"
                : isCorrection ? "people.roles.may.privacy:correction" : "security.privacy.deleteFor",
            )}{" "}
            <bdi className="privacy-readback">{targetLabel}</bdi>
          </>
        }
        onOpen={() => onOpen(request)}
        detail={
          <>
            {kindLabel ? <>{kindLabel} · </> : null}
            {request.overdue ? <>{t("billing.invoiceState.OVERDUE")} · </> : null}
            {request.export_part ? (
              <>
                {t("tenant.privacy.requests.part", {
                  number: request.export_part,
                })}{" "}
                ·{" "}
              </>
            ) : null}
            {request.artifact_id ? (
              <>
                {formatBytes(request.artifact_byte_size, locale)} ·{" "}
                {t("tenant.privacy.requests.expires")}{" "}
                <RelativeTime value={request.artifact_expires_at} />
              </>
            ) : (
              <RelativeTime value={request.updated_at} pastOnly />
            )}
          </>
        }
        end={
          <>
            <Status value={request.state} />
            {canExport &&
            isExport &&
            request.state === "SUCCEEDED" &&
            request.artifact_expires_at ? (
              <Button
                disabled={busy !== null}
                loading={busy === `download:${request.id}`}
                onClick={() => onDownload(request)}
              >
                {t("tenant.privacy.action.download")}
              </Button>
            ) : null}
            {failed &&
            ((isExport && canExport) ||
              (request.request_type === "DELETE" && canDelete)) ? (
              <Button onClick={() => onRetry(request)}>
                {t("tenant.privacy.action.retry")}
              </Button>
            ) : null}
          </>
        }
      >
        {request.safe_error ? (
          <small className={styles.dangerNote}>
            {t("tenant.errors.privacyReview")}
          </small>
        ) : null}
      </Row>
    </li>
  );
});

const PrivacyHoldRow = memo(function PrivacyHoldRow({
  hold,
  locale,
  canManageHolds,
  targetLabel,
  kindLabel,
  onRelease,
}: {
  hold: PrivacyHold;
  locale: "en" | "ar";
  canManageHolds: boolean;
  targetLabel: string;
  kindLabel: string | null;
  onRelease: (hold: PrivacyHold) => void;
}) {
  const { t } = useI18n();
  return (
    <li>
      <Row
        lead={<IconTile icon="lock" hue="amber" />}
        title={<bdi className="privacy-readback">{targetLabel}</bdi>}
        detail={
          <>
            {kindLabel ? <>{kindLabel} · </> : null}
            <bdi>{hold.reason}</bdi>
            {" · "}
            {hold.expires_at ? (
              <>
                {t("security.privacy.until")}{" "}
                <time dateTime={hold.expires_at}>
                  {exactTime(hold.expires_at, locale, t("tenant.time.invalid"))}
                </time>
              </>
            ) : (
              t("tenant.privacy.holds.noExpiry")
            )}
          </>
        }
        end={
          canManageHolds && hold.state === "ACTIVE" ? (
            <Button onClick={() => onRelease(hold)}>
              {t("tenant.privacy.action.release")}
            </Button>
          ) : (
            <Status value={hold.state} />
          )
        }
      />
    </li>
  );
});
type PrivacyPendingSubmission = {
  operationId: string;
  kind: PrivacySubmissionKind;
};

function privacyFriendlyScopeValue(scopeType: string, value: string) {
  return scopeType === "ZAMMAD_TICKET"
    ? value.trim().replace(/^#/u, "")
    : value.trim();
}

function parsePrivacyPendingSubmission(raw: string): PrivacyPendingSubmission {
  if (raw.length > 256) throw new Error("Invalid pending submission");
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid pending submission");
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).sort().join(",") !== "kind,operationId" ||
    typeof row.operationId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      row.operationId,
    ) ||
    (row.kind !== "EXPORT" &&
      row.kind !== "DELETE" &&
      row.kind !== "CORRECTION" &&
      row.kind !== "HOLD")
  )
    throw new Error("Invalid pending submission");
  return {
    operationId: row.operationId,
    kind: row.kind,
  };
}

function parsePrivacyMutationAcknowledgement(
  value: unknown,
  kind: PrivacySubmissionKind,
  scopeType: string,
) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Unconfirmed submission");
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      row.id,
    ) ||
    typeof row.state !== "string" ||
    !(
      kind === "HOLD"
        ? ["ACTIVE"]
        : [
            "QUEUED",
            "RUNNING",
            "SUCCEEDED",
            "FAILED_RETRYABLE",
            "FAILED_TERMINAL",
            "BLOCKED_LEGAL_HOLD",
          ]
    ).includes(row.state) ||
    (row.request_type !== undefined && row.request_type !== kind) ||
    (row.kind !== undefined && row.kind !== kind) ||
    (row.scope_type !== undefined && row.scope_type !== scopeType)
  )
    throw new Error("Unconfirmed submission");
  return { id: row.id, state: row.state };
}

function parsePrivacySubmissionReceipt(
  value: unknown,
):
  | { state: "APPLIED"; id: string }
  | { state: "UNKNOWN" }
  | { state: "NOT_APPLIED"; terminal: true; effect: "NONE" } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid receipt");
  const row = value as Record<string, unknown>;
  if (
    row.state === "APPLIED" &&
    typeof row.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      row.id,
    )
  )
    return { state: "APPLIED", id: row.id };
  if (row.state === "UNKNOWN") return { state: "UNKNOWN" };
  if (
    row.state === "NOT_APPLIED" &&
    row.terminal === true &&
    row.effect === "NONE"
  )
    return { state: "NOT_APPLIED", terminal: true, effect: "NONE" };
  throw new Error("Invalid receipt");
}

function usePrivacySubmissionRecovery(
  recoveryScope: string,
  kind: PrivacySubmissionKind,
  mutationHeaders: Record<string, string>,
  recovered: () => void,
) {
  const { t } = useI18n();
  const key = `wasalx:privacy-submission:v1:${recoveryScope}`;
  const [ready, setReady] = useState(false),
    [pending, setPending] = useState<PrivacyPendingSubmission | null>(null);
  const [checking, setChecking] = useState(false),
    [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState<string | null>(null);
  const state = useRef({
    mounted: false,
    key,
    pending: null as PrivacyPendingSubmission | null,
    ready: false,
    checking: false,
  });
  const requests = useRef(createReplaceableRequestController());
  useLayoutEffect(() => {
    const current = state.current,
      controller = requests.current;
    current.mounted = true;
    current.key = key;
    current.ready = false;
    const timer = window.setTimeout(() => {
      try {
        const raw = sessionStorage.getItem(key);
        const value = raw === null ? null : parsePrivacyPendingSubmission(raw);
        current.pending = value;
        current.ready = true;
        setPending(value);
        setReady(true);
      } catch {
        setError(t("tenant.privacy.recovery.storage"));
      }
    }, 0);
    return () => {
      current.mounted = false;
      current.ready = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [key, t]);
  const start = () => {
    if (
      !state.current.mounted ||
      !state.current.ready ||
      state.current.pending ||
      state.current.checking
    )
      return null;
    try {
      const existing = sessionStorage.getItem(key);
      if (existing !== null) {
        const value = parsePrivacyPendingSubmission(existing);
        state.current.pending = value;
        setPending(value);
        return null;
      }
      const intent = { operationId: crypto.randomUUID(), kind };
      sessionStorage.setItem(key, JSON.stringify(intent));
      state.current.pending = intent;
      setPending(intent);
      setNotice(null);
      return intent;
    } catch {
      state.current.ready = false;
      setReady(false);
      setError(t("tenant.privacy.recovery.storage"));
      return null;
    }
  };
  const finish = (intent: PrivacyPendingSubmission) => {
    if (
      !state.current.mounted ||
      state.current.key !== key ||
      state.current.pending?.operationId !== intent.operationId
    )
      return false;
    try {
      const raw = sessionStorage.getItem(key);
      if (
        raw === null ||
        parsePrivacyPendingSubmission(raw).operationId !== intent.operationId
      )
        throw new Error("Changed pending submission");
      sessionStorage.removeItem(key);
      state.current.pending = null;
      setPending(null);
      return true;
    } catch {
      state.current.ready = false;
      setReady(false);
      setError(t("tenant.privacy.recovery.storage"));
      return false;
    }
  };
  const reconcile = async (cancel: boolean) => {
    const intent = state.current.pending;
    if (!intent || !state.current.ready || state.current.checking) return;
    state.current.checking = true;
    setChecking(true);
    setError(null);
    setNotice(null);
    const controller = requests.current.begin();
    const current = () =>
      state.current.mounted &&
      state.current.key === key &&
      !controller.signal.aborted &&
      state.current.pending?.operationId === intent.operationId;
    try {
      const response = await fetch("/api/privacy/receipt", {
        method: "POST",
        headers: mutationHeaders,
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify({
          ...intent,
          action: cancel ? "CANCEL_IF_UNADMITTED" : "LOOKUP",
        }),
      });
      if (!current()) return;
      if (!response.ok) {
        const message = await apiError(response);
        if (current()) setError(message);
        return;
      }
      const receipt = parsePrivacySubmissionReceipt(await response.json());
      if (!current()) return;
      if (receipt.state === "APPLIED") {
        if (finish(intent)) recovered();
      } else if (receipt.state === "NOT_APPLIED") {
        if (finish(intent)) setNotice(t("tenant.privacy.recovery.cancelled"));
      } else setError(t("tenant.privacy.recovery.unknown"));
    } catch {
      if (current()) setError(t("tenant.privacy.recovery.unknown"));
    } finally {
      if (state.current.mounted && state.current.key === key) {
        state.current.checking = false;
        setChecking(false);
      }
    }
  };
  return {
    ready: ready && !pending && !checking,
    pending,
    checking,
    error,
    notice,
    start,
    finish,
    reconcile,
  };
}

function PrivacySubmissionRecovery({
  recovery,
  saving,
}: {
  recovery: ReturnType<typeof usePrivacySubmissionRecovery>;
  saving: boolean;
}) {
  const { t } = useI18n();
  const [action, setAction] = useState<"check" | "cancel">("check");
  const noticeElement = useRef<HTMLParagraphElement>(null);
  // A confirmed cancellation removes both buttons.
  useLayoutEffect(() => {
    if (recovery.notice) focusResult(noticeElement.current);
  }, [recovery.notice]);
  const run = (next: typeof action) => {
    setAction(next);
    void recovery.reconcile(next === "cancel");
  };
  const button = (name: typeof action) => ({
    disabled: saving || (recovery.checking && action !== name),
    onClick: () => run(name),
    ...busyButton(recovery.checking && action === name),
  });
  if (!recovery.pending && !recovery.error && !recovery.notice) return null;
  return (
    <div className="privacy-dialog-wide">
      {recovery.pending ? (
        <div className="settings-feedback" role="status">
          <p>
            {t("tenant.privacy.recovery.unknown")}
            <br />
            <small>{t("tenant.privacy.recovery.help")}</small>
          </p>
          <button
            type="button"
            className="button small secondary"
            {...button("check")}
          >
            {t("tenant.privacy.recovery.check")}
          </button>
          <button
            type="button"
            className="button small secondary"
            {...button("cancel")}
          >
            {t("tenant.privacy.recovery.cancel")}
          </button>
        </div>
      ) : null}
      {recovery.notice ? (
        <p ref={noticeElement} role="status" tabIndex={-1}>
          {recovery.notice}
        </p>
      ) : null}
      {recovery.error ? (
        <div className="settings-feedback error" role="alert">
          <p>{recovery.error}</p>
          {requiresPrivilegedReauthentication(recovery.error) ? (
            <a
              className="button small secondary"
              href={privilegedStepUpHref("/app?view=settings&tab=privacy")}
            >
              {t("tenant.privacy.action.reauthenticate")}
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type PrivacyTargetSelection = {
  scope_type: string;
  display: string;
  selection_sha256: string;
};

function parsePrivacyTargetSelection(
  value: unknown,
  scopeType: string,
): PrivacyTargetSelection {
  if (scopeType !== "ZAMMAD_TICKET" && scopeType !== "ZAMMAD_USER")
    throw new Error("Invalid target readback");
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid target readback");
  const row = value as Record<string, unknown>;
  if (
    row.scope_type !== scopeType ||
    typeof row.display !== "string" ||
    !row.display.trim() ||
    row.display.length > 1000 ||
    typeof row.selection_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(row.selection_sha256)
  )
    throw new Error("Invalid target readback");
  return {
    scope_type: scopeType,
    display: row.display,
    selection_sha256: row.selection_sha256,
  };
}

// A restricted scope shows translated text, so only a shown value uses the copyable mono font.
function privacyScopeRestricted(scopeType: string, value: string | null) {
  return (
    value === null ||
    scopeType === "ZAMMAD_USER" ||
    (scopeType === "ZAMMAD_TICKET" && !/^#[0-9]{1,32}$/u.test(value))
  );
}
function privacyScopeReadback(
  scopeType: string,
  value: string | null,
  t: TenantTranslator,
) {
  return value === null || privacyScopeRestricted(scopeType, value)
    ? t("tenant.privacy.common.restricted")
    : value;
}

function usePrivacyTargetSelection(
  scopeType: string,
  scopeValue: string,
  mode: string,
  mutationHeaders: Record<string, string>,
) {
  const { t } = useI18n();
  const context = JSON.stringify([scopeType, scopeValue, mode]);
  const [snapshot, setSnapshot] = useState<{
    context: string;
    value: PrivacyTargetSelection;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requests = useRef(createReplaceableRequestController());
  const fence = useRef(createLatestRequestFence());
  const current = useRef({ context, mounted: false });
  useLayoutEffect(() => {
    const state = current.current,
      pending = requests.current,
      generation = fence.current;
    state.context = context;
    state.mounted = true;
    return () => {
      state.mounted = false;
      pending.abort();
      generation.invalidate();
    };
  }, [context]);
  const native = scopeType === "ZAMMAD_TICKET" || scopeType === "ZAMMAD_USER";
  const selection = snapshot?.context === context ? snapshot.value : null;
  const isActive = () =>
    current.current.mounted && current.current.context === context;
  const clear = () => {
    requests.current.abort();
    fence.current.invalidate();
    setSnapshot(null);
    setLoading(false);
    setError(null);
  };
  const begin = () => {
    const execution = fence.current.begin(),
      controller = requests.current.begin();
    return {
      signal: controller.signal,
      isCurrent: () =>
        isActive() &&
        fence.current.isCurrent(execution) &&
        !controller.signal.aborted,
    };
  };
  const canLookup =
    scopeType === "ZAMMAD_TICKET"
      ? /^#?[0-9]{1,32}$/u.test(scopeValue.trim())
      : scopeType === "ZAMMAD_USER" &&
        scopeValue.trim().length <= 320 &&
        /^[^\s@]+@[^\s@]+$/u.test(scopeValue.trim());
  const lookup = async () => {
    if (!canLookup) return;
    const execution = begin();
    let message = t("tenant.privacy.target.failed");
    setSnapshot(null);
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/privacy/target", {
        method: "POST",
        cache: "no-store",
        headers: mutationHeaders,
        signal: execution.signal,
        body: JSON.stringify({
          scopeType,
          scopeValue: privacyFriendlyScopeValue(scopeType, scopeValue),
        }),
      });
      if (!execution.isCurrent()) return;
      if (!response.ok) {
        message =
          response.status === 409
            ? t("tenant.privacy.target.stale")
            : response.status === 404
              ? t("tenant.privacy.target.notFound")
              : await apiError(response);
        throw new Error("Lookup rejected");
      }
      const value = parsePrivacyTargetSelection(
        await response.json(),
        scopeType,
      );
      if (execution.isCurrent()) setSnapshot({ context, value });
    } catch {
      if (execution.isCurrent()) setError(message);
    } finally {
      if (execution.isCurrent()) setLoading(false);
    }
  };
  // The server re-resolves the friendly input; this fingerprint detects a changed selection and grants no authority.
  return {
    native,
    selection,
    ready: !native || (Boolean(selection) && !loading),
    loading,
    error,
    canLookup,
    lookup,
    clear,
    begin,
    isActive,
  };
}

/** What the target still needs, shown once the button that needs it is pressed. */
function usePrivacyScopeError(
  target: ReturnType<typeof usePrivacyTargetSelection>,
  scopeType: string,
  scopeValue: string,
) {
  const { t } = useI18n();
  const [pressed, setPressed] = useState<{
    button: "check" | "submit";
    scopeType: string;
  } | null>(null);
  const customer = scopeType === "ZAMMAD_USER";
  let error: string | null = null;
  if (scopeType !== "TENANT" && pressed?.scopeType === scopeType) {
    if (!target.native)
      error = scopeValue.trim() ? null : t("automation.fields.enter");
    else if (!target.canLookup)
      error = t(
        customer
          ? "tenant.privacy.target.customerInvalid"
          : "tenant.privacy.target.caseInvalid",
      );
    else if (pressed.button === "submit" && !target.ready && !target.loading)
      error = t(
        customer
          ? "tenant.privacy.target.customerUnchecked"
          : "tenant.privacy.target.caseUnchecked",
      );
  }
  return {
    error,
    press: (button: "check" | "submit") => setPressed({ button, scopeType }),
  };
}

function PrivacyScopeTarget({
  scopeType,
  scopeValue,
  change,
  target,
  scope,
  disabled,
  hold,
}: {
  scopeType: string;
  scopeValue: string;
  change: (value: string) => void;
  target: ReturnType<typeof usePrivacyTargetSelection>;
  scope: ReturnType<typeof usePrivacyScopeError>;
  disabled: boolean;
  hold: boolean;
}) {
  const { t } = useI18n();
  const customer = scopeType === "ZAMMAD_USER";
  const inputId = hold ? "privacy-hold-target" : "privacy-request-target";
  return (
    <>
      <EditorField
        label={t(
          target.native
            ? customer
              ? "tenant.privacy.target.customerEmail"
              : "tenant.privacy.target.caseNumber"
            : "tenant.privacy.common.exactScope",
        )}
        help={t(
          target.native
            ? customer
              ? "tenant.privacy.target.customerHelp"
              : "tenant.privacy.target.caseHelp"
            : hold
              ? "tenant.privacy.holdDialog.scopeHelp"
              : "tenant.privacy.requestDialog.scopeHelp",
        )}
        immediateError={scope.error}
      >
        <input
          id={inputId}
          required
          type={customer ? "email" : "text"}
          dir={target.native ? "ltr" : "auto"}
          inputMode={
            scopeType === "ZAMMAD_TICKET"
              ? "numeric"
              : customer
                ? "email"
                : "text"
          }
          maxLength={customer ? 320 : scopeType === "ZAMMAD_TICKET" ? 33 : 512}
          disabled={disabled}
          value={scopeValue}
          onChange={(event) => change(event.target.value)}
        />
      </EditorField>
      {target.native ? (
        <div className="privacy-dialog-wide">
          <button
            type="button"
            className="button secondary"
            disabled={disabled}
            {...busyButton(target.loading)}
            onClick={() => {
              flushSync(() => scope.press("check"));
              if (!target.canLookup) {
                document.getElementById(inputId)?.focus();
                return;
              }
              change(scopeValue);
              void target.lookup();
            }}
          >
            {t(
              target.loading
                ? "tenant.privacy.target.loading"
                : customer
                  ? "tenant.privacy.target.checkCustomer"
                  : "tenant.privacy.target.checkCase",
            )}
          </button>
          {target.selection ? (
            <div className="settings-feedback success" role="status">
              <p className="privacy-target-readback">
                <b>
                  {t(
                    customer
                      ? "tenant.privacy.target.selectedCustomer"
                      : "tenant.privacy.target.selectedCase",
                  )}
                </b>
                <br />
                <bdi dir="auto">{target.selection.display}</bdi>
                <br />
                <small>{t("tenant.privacy.target.review")}</small>
              </p>
            </div>
          ) : null}
          {target.error ? (
            <div className="settings-feedback error" role="alert">
              <p>{target.error}</p>
              {requiresPrivilegedReauthentication(target.error) ? (
                <a
                  className="button small secondary"
                  href={privilegedStepUpHref("/app?view=settings&tab=privacy")}
                >
                  {t("tenant.privacy.action.reauthenticate")}
                </a>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** A failed submission stays pending, which turns its button off: focus moves to the reason. */
function usePrivacyErrorFocus(error: string | null) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (error) focusResult(element.current);
  }, [error]);
  return element;
}

export function PrivacyHoldDialog({
  mutationHeaders,
  close,
  complete,
  beforeSubmit,
  recoveryScope,
  recovered,
}: {
  recoveryScope: string;
  recovered: () => void;
  mutationHeaders: Record<string, string>;
  beforeSubmit?: () => void;
  close: () => void;
  complete: (hold: PrivacyHold) => Promise<void>;
}) {
  const { locale, t } = useI18n();
  const [scopeType, setScopeType] = useState("TENANT");
  const [scopeValue, setScopeValue] = useState("");
  const [reason, setReason] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [minimumExpiry] = useState(() =>
    new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  const [expiryRejected, setExpiryRejected] = useState(false);
  const expiryField = useRef<HTMLInputElement>(null);
  const errorElement = usePrivacyErrorFocus(error);
  const target = usePrivacyTargetSelection(
    scopeType,
    scopeValue,
    "HOLD",
    mutationHeaders,
  );
  const scope = usePrivacyScopeError(target, scopeType, scopeValue);
  const inFlight = useRef(false);
  const recovery = usePrivacySubmissionRecovery(
    recoveryScope,
    "HOLD",
    mutationHeaders,
    recovered,
  );
  const needsValue = scopeType !== "TENANT";
  const valid =
    recovery.ready &&
    target.ready &&
    (!needsValue || scopeValue.trim().length > 0) &&
    reason.trim().length >= 3;
  const draftDirty =
    !error &&
    !recovery.pending &&
    (scopeType !== "TENANT" ||
      Boolean(scopeValue.trim() || reason.trim() || expiresAt));
  const closeGuard = useDialogCloseGuard(
    close,
    saving,
    draftDirty,
    `${scopeType}:${scopeValue}:${reason}:${expiresAt}`,
  );
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // The browser alone knows that a date is only partly filled in.
    const badExpiry = expiryField.current?.validity.valid === false;
    if (!valid || badExpiry) {
      const form = event.currentTarget;
      flushSync(() => {
        scope.press("submit");
        setRejected(true);
        setExpiryRejected(badExpiry);
      });
      focusFirstInvalidField(form);
      return;
    }
    if (saving || inFlight.current) return;
    const intent = recovery.start();
    if (!intent) return;
    // Enter in a field submits too, and the fields turn off while this runs.
    (event.nativeEvent as SubmitEvent | undefined)?.submitter?.focus();
    beforeSubmit?.();
    const execution = target.begin();
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const expiry = expiresAt
        ? new Date(`${expiresAt}T23:59:59`).toISOString()
        : null;
      const response = await fetch("/api/privacy/holds", {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": intent.operationId },
        signal: execution.signal,
        body: JSON.stringify({
          scopeType,
          scopeValue: needsValue
            ? privacyFriendlyScopeValue(scopeType, scopeValue)
            : undefined,
          selection_sha256: target.selection?.selection_sha256,
          reason: reason.trim(),
          expiresAt: expiry ?? undefined,
        }),
      });
      if (!execution.isCurrent()) return;
      if (!response.ok) {
        const message =
          response.status === 409
            ? t("tenant.privacy.target.stale")
            : await apiError(response);
        if (execution.isCurrent()) {
          if ([401, 403, 409].includes(response.status)) target.clear();
          setError(message);
        }
        return;
      }
      const returned = parsePrivacyMutationAcknowledgement(
        await response.json(),
        "HOLD",
        scopeType,
      );
      if (!execution.isCurrent() || !recovery.finish(intent)) return;
      const timestamp = new Date().toISOString();
      await complete({
        id: returned.id,
        scope_type: scopeType,
        scope_value: target.native
          ? null
          : needsValue
            ? scopeValue.trim()
            : t("tenant.privacy.scope.tenant"),
        scope_sha256: "pending-authoritative-hash",
        reason: reason.trim(),
        state: returned.state,
        expires_at: expiry,
        created_at: timestamp,
        updated_at: timestamp,
      });
    } catch {
      if (execution.isCurrent()) setError(t("tenant.privacy.recovery.unknown"));
    } finally {
      if (target.isActive()) {
        inFlight.current = false;
        setSaving(false);
      }
    }
  };
  return (
    <ModalDialog
      close={closeGuard.requestClose}
      className="modal-backdrop"
      aria-labelledby="create-hold-title"
    >
      <form
        className="modal privacy-dialog"
        data-unsaved={closeGuard.dirty || undefined}
        noValidate
        onSubmit={submit}
      >
        <div className="modal-head">
          <div>
            <h2 id="create-hold-title">
              {t("tenant.privacy.holdDialog.title")}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("tenant.privacy.holdDialog.closeAria")}
            onClick={closeGuard.requestClose}
          >
            ×
          </button>
        </div>
        <DirtyCloseConfirmation guard={closeGuard} />
        {error ? (
          <div
            className="settings-feedback error"
            ref={errorElement}
            role="alert"
            tabIndex={-1}
          >
            <span aria-hidden="true">!</span>
            <p>{error}</p>
            {requiresPrivilegedReauthentication(error) ? (
              <a
                className="button small secondary"
                href={privilegedStepUpHref("/app?view=settings&tab=privacy")}
              >
                {t("tenant.privacy.action.reauthenticate")}
              </a>
            ) : null}
          </div>
        ) : null}
        <div className="privacy-dialog-fields">
          <PrivacySubmissionRecovery recovery={recovery} saving={saving} />
          <label>
            {t("tenant.privacy.holdDialog.protectedScope")}
            <select
              value={scopeType}
              disabled={saving}
              onChange={(event) => {
                target.clear();
                setScopeType(event.target.value);
                setScopeValue("");
                setError(null);
              }}
            >
              <option value="TENANT">{t("tenant.privacy.scope.tenant")}</option>
              <option value="ZAMMAD_TICKET">
                {t("tenant.privacy.scope.case")}
              </option>
              <option value="REFERENCE">
                {t("tenant.privacy.scope.reference")}
              </option>
              <option value="PARTICIPANT">
                {t("tenant.privacy.scope.participant")}
              </option>
              <option value="GROUP_BINDING">
                {t("tenant.privacy.scope.group")}
              </option>
              <option value="WHATSAPP_GROUP">
                {t("tenant.privacy.scope.groupHistory")}
              </option>
              <option value="ZAMMAD_USER">
                {t("tenant.privacy.scope.user")}
              </option>
            </select>
          </label>
          {needsValue ? (
            <PrivacyScopeTarget
              scopeType={scopeType}
              scopeValue={scopeValue}
              target={target}
              scope={scope}
              disabled={saving}
              hold={true}
              change={(value) => {
                target.clear();
                setScopeValue(value);
                setError(null);
              }}
            />
          ) : null}
          <EditorField
            className="privacy-dialog-wide"
            label={t("tenant.privacy.table.reason")}
            help={t("tenant.privacy.common.characterCount", {
              count: formatNumber(reason.length, locale),
              max: formatNumber(500, locale),
            })}
            immediateError={
              rejected && reason.trim().length < 3
                ? t("tenant.privacy.holdDialog.reasonInvalid", {
                    min: formatNumber(3, locale),
                  })
                : null
            }
          >
            <textarea
              id="privacy-hold-reason"
              disabled={saving}
              required
              rows={4}
              maxLength={500}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setError(null);
              }}
              placeholder={t("tenant.privacy.placeholder.holdReason")}
            />
          </EditorField>
          <NativeDateField
            label={t("tenant.privacy.holdDialog.optionalExpiry")}
            disabled={saving}
            type="date"
            min={minimumExpiry}
            value={expiresAt}
            help={t("tenant.privacy.holdDialog.expiryHelp")}
            error={
              expiryRejected
                ? t("tenant.privacy.holdDialog.expiryInvalid", {
                    date: formatNativeDateValue(minimumExpiry, "date", locale),
                  })
                : null
            }
            ref={expiryField}
            onChange={(event) => {
              setExpiresAt(event.target.value);
              setExpiryRejected(false);
              setError(null);
            }}
          />
        </div>
        <div className="modal-actions">
          <button
            type="button"
            className="button secondary"
            onClick={closeGuard.requestClose}
          >
            {t("tenant.privacy.action.cancel")}
          </button>
          <button
            className="button primary"
            disabled={!saving && (!recovery.ready || target.loading)}
            {...busyButton(saving)}
          >
            {saving
              ? t("tenant.privacy.action.creating")
              : t("tenant.privacy.action.createHold")}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function PrivacyRequestDialog({
  requestType,
  mutationHeaders,
  close,
  complete,
  beforeSubmit,
  recoveryScope,
  recovered,
}: {
  requestType: PrivacyRequestType;
  recoveryScope: string;
  recovered: () => void;
  mutationHeaders: Record<string, string>;
  beforeSubmit?: () => void;
  close: () => void;
  complete: (request: PrivacyRequest) => Promise<void>;
}) {
  const { t } = useI18n();
  const [scopeType, setScopeType] = useState("REFERENCE");
  const [scopeValue, setScopeValue] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorElement = usePrivacyErrorFocus(error);
  const target = usePrivacyTargetSelection(
    scopeType,
    scopeValue,
    requestType,
    mutationHeaders,
  );
  const scope = usePrivacyScopeError(target, scopeType, scopeValue);
  const inFlight = useRef(false);
  const recovery = usePrivacySubmissionRecovery(
    recoveryScope,
    requestType,
    mutationHeaders,
    recovered,
  );
  const needsValue = scopeType !== "TENANT";
  const phrase = scopeType === "TENANT" ? "DELETE TENANT DATA" : "DELETE";
  const isDelete = requestType === "DELETE";
  const confirmed = !isDelete || confirmation === phrase;
  const valid =
    recovery.ready &&
    target.ready &&
    (!needsValue || scopeValue.trim().length > 0) &&
    confirmed;
  const draftDirty =
    !error &&
    !recovery.pending &&
    (scopeType !== "REFERENCE" ||
      Boolean(scopeValue.trim() || confirmation.trim()));
  const closeGuard = useDialogCloseGuard(
    close,
    saving,
    draftDirty,
    `${scopeType}:${scopeValue}:${confirmation}`,
  );
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid) {
      const form = event.currentTarget;
      flushSync(() => scope.press("submit"));
      focusFirstInvalidField(form);
      return;
    }
    if (saving || inFlight.current) return;
    const intent = recovery.start();
    if (!intent) return;
    // Enter in a field submits too, and the fields turn off while this runs.
    (event.nativeEvent as SubmitEvent | undefined)?.submitter?.focus();
    beforeSubmit?.();
    const execution = target.begin();
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch("/api/privacy/requests", {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": intent.operationId },
        signal: execution.signal,
        body: JSON.stringify({
          requestType,
          scopeType,
          scopeValue: needsValue
            ? privacyFriendlyScopeValue(scopeType, scopeValue)
            : undefined,
          selection_sha256: target.selection?.selection_sha256,
          confirmation: requestType === "DELETE" ? confirmation : undefined,
        }),
      });
      if (!execution.isCurrent()) return;
      if (!response.ok) {
        // A hold refusal keeps the chosen target: picking it again cannot help.
        const held =
          response.status === 409 &&
          (
            (await response
              .clone()
              .json()
              .catch(() => null)) as { code?: unknown } | null
          )?.code === "LEGAL_HOLD_ACTIVE";
        const message = held
          ? t("tenant.privacy.error.holdBlocksDeletion")
          : response.status === 409
            ? t("tenant.privacy.target.stale")
            : await apiError(response);
        if (execution.isCurrent()) {
          if (!held && [401, 403, 409].includes(response.status))
            target.clear();
          setError(message);
        }
        return;
      }
      const returned = parsePrivacyMutationAcknowledgement(
        await response.json(),
        requestType,
        scopeType,
      );
      if (!execution.isCurrent() || !recovery.finish(intent)) return;
      const timestamp = new Date().toISOString();
      await complete({
        id: returned.id,
        request_type: requestType,
        scope_type: scopeType,
        scope_value: target.native
          ? null
          : needsValue
            ? scopeValue.trim()
            : t("tenant.privacy.scope.tenant"),
        scope_sha256: "pending-authoritative-hash",
        disposition:
          requestType === "EXPORT"
            ? "EXPORT_ONLY"
            : requestType === "CORRECTION"
              ? "CORRECTION"
              : scopeType === "ZAMMAD_USER"
                ? "ZAMMAD_USER_DATA_PRIVACY"
                : "DELETE_TICKETS",
        state: returned.state,
        error_code: null,
        safe_error: null,
        completed_at: null,
        created_at: timestamp,
        updated_at: timestamp,
        artifact_id: null,
        artifact_byte_size: null,
        artifact_expires_at: null,
      });
    } catch {
      if (execution.isCurrent()) setError(t("tenant.privacy.recovery.unknown"));
    } finally {
      if (target.isActive()) {
        inFlight.current = false;
        setSaving(false);
      }
    }
  };
  const isExport = requestType === "EXPORT";
  const messages = privacyRequestMessages[requestType];
  return (
    <ModalDialog
      close={closeGuard.requestClose}
      className="modal-backdrop"
      aria-labelledby="privacy-request-title"
    >
      <form
        className={`modal privacy-dialog ${isDelete ? "privacy-delete-dialog" : ""}`}
        data-unsaved={closeGuard.dirty || undefined}
        noValidate
        onSubmit={submit}
      >
        <div className="modal-head">
          <div>
            <h2 id="privacy-request-title">
              {t(messages.title)}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("tenant.privacy.requestDialog.closeAria")}
            onClick={closeGuard.requestClose}
          >
            ×
          </button>
        </div>
        <DirtyCloseConfirmation guard={closeGuard} />
        {error ? (
          <div
            className="settings-feedback error"
            ref={errorElement}
            role="alert"
            tabIndex={-1}
          >
            <span aria-hidden="true">!</span>
            <p>{error}</p>
            {requiresPrivilegedReauthentication(error) ? (
              <a
                className="button small secondary"
                href={privilegedStepUpHref("/app?view=settings&tab=privacy")}
              >
                {t("tenant.privacy.action.reauthenticate")}
              </a>
            ) : null}
          </div>
        ) : null}
        <div className="privacy-dialog-fields">
          <PrivacySubmissionRecovery recovery={recovery} saving={saving} />
          <label>
            {t("tenant.privacy.table.scope")}
            <select
              value={scopeType}
              disabled={saving}
              onChange={(event) => {
                target.clear();
                setScopeType(event.target.value);
                setScopeValue("");
                setError(null);
                setConfirmation("");
              }}
            >
              <option value="TENANT">{t("tenant.privacy.scope.tenant")}</option>
              <option value="ZAMMAD_TICKET">
                {t("tenant.privacy.scope.case")}
              </option>
              <option value="REFERENCE">
                {t("tenant.privacy.scope.reference")}
              </option>
              <option value="PARTICIPANT">
                {t("tenant.privacy.scope.participant")}
              </option>
              <option value="ZAMMAD_USER">
                {t("tenant.privacy.scope.user")}
              </option>
            </select>
          </label>
          {needsValue ? (
            <PrivacyScopeTarget
              scopeType={scopeType}
              scopeValue={scopeValue}
              target={target}
              scope={scope}
              disabled={saving}
              hold={false}
              change={(value) => {
                target.clear();
                setScopeValue(value);
                setError(null);
                setConfirmation("");
              }}
            />
          ) : null}
        </div>
        {isExport ? (
          <div className="privacy-export-contract">
            <span aria-hidden="true">
              <MarketingIcon name="shield" />
            </span>
            <p>
              <b>{t("tenant.privacy.requestDialog.exportLimits")}</b>
              <small>
                {t("tenant.privacy.requestDialog.exportLimitsBody")}
              </small>
            </p>
          </div>
        ) : isDelete ? (
          <>
            <div className="privacy-danger-note">
              <span aria-hidden="true">!</span>
              <p>
                <b>{t("tenant.privacy.requestDialog.irreversible")}</b>
                <small>
                  {t("tenant.privacy.requestDialog.irreversibleBody")}
                </small>
              </p>
            </div>
            <label className="privacy-confirm-input">
              <span id="privacy-request-instruction">
                {t("tenant.privacy.requestDialog.typeToConfirm")}{" "}
                <code dir="ltr">
                  <bdi>{phrase}</bdi>
                </code>
              </span>
              <input
                dir="ltr"
                aria-describedby="privacy-request-instruction"
                disabled={saving}
                aria-label={t("tenant.privacy.requestDialog.confirmationAria", {
                  phrase,
                })}
                autoComplete="off"
                value={confirmation}
                onChange={(event) => {
                  setConfirmation(event.target.value);
                  setError(null);
                }}
                spellCheck={false}
              />
            </label>
          </>
        ) : null}
        <div className="modal-actions">
          <button
            type="button"
            className="button secondary"
            onClick={closeGuard.requestClose}
          >
            {t("tenant.privacy.action.cancel")}
          </button>
          <button
            className={
              isDelete
                ? "button connection-detail-danger-button"
                : "button primary"
            }
            disabled={!saving && (!recovery.ready || target.loading || !confirmed)}
            {...busyButton(saving)}
          >
            {saving
              ? t("tenant.privacy.action.submitting")
              : t(messages.submit)}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

function PrivacyRetryDialog({
  request,
  blocked,
  busy,
  close,
  retry,
}: {
  request: PrivacyRequest;
  /** Another privacy action runs. */
  blocked: boolean;
  busy: boolean;
  close: () => void;
  retry: (
    confirmation: string | undefined,
    idempotencyKey: string,
  ) => Promise<void>;
}) {
  const { t } = useI18n();
  const [confirmation, setConfirmation] = useState("");
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const isDelete = request.request_type === "DELETE";
  const phrase =
    request.scope_type === "TENANT" ? "DELETE TENANT DATA" : "DELETE";
  return (
    <ModalDialog
      close={close}
      className="modal-backdrop"
      aria-labelledby="privacy-retry-title"
    >
      <div className="modal privacy-confirm-dialog">
        <div className="modal-head">
          <div>
            <h2 id="privacy-retry-title">
              {t(
                isDelete
                  ? "tenant.privacy.retry.deleteTitle"
                  : "tenant.privacy.retry.exportTitle",
              )}
            </h2>
          </div>
          <button
            aria-label={t("tenant.privacy.retry.cancelAria")}
            onClick={close}
          >
            ×
          </button>
        </div>
        {request.safe_error ? (
          <div className="settings-feedback error">
            <span aria-hidden="true">!</span>
            <p>{t("tenant.errors.privacyReview")}</p>
          </div>
        ) : null}
        {isDelete ? (
          <>
            <div className="privacy-danger-note">
              <span aria-hidden="true">!</span>
              <p>
                <b>{t("tenant.privacy.retry.authRequired")}</b>
                <small>{t("tenant.privacy.retry.authRequiredBody")}</small>
              </p>
            </div>
            <label className="privacy-confirm-input">
              <span id="privacy-retry-instruction">
                {t("tenant.privacy.requestDialog.typeToConfirm")}{" "}
                <code dir="ltr">
                  <bdi>{phrase}</bdi>
                </code>
              </span>
              <input
                dir="ltr"
                aria-describedby="privacy-retry-instruction"
                aria-label={t("tenant.privacy.requestDialog.confirmationAria", {
                  phrase,
                })}
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </>
        ) : (
          <div className="privacy-export-contract">
            <span aria-hidden="true">↻</span>
            <p>
              <b>{t("tenant.privacy.retry.safeExport")}</b>
              <small>{t("tenant.privacy.retry.safeExportBody")}</small>
            </p>
          </div>
        )}
        <div className="modal-actions">
          <button className="button secondary" onClick={close}>
            {t("tenant.privacy.action.cancel")}
          </button>
          <button
            className={
              isDelete
                ? "button connection-detail-danger-button"
                : "button primary"
            }
            disabled={
              !busy && (blocked || (isDelete && confirmation !== phrase))
            }
            {...busyButton(busy)}
            onClick={() =>
              void retry(isDelete ? confirmation : undefined, idempotencyKey)
            }
          >
            {busy
              ? t("tenant.privacy.action.scheduling")
              : t("tenant.privacy.action.retryRequest")}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}

/** Received, in progress, done: only the times the server recorded. */
function RequestProgress({ detail }: { detail: PrivacyRequest }) {
  const { locale, t } = useI18n();
  const when = (value: string | null) =>
    value ? exactTime(value, locale, t("tenant.time.invalid")) : null;
  const done = detail.state === "SUCCEEDED";
  const working = ["QUEUED", "RUNNING"].includes(detail.state);
  const messages = privacyRequestMessages[detail.request_type];
  const steps = [
    {
      key: "received",
      state: "done",
      label: t("security.privacy.step.received"),
      time: when(detail.created_at),
    },
    {
      key: "working",
      state: done ? "done" : working ? "now" : "stopped",
      label: t(
        done || working
          ? messages?.working ?? "tenant.privacy.common.unavailable"
          : "security.privacy.step.stopped",
      ),
      time: null,
    },
    {
      key: "finished",
      state: done ? "done" : "next",
      label: t(messages?.finished ?? "tenant.privacy.common.unavailable"),
      time: done ? when(detail.completed_at) : null,
    },
  ];
  return (
    <ol className={styles.steps}>
      {steps.map((step) => (
        <li
          key={step.key}
          data-state={step.state}
          aria-current={
            step.state === "now" || step.state === "stopped"
              ? "step"
              : undefined
          }
        >
          <span>{step.label}</span>
          {step.time ? <time>{step.time}</time> : null}
        </li>
      ))}
    </ol>
  );
}

function PrivacyRequestDetail({
  id,
  canExtend,
  mutationHeaders,
  accessDenied,
  refreshList,
  close,
}: {
  id: string;
  canExtend: boolean;
  mutationHeaders: Record<string, string>;
  accessDenied: (cause: unknown) => void;
  refreshList: () => void;
  close: () => void;
}) {
  const { locale, t } = useI18n();
  const deadline = deadlineMessages[locale];
  const [detail, setDetail] = useState<PrivacyRequest | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [extending, setExtending] = useState(false);
  const [saved, setSaved] = useState<boolean | null>(null);
  const maxDays = canExtend && detail?.due_at && Number.isFinite(Date.parse(detail.due_at))
    ? privacyExtensionDaysAvailable(detail.state, detail.due_days)
    : 0;
  const loadFence = useRef(createLatestRequestFence());
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const request = loadFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && loadFence.current.isCurrent(request);
      setLoading(true);
      setError(null);
      try {
        const response = await fetch(
          `/api/privacy/requests/${encodeURIComponent(id)}`,
          { cache: "no-store", signal },
        );
        if (!isCurrent()) return;
        if (response.status === 404) {
          setDetail(null);
          setNotFound(true);
          return;
        }
        if (response.status === 401 || response.status === 403) {
          const message = await apiError(response);
          if (isCurrent()) accessDenied(operatorLocalFailure(message));
          return;
        }
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const next = (await response.json()) as PrivacyRequest;
        if (next.id !== id) throw new Error("Unexpected privacy request");
        if (isCurrent()) setDetail(next);
      } catch (loadError) {
        if (isCurrent() && !isAbortError(loadError))
          setError(
            operatorFailureMessage(
              loadError,
              t("tenant.privacy.error.loadDetail"),
            ),
          );
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [id, t, accessDenied],
  );
  useEffect(() => {
    const fence = loadFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      fence.invalidate();
    };
  }, [load]);
  const scopeNames: Record<string, string> = {
    TENANT: t("tenant.privacy.scope.tenant"),
    ZAMMAD_TICKET: t("tenant.privacy.scope.case"),
    REFERENCE: t("tenant.privacy.scope.reference"),
    PARTICIPANT: t("tenant.privacy.scope.participant"),
    GROUP_BINDING: t("tenant.privacy.scope.group"),
    WHATSAPP_GROUP: t("tenant.privacy.scope.groupHistory"),
    ZAMMAD_USER: t("tenant.privacy.scope.user"),
  };
  const stageNames: Record<string, string> = {
    PENDING: t("tenant.privacy.stage.pending"),
    DISCOVER: t("tenant.privacy.stage.discovery"),
    DISCOVERY: t("tenant.privacy.stage.discovery"),
    WRITE_ARTIFACT: t("tenant.privacy.stage.writeArtifact"),
    COMPLETED: t("tenant.privacy.stage.completed"),
  };
  const summaryNames: Record<string, string> = {
    ticket_count: t("tenant.privacy.summary.ticketCount"),
    message_count: t("tenant.privacy.summary.messageCount"),
    byte_size: t("tenant.privacy.summary.byteSize"),
    targets_discovered: t("tenant.privacy.summary.targetsDiscovered"),
    metaCostSourcesPurged: t("cost.statement.financeSourcesPurged"),
    metaCostSourcesRetained: t("cost.statement.financeSourcesRetained"),
    metaCostRecordsPurged: t("cost.statement.financeRecordsPurged"),
    metaCostRecordsRetained: t("cost.statement.financeRecordsRetained"),
  };
  const summaryEntries = Object.entries(detail?.summary ?? {}).filter(
    ([key, value]) =>
      key in summaryNames &&
      typeof value === "number" &&
      Number.isFinite(value),
  );
  const retainedFinance = [
    detail?.summary?.metaCostSourcesRetained,
    detail?.summary?.metaCostRecordsRetained,
  ].some(
    (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  const financeReviewRequired = [
    "FINANCE_SOURCE_REVIEW_REQUIRED",
    "FINANCE_RETENTION_REVIEW_REQUIRED",
  ].includes(detail?.error_code ?? "");
  const reader = (
    <ModalDialog
      close={close}
      className="modal-backdrop"
      aria-labelledby="privacy-detail-title"
    >
      <div className="modal privacy-detail-dialog">
        <div className="modal-head">
          <div>
            <h2 id="privacy-detail-title" tabIndex={-1}>
              {t("tenant.privacy.detail.title")}
            </h2>
          </div>
          <button
            aria-label={t("tenant.privacy.detail.closeAria")}
            onClick={close}
          >
            ×
          </button>
        </div>
        {notFound ? (
          <DetailNotFound
            title={t("tenant.privacy.detail.notFoundTitle")}
            body={t("tenant.privacy.detail.notFoundBody")}
            backLabel={t("tenant.privacy.detail.back")}
            close={close}
          />
        ) : loading ? (
          <div className="privacy-detail-loading" aria-busy="true">
            <p
              className="sr-only"
              role="status"
              aria-label={t("tenant.privacy.detail.loading")}
            >
              {t("tenant.privacy.detail.loading")}
            </p>
            <span aria-hidden="true" className="group-skeleton" />
            <span aria-hidden="true" className="group-skeleton" />
          </div>
        ) : error ? (
          <section className="settings-load-error" role="alert">
            <span aria-hidden="true">!</span>
            <div>
              <b>{t("tenant.privacy.detail.unavailable")}</b>
              <p>{error}</p>
              <button className="button small" onClick={() => void load()}>
                {t("tenant.privacy.common.tryAgain")}
              </button>
            </div>
          </section>
        ) : detail ? (
          <>
            {saved !== null ? (
              <div className={saved ? "settings-feedback success" : "settings-feedback error"}
                role={saved ? "status" : "alert"}>
                <p>{deadline(saved ? "tenant.privacy.extension.saved" : "tenant.privacy.extension.changed")}</p>
              </div>
            ) : null}
            <RequestProgress detail={detail} />
            <dl className="privacy-detail-facts">
              <div>
                <dt>{t("tenant.privacy.detail.type")}</dt>
                <dd>
                  {t(
                    privacyRequestMessages[detail.request_type]?.type ??
                      "tenant.privacy.common.unavailable",
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("tenant.privacy.detail.state")}</dt>
                <dd>
                  <Status value={detail.state} />
                </dd>
              </div>
              <div>
                <dt>{t("tenant.privacy.table.scope")}</dt>
                <dd>
                  {scopeNames[detail.scope_type] ??
                    t("tenant.privacy.common.unavailable")}
                </dd>
              </div>
              <div>
                <dt>{t("tenant.privacy.detail.scopeValue")}</dt>
                <dd
                  className={
                    privacyScopeRestricted(
                      detail.scope_type,
                      detail.scope_value,
                    )
                      ? undefined
                      : "mono"
                  }
                >
                  <bdi>
                    {privacyScopeReadback(
                      detail.scope_type,
                      detail.scope_value,
                      t,
                    )}
                  </bdi>
                </dd>
              </div>
              <div>
                <dt>{t("tenant.privacy.detail.stage")}</dt>
                <dd>
                  {stageNames[
                    String(detail.stage ?? "PENDING").toUpperCase()
                  ] ?? t("tenant.privacy.common.unavailable")}
                </dd>
              </div>
              <div>
                <dt>{t("tenant.privacy.detail.attempts")}</dt>
                <dd>
                  {formatNumber(detail.attempts ?? 0, locale)} /{" "}
                  {formatNumber(detail.max_attempts ?? 8, locale)}
                </dd>
              </div>
              <div>
                <dt>{t("tenant.privacy.table.updated")}</dt>
                <dd>
                  {exactTime(
                    detail.updated_at,
                    locale,
                    t("tenant.time.invalid"),
                  )}
                </dd>
              </div>
              {detail.due_at ? (
                <div>
                  <dt>{deadline("tenant.privacy.extension.deadline")}</dt>
                  <dd>
                    <time dateTime={detail.due_at}>
                      {exactTime(detail.due_at, locale, t("tenant.time.invalid"))}
                    </time>
                  </dd>
                </div>
              ) : null}
            </dl>
            {detail.extensions?.length ? (
              <ExtensionHistory entries={detail.extensions} reveal={canExtend} />
            ) : null}
            {detail.safe_error ? (
              <div className="settings-feedback error">
                <span aria-hidden="true">!</span>
                <p>
                  {t(
                    financeReviewRequired
                      ? "cost.statement.financePrivacyReview"
                      : "tenant.errors.privacyReview",
                  )}
                </p>
              </div>
            ) : null}
            <div className="privacy-detail-summary">
              <b>{t("tenant.privacy.detail.summary")}</b>
              {retainedFinance ? (
                <p>{t("cost.statement.financePrivacyRetained")}</p>
              ) : null}
              {summaryEntries.length ? (
                <dl>
                  {summaryEntries.map(([key, value]) => (
                    <div key={key}>
                      <dt>{summaryNames[key]}</dt>
                      <dd>
                        {key === "byte_size"
                          ? formatBytes(value as number, locale)
                          : formatNumber(value as number, locale)}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p>{t("tenant.privacy.detail.noSummary")}</p>
              )}
            </div>
          </>
        ) : null}
        {notFound ? null : (
          <div className="modal-actions">
            <button className="button secondary" onClick={close}>
              {t("tenant.privacy.action.close")}
            </button>
            {maxDays > 0 && !loading && !error ? (
              <Button variant="primary" onClick={() => setExtending(true)}>
                {deadline("tenant.privacy.extension.action")}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </ModalDialog>
  );
  return (
    <>
      {reader}
      {extending && maxDays > 0 && detail?.due_at ? (
        <PrivacyExtensionDialog
          id={id}
          dueAt={detail.due_at}
          maxDays={maxDays}
          mutationHeaders={mutationHeaders}
          close={() => setExtending(false)}
          accessDenied={accessDenied}
          reload={(confirmed) => {
            setExtending(false);
            setDetail(null);
            setSaved(confirmed);
            void load();
            refreshList();
          }}
        />
      ) : null}
    </>
  );
}

function formatBytes(value: number | null, locale: "en" | "ar") {
  if (value == null) return "—";
  const units = ["byte", "kilobyte", "megabyte"] as const;
  const unitIndex = value < 1024 ? 0 : value < 1024 * 1024 ? 1 : 2;
  return formatNumber(value / 1024 ** unitIndex, locale, {
    style: "unit",
    unit: units[unitIndex],
    unitDisplay: "short",
    maximumFractionDigits: unitIndex ? 1 : 0,
  });
}
