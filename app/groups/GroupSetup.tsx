"use client";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { focusResult, InlineConfirmation } from "../ModalDialog";
import { RecordHead, RecordPage, RecordSheet } from "../RecordPage";
import { GroupInvite } from "../GroupInvite";
import { EditorField } from "../EditorForm";
import { useI18n, useRelativeClock } from "../I18nProvider";
import type { IconName } from "../MarketingIcon";
import {
  type Hue,
  hueFor,
  IconButton,
  IconTile,
  Segmented,
  Tag,
} from "../design-system/kit";
import { busyButton } from "../design-system/primitives";
import { isAbortError } from "../../lib/bot-conversations";
import { formatNumber, formatRelativeTime } from "../../lib/i18n/format.ts";
import {
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { createAbortableRequestFence } from "../table-window";
import { useVisibleRefresh } from "../use-visible-refresh";
import {
  connectionMethod,
  apiError,
  DetailNotFound,
  SectionLoading,
} from "../tenant-ui";
import {
  GROUP_ACTIVATION_COPY,
  groupActivationCodes,
  groupFormFromDetail,
  groupHistoryFormFromDetail,
  type GroupConfigurationDetail,
  type GroupConfigurationForm,
  type GroupHistoryDetail,
  type GroupHistoryForm,
  type RuleSetVersion,
  type ZammadRoutingCatalog,
} from "./model";
import { GroupAboutFields, useGroupAbout } from "./GroupAbout";
import { RoutingCatalogSelect } from "./RoutingCatalogSelect";
import { TryMessage } from "./TryMessage";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import styles from "./GroupSetup.module.css";

const NativeRoutingSync = lazy(async () => ({
  default: (await import("../NativeRoutingSync")).NativeRoutingSync,
}));
const SETUP_TABS = ["cases", "hours", "access"] as const;
type SetupTab = (typeof SETUP_TABS)[number];
type BindingErrors = Partial<Record<keyof GroupConfigurationForm, string>>;

export function GroupConfigurationDrawer({
  groupId,
  connectionNames,
  focusTeam = false,
  canManageInvites,
  inviteResetIntents,
  close,
  canConfigure,
  execute,
  mutationHeaders,
  onSaved,
}: {
  groupId: string;
  connectionNames: ReadonlyMap<string, string>;
  /** The list asked for a team, so the panel opens on that field. */
  focusTeam?: boolean;
  canManageInvites: boolean;
  inviteResetIntents: RefObject<Map<string, string>>;
  close: () => void;
  canConfigure: boolean;
  execute: WorkspaceExecutor;
  mutationHeaders: Record<string, string>;
  onSaved: () => void;
}) {
  const { locale, t } = useI18n();
  const renderedAt = useRelativeClock();
  const [tab, setTab] = useState<SetupTab>("cases");
  const [ruleVersions, setRuleVersions] = useState<RuleSetVersion[] | null>(
    null,
  );
  const teamFocusPending = useRef(focusTeam);
  const [detail, setDetail] = useState<GroupConfigurationDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [form, setForm] = useState<GroupConfigurationForm | null>(null);
  const [savedForm, setSavedForm] = useState<GroupConfigurationForm | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  // Errors show once Save is pressed with a rejected field, until a save starts.
  const [rejected, setRejected] = useState(false);
  const [accessRejected, setAccessRejected] = useState(false);
  const saveResult = useRef<HTMLSpanElement>(null);
  const accessResult = useRef<HTMLDivElement>(null);
  const accessChanged = useRef(false);
  const [routingCatalog, setRoutingCatalog] =
    useState<ZammadRoutingCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [history, setHistory] = useState<GroupHistoryDetail | null>(null);
  const [historyForm, setHistoryForm] = useState<GroupHistoryForm | null>(null);
  const [savedHistoryForm, setSavedHistoryForm] =
    useState<GroupHistoryForm | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historySaving, setHistorySaving] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyNotice, setHistoryNotice] = useState<string | null>(null);
  const [grantType, setGrantType] = useState<"USER" | "TEAM">("TEAM");
  const [grantSubject, setGrantSubject] = useState("");
  // The grant being removed, or "new" for the one being added.
  const [pendingGrant, setPendingGrant] = useState<string | null>(null);
  const grantPending = pendingGrant !== null;
  const about = useGroupAbout(groupId, mutationHeaders);
  const receiveAbout = about.receive;
  const historySaveKey = useRef<string | null>(null);
  const bindingSaveIntent = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const grantOperationKeys = useRef(new Map<string, string>());
  const bindingLoadFence = useRef(createLatestRequestFence());
  const catalogFence = useRef(createAbortableRequestFence());
  const historyFence = useRef(createAbortableRequestFence());
  const load = useCallback(
    async (signal?: AbortSignal, afterSave = false) => {
      const request = bindingLoadFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && bindingLoadFence.current.isCurrent(request);
      if (!afterSave) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const response = await fetch(
          `/api/groups/${encodeURIComponent(groupId)}/binding`,
          {
            cache: "no-store",
            signal,
          },
        );
        if (!isCurrent()) return;
        if (response.status === 404) {
          setNotFound(true);
          setDetail(null);
          setForm(null);
          return;
        }
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const nextDetail = (await response.json()) as GroupConfigurationDetail;
        if (!isCurrent()) return;
        if (afterSave) {
          // Live activation blockers only: the form may hold edits made since the save.
          setDetail(nextDetail);
          return;
        }
        const baseForm = groupFormFromDetail(nextDetail);
        const nextForm = {
          ...baseForm,
          acknowledgementTemplate:
            nextDetail.acknowledgement_template == null
              ? t("tenant.group.configuration.defaultAcknowledgement")
              : baseForm.acknowledgementTemplate,
          agentPrefix:
            nextDetail.agent_prefix == null
              ? t("tenant.group.configuration.defaultAgentPrefix")
              : baseForm.agentPrefix,
        };
        // A new group starts with the only rule in use, so choosing a team is enough.
        const ready = (nextDetail.available_rule_sets ?? []).filter(
          (ruleSet) =>
            ruleSet.state === "ACTIVE" &&
            Number(ruleSet.enabled_rule_count) > 0,
        );
        if (
          !nextDetail.binding_state &&
          !nextForm.ruleSetId &&
          ready.length === 1
        )
          nextForm.ruleSetId = ready[0]!.id;
        setDetail(nextDetail);
        setForm(nextForm);
        setSavedForm(nextForm);
      } catch (error) {
        if (!isCurrent() || isAbortError(error) || afterSave) return;
        setLoadError(
          operatorFailureMessage(
            error,
            t("tenant.group.configuration.errors.load"),
          ),
        );
      } finally {
        if (!afterSave && isCurrent()) setLoading(false);
      }
    },
    [groupId, t],
  );

  const loadCatalog = useCallback(
    async (signal?: AbortSignal, background = false) => {
      const request = catalogFence.current.begin();
      const onCallerAbort = () => catalogFence.current.invalidate();
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      const isCurrent = () => !signal?.aborted && request.isCurrent();
      // Background refreshes keep the routing fields enabled so an operator's selection is not interrupted.
      // A failure stays on screen while it is retried, so Retry keeps focus.
      if (!background) setCatalogLoading(true);
      try {
        const response = await fetch("/api/zammad/routing-catalogs", {
          cache: "no-store",
          signal: request.signal,
        });
        if (!isCurrent()) return;
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const nextCatalog = (await response.json()) as ZammadRoutingCatalog;
        if (!isCurrent()) return;
        setRoutingCatalog(nextCatalog);
        setCatalogError(null);
      } catch (error) {
        if (!isCurrent() || isAbortError(error)) return;
        setCatalogError(
          operatorFailureMessage(
            error,
            t("tenant.group.configuration.errors.routingLoad"),
          ),
        );
      } finally {
        signal?.removeEventListener("abort", onCallerAbort);
        if (!background && isCurrent()) setCatalogLoading(false);
      }
    },
    [t],
  );

  const loadHistory = useCallback(
    async (background = false, signal?: AbortSignal) => {
      const request = historyFence.current.begin();
      const onCallerAbort = () => historyFence.current.invalidate();
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      const isCurrent = () => !signal?.aborted && request.isCurrent();
      if (!background) setHistoryLoading(true);
      setHistoryError(null);
      try {
        const response = await fetch(
          `/api/group-workspace/groups/${encodeURIComponent(groupId)}`,
          { cache: "no-store", signal: request.signal },
        );
        if (!isCurrent()) return;
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const next = (await response.json()) as Partial<GroupHistoryDetail>;
        if (!isCurrent()) return;
        const nextForm = groupHistoryFormFromDetail(next);
        const grantsValid =
          Array.isArray(next.grants) &&
          next.grants.every(
            (grant) =>
              typeof grant?.id === "string" &&
              ["USER", "TEAM"].includes(String(grant.subject_type)) &&
              typeof grant.subject_external_id === "string",
          );
        if (
          !nextForm ||
          !Number.isInteger(next.version) ||
          typeof next.group_workspace_enabled !== "boolean" ||
          !(next.enabled_at === null || typeof next.enabled_at === "string") ||
          !grantsValid
        )
          throw operatorLocalFailure(t("tenant.group.history.errors.load"));
        setHistory(next as GroupHistoryDetail);
        setHistoryForm(nextForm);
        setSavedHistoryForm(nextForm);
        receiveAbout(next.details);
      } catch (error) {
        if (!isCurrent() || isAbortError(error)) return;
        setHistoryError(
          operatorFailureMessage(error, t("tenant.group.history.errors.load")),
        );
      } finally {
        signal?.removeEventListener("abort", onCallerAbort);
        if (!background && isCurrent()) setHistoryLoading(false);
      }
    },
    [groupId, receiveAbout, t],
  );

  useEffect(() => {
    const fence = bindingLoadFence.current;
    const catFence = catalogFence.current;
    const histFence = historyFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void load(controller.signal);
      void loadCatalog(controller.signal);
      void loadHistory(false, controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      fence.invalidate();
      catFence.invalidate();
      histFence.invalidate();
    };
  }, [load, loadCatalog, loadHistory]);

  // The rules behind each set, for the tags and for trying a message. Without them the panel still saves.
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/rule-sets?limit=200", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) =>
        response.ok ? (response.json() as Promise<RuleSetVersion[]>) : null,
      )
      .then((next) => {
        if (!controller.signal.aborted && Array.isArray(next))
          setRuleVersions(next);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!teamFocusPending.current || loading || catalogLoading) return;
    teamFocusPending.current = false;
    document.getElementById("group-zammad")?.focus();
  }, [catalogLoading, loading]);

  const bindingDirty = Boolean(
    form && savedForm && JSON.stringify(form) !== JSON.stringify(savedForm),
  );
  const historyDirty = Boolean(
    historyForm &&
    savedHistoryForm &&
    JSON.stringify(historyForm) !== JSON.stringify(savedHistoryForm),
  );
  // A group that is gone has nothing left to save, so closing it never asks to discard.
  const dirty = !notFound && (bindingDirty || historyDirty || about.dirty);
  useVisibleRefresh((signal) => loadCatalog(signal, true));
  useVisibleRefresh(
    (signal) => loadHistory(true, signal),
    !historyDirty && !historySaving,
  );
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const ruleSets = detail?.available_rule_sets;
  const selectedRuleSet = ruleSets?.find(
    (ruleSet) => ruleSet.id === form?.ruleSetId,
  );
  const acknowledgementManaged =
    detail?.ticket_events_managed?.reference_received === true;
  const replyManaged =
    detail?.ticket_events_managed?.before_agent_reply === true;
  const bindingErrors: BindingErrors = {};
  if (form) {
    if (!form.displayName.trim())
      bindingErrors.displayName = t("tenant.group.configuration.blockers.name");
    if (!form.zammadGroupId.trim())
      bindingErrors.zammadGroupId = t(
        "tenant.group.configuration.blockers.destination",
      );
    if (!form.ruleSetId)
      bindingErrors.ruleSetId = t(
        "tenant.group.configuration.blockers.ruleSet",
      );
    if (!acknowledgementManaged && !form.acknowledgementTemplate.trim())
      bindingErrors.acknowledgementTemplate = t(
        "tenant.group.configuration.blockers.acknowledgement",
      );
    if (!replyManaged && !form.agentPrefix.trim())
      bindingErrors.agentPrefix = t(
        "tenant.group.configuration.blockers.agentPrefix",
      );
    if (
      !Number.isInteger(Number(form.maxIdentifiers)) ||
      Number(form.maxIdentifiers) < 1 ||
      Number(form.maxIdentifiers) > 100
    ) {
      bindingErrors.maxIdentifiers = t(
        "tenant.group.configuration.blockers.identifierLimit",
        { min: formatNumber(1, locale), max: formatNumber(100, locale) },
      );
    }
    if (
      !Number.isInteger(Number(form.retentionDays)) ||
      Number(form.retentionDays) < 1 ||
      Number(form.retentionDays) > 3650
    ) {
      bindingErrors.retentionDays = t(
        "tenant.group.configuration.blockers.retention",
        { min: formatNumber(1, locale), max: formatNumber(3650, locale) },
      );
    }
    if (
      form.assignmentMode === "fixed_owner" &&
      !/^[1-9]\d{0,9}$/.test(form.fixedOwnerId)
    ) {
      bindingErrors.fixedOwnerId = t(
        "tenant.group.configuration.blockers.fixedOwner",
      );
    }
    if (
      form.businessHoursMode === "ZAMMAD_CALENDAR" &&
      !form.businessHoursCalendarId.trim()
    ) {
      bindingErrors.businessHoursCalendarId = t(
        "tenant.group.configuration.blockers.calendar",
      );
    }
  }
  const formBlockers = Object.values(bindingErrors);
  const shownErrors: BindingErrors =
    rejected && bindingDirty ? bindingErrors : {};
  const runtimeBlockers: string[] = detail
    ? groupActivationCodes(detail)
        .filter(
          (code) =>
            ![
              "CONFIGURATION_REQUIRED",
              "RULE_SET_NOT_ACTIVE",
              "NO_ENABLED_RULES",
              "ZAMMAD_ROUTING_NOT_READY",
            ].includes(code),
        )
        .map((code) => t(GROUP_ACTIVATION_COPY[code]!))
    : [];
  if (!ruleSets)
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.ruleReadiness"),
    );
  if (form?.ruleSetId && selectedRuleSet && selectedRuleSet.state !== "ACTIVE")
    runtimeBlockers.push(t("tenant.group.configuration.blockers.ruleInactive"));
  if (
    form?.ruleSetId &&
    selectedRuleSet &&
    Number(selectedRuleSet.enabled_rule_count) < 1
  )
    runtimeBlockers.push(t("tenant.group.configuration.blockers.noTriggers"));
  if (form?.ruleSetId && ruleSets && !selectedRuleSet)
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.ruleUnavailable"),
    );
  if (catalogLoading)
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.routingLoading"),
    );
  if (catalogError || !routingCatalog)
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.routingUnverified"),
    );
  const selectedZammadGroup = routingCatalog?.groups.find(
    (group) => group.id === form?.zammadGroupId,
  );
  if (form?.zammadGroupId && routingCatalog && !selectedZammadGroup)
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.destinationUnavailable"),
    );
  if (
    selectedZammadGroup &&
    (!selectedZammadGroup.active ||
      !selectedZammadGroup.serviceIdentityCanCreate)
  )
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.destinationDenied"),
    );
  const selectedOwner = routingCatalog?.owners.find(
    (owner) => owner.id === form?.fixedOwnerId,
  );
  if (
    form?.assignmentMode === "fixed_owner" &&
    routingCatalog &&
    (!selectedOwner ||
      !selectedOwner.active ||
      !selectedOwner.groupIds.includes(form.zammadGroupId))
  )
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.ownerUnavailable"),
    );
  const selectedSla = routingCatalog?.slas.find(
    (sla) => sla.id === form?.slaPolicyId,
  );
  if (
    form?.slaPolicyId &&
    routingCatalog &&
    (!selectedSla || !selectedSla.active)
  )
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.servicePolicyUnavailable"),
    );
  const selectedCalendar = routingCatalog?.calendars.find(
    (calendar) => calendar.id === form?.businessHoursCalendarId,
  );
  if (
    form?.businessHoursMode === "ZAMMAD_CALENDAR" &&
    routingCatalog &&
    (!selectedCalendar || !selectedCalendar.active)
  )
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.calendarUnavailable"),
    );
  const selectedAfterHoursGroup = routingCatalog?.groups.find(
    (group) => group.id === form?.afterHoursZammadGroupId,
  );
  if (
    form?.businessHoursMode === "ZAMMAD_CALENDAR" &&
    form.afterHoursZammadGroupId &&
    routingCatalog &&
    (!selectedAfterHoursGroup?.active ||
      !selectedAfterHoursGroup.serviceIdentityCanCreate)
  )
    runtimeBlockers.push(
      t("tenant.group.configuration.blockers.afterHoursDestinationUnavailable"),
    );
  const historyRetentionInvalid = Boolean(
    historyForm &&
    (!Number.isInteger(Number(historyForm.retentionDays)) ||
      Number(historyForm.retentionDays) < 1 ||
      Number(historyForm.retentionDays) > 3650),
  );
  const historyAgentPrefixInvalid = Boolean(
    !replyManaged &&
    historyForm &&
    historyForm.agentIdentityPlacement !== "OFF" &&
    (!historyForm.agentPrefix.trim() ||
      [...historyForm.agentPrefix.trim()].length > 80),
  );
  const captureOnly = !detail?.binding_state;
  const grantedSubjects = new Set(
    (history?.grants ?? []).map(
      (grant) => `${grant.subject_type}:${grant.subject_external_id}`,
    ),
  );
  const grantOptions = (
    grantType === "TEAM"
      ? (routingCatalog?.groups ?? []).map((group) => ({
          value: group.id,
          label: group.name,
          disabled: !group.active,
        }))
      : (routingCatalog?.owners ?? []).map((owner) => ({
          value: owner.id,
          label: owner.name,
          description: owner.login,
          disabled: !owner.active,
        }))
  ).filter((option) => !grantedSubjects.has(`${grantType}:${option.value}`));
  const grantLabel = (grant: {
    subject_type: "USER" | "TEAM";
    subject_external_id: string;
  }) =>
    grant.subject_type === "TEAM"
      ? (routingCatalog?.groups.find(
          (group) => group.id === grant.subject_external_id,
        )?.name ?? t("tenant.group.history.access.unknownTeam"))
      : (routingCatalog?.owners.find(
          (owner) => owner.id === grant.subject_external_id,
        )?.name ?? t("tenant.group.history.access.unknownMember"));
  const readinessBlockers = [...formBlockers, ...runtimeBlockers];
  const catalogDisabled =
    !canConfigure || catalogLoading || Boolean(catalogError);
  // Conditions no field can fix now; the readiness list and the footer name them.
  const saveBlocked = Boolean(
    (form?.state === "ACTIVE" && runtimeBlockers.length) ||
    (!ruleSets && bindingErrors.ruleSetId) ||
    (catalogDisabled &&
      (bindingErrors.zammadGroupId ||
        bindingErrors.fixedOwnerId ||
        bindingErrors.businessHoursCalendarId)),
  );

  const requestClose = () => {
    if (dirty) {
      setConfirmClose(true);
      return;
    }
    close();
  };

  const update = <K extends keyof GroupConfigurationForm>(
    key: K,
    value: GroupConfigurationForm[K],
  ) => {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setSaveError(null);
    setSaveSuccess(null);
  };

  const updateHistory = <K extends keyof GroupHistoryForm>(
    key: K,
    value: GroupHistoryForm[K],
  ) => {
    setHistoryForm((current) =>
      current ? { ...current, [key]: value } : current,
    );
    setHistoryError(null);
    setHistoryNotice(null);
  };

  const saveHistory = async () => {
    if (!history || !historyForm || !canConfigure || historySaving) return;
    const retentionDays = Number(historyForm.retentionDays);
    if (
      !Number.isInteger(retentionDays) ||
      retentionDays < 1 ||
      retentionDays > 3650 ||
      historyAgentPrefixInvalid
    )
      return;
    setHistorySaving(true);
    setHistoryError(null);
    setHistoryNotice(null);
    try {
      const submit = (expectedVersion: number, idempotencyKey: string) =>
        fetch(`/api/group-workspace/groups/${encodeURIComponent(groupId)}`, {
          method: "PUT",
          headers: { ...mutationHeaders, "idempotency-key": idempotencyKey },
          body: JSON.stringify({
            ...historyForm,
            retentionDays,
            expectedVersion,
          }),
        });
      const idempotencyKey = historySaveKey.current ?? crypto.randomUUID();
      historySaveKey.current = idempotencyKey;
      let response = await submit(history.version, idempotencyKey);
      if (response.status === 409) {
        const currentResponse = await fetch(
          `/api/group-workspace/groups/${encodeURIComponent(groupId)}`,
          { cache: "no-store" },
        );
        if (!currentResponse.ok)
          throw operatorLocalFailure(await apiError(currentResponse));
        const current =
          (await currentResponse.json()) as Partial<GroupHistoryDetail>;
        const currentForm = groupHistoryFormFromDetail(current);
        if (
          !currentForm ||
          !Number.isSafeInteger(current.version) ||
          Number(current.version) < 0
        )
          throw operatorLocalFailure(t("tenant.group.history.errors.load"));
        setHistory(current as GroupHistoryDetail);
        setSavedHistoryForm(currentForm);
        historySaveKey.current = null;
        if (
          savedHistoryForm &&
          JSON.stringify(currentForm) === JSON.stringify(savedHistoryForm)
        ) {
          const retryKey = crypto.randomUUID();
          historySaveKey.current = retryKey;
          response = await submit(Number(current.version), retryKey);
        }
      }
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const updated = (await response.json()) as Partial<GroupHistoryDetail>;
      const nextForm = groupHistoryFormFromDetail(updated);
      if (
        !nextForm ||
        !Number.isSafeInteger(updated.version) ||
        Number(updated.version) < 0 ||
        !(updated.enabled_at === null || typeof updated.enabled_at === "string")
      )
        throw operatorLocalFailure(t("tenant.group.history.errors.save"));
      historySaveKey.current = null;
      setHistory((current) =>
        current
          ? {
              ...current,
              capture_enabled: nextForm.captureEnabled,
              enabled_at: updated.enabled_at!,
              retention_days: Number(nextForm.retentionDays),
              visibility: nextForm.visibility,
              agent_prefix: nextForm.agentPrefix,
              agent_identity_placement: nextForm.agentIdentityPlacement,
              version: Number(updated.version),
            }
          : current,
      );
      setHistoryForm(nextForm);
      setSavedHistoryForm(nextForm);
      setHistoryNotice(t("tenant.group.history.saved"));
    } catch (error) {
      setTab("access");
      setHistoryError(
        operatorFailureMessage(error, t("tenant.group.history.errors.save")),
      );
    } finally {
      setHistorySaving(false);
    }
  };

  const mutateGrant = async (grantId?: string) => {
    if (
      !history ||
      !canConfigure ||
      grantPending ||
      historyDirty ||
      (!grantId && !grantSubject)
    )
      return;
    setAccessRejected(false);
    setPendingGrant(grantId ?? "new");
    setHistoryError(null);
    setHistoryNotice(null);
    try {
      const operation = grantId
        ? `revoke:${grantId}`
        : `grant:${grantType}:${grantSubject}`;
      const idempotencyKey =
        grantOperationKeys.current.get(operation) ?? crypto.randomUUID();
      grantOperationKeys.current.set(operation, idempotencyKey);
      const response = await fetch(
        grantId
          ? `/api/group-workspace/groups/${encodeURIComponent(groupId)}/grants/${encodeURIComponent(grantId)}`
          : `/api/group-workspace/groups/${encodeURIComponent(groupId)}/grants`,
        {
          method: grantId ? "DELETE" : "POST",
          headers: { ...mutationHeaders, "idempotency-key": idempotencyKey },
          ...(grantId
            ? {}
            : {
                body: JSON.stringify({
                  subjectType: grantType,
                  subjectExternalId: grantSubject,
                }),
              }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      grantOperationKeys.current.delete(operation);
      setGrantSubject("");
      await loadHistory(true);
      accessChanged.current = true;
      setHistoryNotice(
        t(
          grantId
            ? "tenant.group.history.access.revoked"
            : "tenant.group.history.access.granted",
        ),
      );
    } catch (error) {
      setHistoryError(
        operatorFailureMessage(error, t("tenant.group.history.errors.access")),
      );
    } finally {
      setPendingGrant(null);
    }
  };

  const saveBinding = async () => {
    if (!form || formBlockers.length || saveBlocked || saving || !canConfigure)
      return false;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(null);
    try {
      const body = {
        ...form,
        fixedOwnerId:
          form.assignmentMode === "fixed_owner" ? form.fixedOwnerId : "",
        businessHoursCalendarId:
          form.businessHoursMode === "ZAMMAD_CALENDAR"
            ? form.businessHoursCalendarId
            : "",
        // Empty after-hours fields are sent as null so the backend clears them instead of keeping the saved value.
        afterHoursZammadGroupId:
          form.businessHoursMode === "ZAMMAD_CALENDAR" &&
          form.afterHoursZammadGroupId
            ? form.afterHoursZammadGroupId
            : null,
        afterHoursAcknowledgementTemplate:
          form.businessHoursMode === "ZAMMAD_CALENDAR" &&
          form.afterHoursAcknowledgementTemplate.trim()
            ? form.afterHoursAcknowledgementTemplate
            : null,
        maxIdentifiers: Number(form.maxIdentifiers),
        retentionDays: Number(form.retentionDays),
        expectedRevision: Number(detail?.binding_revision ?? 0),
      };
      const fingerprint = JSON.stringify(body);
      if (bindingSaveIntent.current?.fingerprint !== fingerprint)
        bindingSaveIntent.current = { fingerprint, key: crypto.randomUUID() };
      const response = await fetch(
        `/api/groups/${encodeURIComponent(groupId)}/binding`,
        {
          method: "PUT",
          headers: {
            ...mutationHeaders,
            "idempotency-key": bindingSaveIntent.current.key,
          },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const saved = (await response.json()) as { revision?: number };
      bindingSaveIntent.current = null;
      setSavedForm(form);
      setDetail((current) =>
        current
          ? {
              ...current,
              display_name: form.displayName,
              rule_set_id: form.ruleSetId,
              zammad_group_id: form.zammadGroupId,
              binding_state: form.state,
              binding_revision: saved.revision ?? current.binding_revision,
            }
          : current,
      );
      setSaveSuccess(t("tenant.group.configuration.saved"));
      onSaved();
      void load(undefined, true);
      return true;
    } catch (error) {
      setSaveError(
        operatorFailureMessage(
          error,
          t("tenant.group.configuration.errors.save"),
        ),
      );
      return false;
    } finally {
      setSaving(false);
    }
  };

  // One Save for the panel. The two records keep their own revisions, so a conflict in one never hides the other.
  const busySaving = saving || historySaving || about.saving;
  const invalid =
    (bindingDirty && formBlockers.length > 0) ||
    (historyDirty && (historyRetentionInvalid || historyAgentPrefixInvalid));
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    const setup = event.currentTarget;
    flushSync(() => setRejected(invalid));
    if (invalid) {
      const field = setup.querySelector<HTMLElement>(
        '[aria-invalid="true"]:enabled',
      );
      const panel = SETUP_TABS.find((item) =>
        document.getElementById(`group-panel-${item}`)?.contains(field),
      );
      if (panel) flushSync(() => setTab(panel));
      field?.closest("details")?.setAttribute("open", "");
      field?.focus();
      return;
    }
    if (bindingDirty && !(await saveBinding())) return;
    if (historyDirty) await saveHistory();
    if (about.dirty && !(await about.save())) setTab("cases");
  };

  const moveTab = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const forward =
      getComputedStyle(event.currentTarget).direction === "rtl"
        ? "ArrowLeft"
        : "ArrowRight";
    const step =
      event.key === forward
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowRight"
          ? -1
          : 0;
    const at = SETUP_TABS.indexOf(tab);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? SETUP_TABS.length - 1
          : step
            ? (at + step + SETUP_TABS.length) % SETUP_TABS.length
            : -1;
    if (next < 0) return;
    event.preventDefault();
    setTab(SETUP_TABS[next]!);
    document.getElementById(`group-tab-${SETUP_TABS[next]!}`)?.focus();
  };

  const canSave =
    canConfigure && !busySaving && dirty && !(bindingDirty && saveBlocked);
  // A removed grant takes its button with it.
  useLayoutEffect(() => {
    if (!historyNotice || !accessChanged.current) return;
    accessChanged.current = false;
    focusResult(accessResult.current);
  }, [historyNotice]);
  // A finished save leaves nothing to save, so focus moves from the button to the saved state beside it.
  useLayoutEffect(() => {
    if (!busySaving && (saveSuccess || historyNotice || about.done))
      focusResult(saveResult.current);
  }, [about.done, busySaving, historyNotice, saveSuccess]);
  // A successful retry removes the catalogue alert; the current tab stands just before it.
  useLayoutEffect(() => {
    if (!catalogLoading && !catalogError)
      focusResult(
        document.querySelector<HTMLElement>(
          '[role="tab"][aria-selected="true"]',
        ),
      );
  }, [catalogError, catalogLoading]);
  const teamOptions = useMemo(
    () =>
      (routingCatalog?.groups ?? []).map((group) => ({
        value: group.id,
        label: group.name,
        description: t(
          group.serviceIdentityCanCreate
            ? "tenant.group.configuration.routing.availableForCases"
            : "tenant.group.configuration.routing.cannotCreateCases",
        ),
        disabled: !group.active || !group.serviceIdentityCanCreate,
      })),
    [routingCatalog, t],
  );
  const historyDisabled = !canConfigure || !history?.group_workspace_enabled;
  const isOn = form?.state === "ACTIVE";
  const connectionName = connectionNames.get(
    String(detail?.connection_id ?? ""),
  );
  const rules = useMemo(
    () =>
      ruleVersions?.find((version) => version.id === form?.ruleSetId)?.rules ??
      null,
    [form?.ruleSetId, ruleVersions],
  );

  return (
    <RecordPage
      close={requestClose}
      aria-labelledby="group-config-title"
      aria-describedby={
        detail || loading ? "group-config-description" : undefined
      }
    >
      <RecordSheet className={styles.setupPage}>
        <RecordHead
          back={t("shell.place.channels")}
          onBack={requestClose}
          title={
            <>
              <h2 id="group-config-title">
                {detail?.display_name ? (
                  <bdi dir="auto">{detail.display_name}</bdi>
                ) : (
                  t("tenant.group.configuration.title")
                )}
              </h2>
              {detail || loading ? (
                <p id="group-config-description">
                  {detail ? (
                    <>
                      <bdi dir="auto">
                        {connectionName ?? connectionMethod(detail.provider, t)}
                      </bdi>
                      {connectionName
                        ? ` · ${connectionMethod(detail.provider, t)}`
                        : null}
                    </>
                  ) : (
                    t("tenant.group.configuration.loadingDescription")
                  )}
                </p>
              ) : null}
            </>
          }
        >
          {form ? (
            <div className={styles.power}>
              <span aria-hidden="true">
                {t(
                  isOn
                    ? "tenant.group.state.active"
                    : "tenant.group.state.paused",
                )}
              </span>
              <button
                type="button"
                className={`switch ${isOn ? "on" : ""}`}
                aria-label={t("groupSetup.power")}
                aria-pressed={isOn}
                disabled={!canConfigure}
                onClick={() =>
                  update(
                    "state",
                    isOn
                      ? savedForm?.state === "DRAFT"
                        ? "DRAFT"
                        : "PAUSED"
                      : "ACTIVE",
                  )
                }
              >
                <span />
              </button>
            </div>
          ) : null}
        </RecordHead>

        {notFound ? (
          <DetailNotFound
            title={t("tenant.group.configuration.notFoundTitle")}
            body={t("tenant.group.configuration.notFoundBody")}
            backLabel={t("tenant.group.configuration.back")}
            close={close}
          />
        ) : loading ? (
          <div
            className="group-drawer-loading"
            role="status"
            aria-live="polite"
          >
            <span className="group-skeleton group-skeleton-title" />
            <span className="group-skeleton" />
            <span className="group-skeleton" />
            <b>{t("tenant.group.configuration.loading")}</b>
          </div>
        ) : loadError || !form || !detail ? (
          <div className="connection-detail-error" role="alert">
            <span>!</span>
            <div>
              <b>{t("tenant.group.configuration.unavailable")}</b>
              <p>{loadError ?? t("tenant.group.configuration.errors.load")}</p>
              <button
                type="button"
                className="button small"
                onClick={() => void load()}
              >
                {t("common.actions.retry")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className={`group-config-form ${styles.body}`}>
              <div
                className={styles.tabs}
                role="tablist"
                aria-label={t("groupSetup.tabs")}
              >
                {SETUP_TABS.map((item) => (
                  <button
                    key={item}
                    type="button"
                    role="tab"
                    id={`group-tab-${item}`}
                    aria-controls={`group-panel-${item}`}
                    aria-selected={tab === item}
                    tabIndex={tab === item ? 0 : -1}
                    onClick={() => setTab(item)}
                    onKeyDown={moveTab}
                  >
                    {t(`groupSetup.tab.${item}`)}
                  </button>
                ))}
              </div>
              <form
                id="group-setup-form"
                className={`group-config-fields ${styles.form}`}
                noValidate
                onSubmit={submit}
              >
                {!canConfigure ? (
                  <div className="group-config-readonly" role="status">
                    <span>i</span>
                    <p>
                      <b>{t("tenant.group.configuration.readOnlyTitle")}</b>
                      {t("tenant.group.configuration.readOnlyBody")}
                    </p>
                  </div>
                ) : null}
                {saveSuccess ? (
                  <div
                    className="connection-detail-alert connection-detail-alert-success group-config-feedback"
                    role="status"
                    aria-live="polite"
                  >
                    <span>✓</span>
                    <p>{saveSuccess}</p>
                  </div>
                ) : null}
                {saveError ? (
                  <div
                    className="connection-detail-alert connection-detail-alert-danger group-config-feedback"
                    role="alert"
                  >
                    <span>!</span>
                    <div>
                      <b>{t("tenant.group.configuration.saveFailedTitle")}</b>
                      <p>{saveError}</p>
                    </div>
                  </div>
                ) : null}
                {catalogError ? (
                  <div
                    className="routing-catalog-status has-error"
                    role="alert"
                  >
                    <div>
                      <b>
                        {t("tenant.group.configuration.routing.unavailable")}
                      </b>
                      <small>
                        {t("tenant.errors.routingCatalogUnavailable")}{" "}
                        {t(
                          "tenant.group.configuration.routing.selectionPreserved",
                        )}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="button small"
                      {...busyButton(catalogLoading)}
                      onClick={() => void loadCatalog()}
                    >
                      {t(
                        catalogLoading
                          ? "common.status.loading"
                          : "common.actions.retry",
                      )}
                    </button>
                  </div>
                ) : null}

                <div
                  role="tabpanel"
                  id="group-panel-cases"
                  aria-labelledby="group-tab-cases"
                  hidden={tab !== "cases"}
                >
                  <div className={styles.columns}>
                    <div className={styles.steps}>
                      <Step
                        icon="tag"
                        hue="violet"
                        title={t("groupSetup.when.title")}
                        id="group-when"
                      >
                        <div className="group-config-grid">
                          <EditorField
                            className="group-config-wide"
                            label={t(
                              "tenant.group.configuration.context.ruleSet",
                            )}
                            immediateError={shownErrors.ruleSetId}
                          >
                            <select
                              id="group-rule-set"
                              required={canConfigure}
                              dir="auto"
                              value={form.ruleSetId}
                              disabled={!canConfigure || !ruleSets}
                              onChange={(event) =>
                                update("ruleSetId", event.target.value)
                              }
                            >
                              <option value="">
                                {t(
                                  "tenant.group.configuration.context.selectRuleSet",
                                )}
                              </option>
                              {ruleSets?.map((ruleSet) => (
                                <option key={ruleSet.id} value={ruleSet.id}>
                                  {ruleSet.state === "ACTIVE"
                                    ? ruleSet.name
                                    : t(
                                        "tenant.group.configuration.context.ruleOption",
                                        {
                                          name: ruleSet.name,
                                          version: formatNumber(
                                            ruleSet.version,
                                            locale,
                                          ),
                                          state: t("common.status.inactive"),
                                        },
                                      )}
                                </option>
                              ))}
                            </select>
                          </EditorField>
                        </div>
                        {rules?.length ? (
                          <ul
                            className={styles.rules}
                            aria-label={t("groupSetup.when.rules")}
                          >
                            {rules
                              .filter((rule) => rule.enabled !== false)
                              .map((rule) => (
                                <li key={rule.id ?? rule.name}>
                                  <Tag
                                    icon="tag"
                                    hue={hueFor(rule.name)}
                                    filled
                                  >
                                    {rule.name}
                                  </Tag>
                                </li>
                              ))}
                          </ul>
                        ) : null}
                        {!ruleSets ? (
                          <p className={styles.note} role="status">
                            {t(
                              "tenant.group.configuration.ruleOptionsUnavailable",
                            )}
                          </p>
                        ) : ruleSets.length === 0 ? (
                          <p className={styles.note} role="status">
                            {t("tenant.group.configuration.noRuleSets")}{" "}
                            <a href="/app?view=rules">
                              {t("groupSetup.when.openRules")}
                            </a>
                          </p>
                        ) : null}
                      </Step>
                      <Step
                        icon="cases"
                        hue="teal"
                        title={t("groupSetup.case.title")}
                        id="group-case"
                      >
                        <div className="group-config-grid">
                          <RoutingCatalogSelect
                            id="group-zammad"
                            label={t(
                              "tenant.group.configuration.routing.destination",
                            )}
                            value={form.zammadGroupId}
                            options={teamOptions}
                            disabled={catalogDisabled}
                            required={canConfigure}
                            error={shownErrors.zammadGroupId}
                            onChange={(value) => {
                              update("zammadGroupId", value);
                              if (
                                form.fixedOwnerId &&
                                !routingCatalog?.owners
                                  .find(
                                    (owner) => owner.id === form.fixedOwnerId,
                                  )
                                  ?.groupIds.includes(value)
                              )
                                update("fixedOwnerId", "");
                            }}
                            placeholder={t(
                              catalogLoading
                                ? "tenant.group.configuration.routing.loading"
                                : "tenant.group.configuration.routing.searchTeams",
                            )}
                          />
                          <label htmlFor="group-assignment">
                            {t("tenant.group.configuration.routing.assignment")}
                            <select
                              id="group-assignment"
                              value={form.assignmentMode}
                              disabled={!canConfigure}
                              onChange={(event) =>
                                update(
                                  "assignmentMode",
                                  event.target
                                    .value as GroupConfigurationForm["assignmentMode"],
                                )
                              }
                            >
                              <option value="zammad_auto">
                                {t(
                                  "tenant.group.configuration.routing.assignmentAutomatic",
                                )}
                              </option>
                              <option value="fixed_owner">
                                {t(
                                  "tenant.group.configuration.routing.assignmentFixed",
                                )}
                              </option>
                              <option value="unassigned">
                                {t(
                                  "tenant.group.configuration.routing.assignmentUnassigned",
                                )}
                              </option>
                            </select>
                          </label>
                          {form.assignmentMode === "fixed_owner" ? (
                            <RoutingCatalogSelect
                              id="group-fixed-owner"
                              label={t(
                                "tenant.group.configuration.routing.fixedOwner",
                              )}
                              value={form.fixedOwnerId}
                              options={(routingCatalog?.owners ?? [])
                                .filter((owner) =>
                                  owner.groupIds.includes(form.zammadGroupId),
                                )
                                .map((owner) => ({
                                  value: owner.id,
                                  label: owner.name,
                                  description: t(
                                    "tenant.group.configuration.routing.ownerAvailable",
                                  ),
                                  disabled: !owner.active,
                                }))}
                              disabled={catalogDisabled || !form.zammadGroupId}
                              required={canConfigure}
                              error={shownErrors.fixedOwnerId}
                              onChange={(value) =>
                                update("fixedOwnerId", value)
                              }
                              placeholder={t(
                                "tenant.group.configuration.routing.searchMembers",
                              )}
                            />
                          ) : null}
                        </div>
                      </Step>
                      <Step
                        icon="message"
                        hue="pink"
                        title={t("groupSetup.tell.title")}
                        id="group-tell"
                      >
                        <div className="group-config-grid">
                          <EditorField
                            className="group-config-wide"
                            label={t(
                              "tenant.group.configuration.messages.acknowledgement",
                            )}
                            help={t(
                              acknowledgementManaged
                                ? "tenant.group.configuration.messages.workflowManaged"
                                : "tenant.group.configuration.messages.acknowledgementHelp",
                            )}
                            immediateError={shownErrors.acknowledgementTemplate}
                          >
                            <textarea
                              id="group-acknowledgement"
                              required={canConfigure && !acknowledgementManaged}
                              dir="auto"
                              rows={2}
                              value={form.acknowledgementTemplate}
                              maxLength={1000}
                              disabled={!canConfigure || acknowledgementManaged}
                              onChange={(event) =>
                                update(
                                  "acknowledgementTemplate",
                                  event.target.value,
                                )
                              }
                            />
                          </EditorField>
                        </div>
                      </Step>
                      {about.form ? (
                        <Step
                          icon="groups"
                          hue="sky"
                          title={t("groupSetup.about.title")}
                          id="group-about"
                        >
                          <GroupAboutFields
                            about={about}
                            canEdit={canConfigure}
                            execute={execute}
                          />
                        </Step>
                      ) : null}
                    </div>
                    <TryMessage
                      key={form.ruleSetId}
                      limit={
                        Number.isInteger(Number(form.maxIdentifiers)) &&
                        Number(form.maxIdentifiers) > 0
                          ? Number(form.maxIdentifiers)
                          : 20
                      }
                      mutationHeaders={mutationHeaders}
                      reply={
                        acknowledgementManaged
                          ? ""
                          : form.acknowledgementTemplate
                      }
                      rules={rules}
                      team={selectedZammadGroup?.name ?? ""}
                    />
                  </div>
                  <details className={styles.more}>
                    <summary>{t("groupSetup.more")}</summary>
                    <div className="group-config-grid">
                      <EditorField
                        className="group-config-wide"
                        label={t("tenant.group.configuration.context.name")}
                        help={t(
                          "tenant.group.configuration.context.sourceName",
                          {
                            name: String(
                              detail.provider_display_name ??
                                t("tenant.connection.notReported"),
                            ),
                          },
                        )}
                        immediateError={shownErrors.displayName}
                      >
                        <input
                          id="group-wasalx-name"
                          required={canConfigure}
                          dir="auto"
                          value={form.displayName}
                          maxLength={160}
                          disabled={!canConfigure}
                          onChange={(event) =>
                            update("displayName", event.target.value)
                          }
                        />
                      </EditorField>
                      <label htmlFor="group-state">
                        {t("tenant.group.configuration.context.state")}
                        <select
                          id="group-state"
                          value={form.state}
                          disabled={!canConfigure}
                          onChange={(event) =>
                            update(
                              "state",
                              event.target
                                .value as GroupConfigurationForm["state"],
                            )
                          }
                        >
                          <option value="DRAFT">
                            {t("tenant.group.configuration.state.draft")}
                          </option>
                          <option value="ACTIVE">
                            {t("tenant.group.state.active")}
                          </option>
                          <option value="PAUSED">
                            {t("tenant.group.state.paused")}
                          </option>
                        </select>
                      </label>
                      <EditorField
                        label={t(
                          "tenant.group.configuration.messages.maxIdentifiers",
                        )}
                        immediateError={shownErrors.maxIdentifiers}
                      >
                        <input
                          required={canConfigure}
                          id="group-max-identifiers"
                          type="number"
                          min="1"
                          max="100"
                          value={form.maxIdentifiers}
                          disabled={!canConfigure}
                          onChange={(event) =>
                            update("maxIdentifiers", event.target.value)
                          }
                        />
                      </EditorField>
                      <EditorField
                        label={t(
                          "tenant.group.configuration.messages.retentionDays",
                        )}
                        immediateError={shownErrors.retentionDays}
                      >
                        <input
                          required={canConfigure}
                          id="group-retention"
                          type="number"
                          min="1"
                          max="3650"
                          value={form.retentionDays}
                          disabled={!canConfigure}
                          onChange={(event) =>
                            update("retentionDays", event.target.value)
                          }
                        />
                      </EditorField>
                      <label
                        className="group-config-check group-config-wide"
                        htmlFor="group-media"
                      >
                        <input
                          id="group-media"
                          type="checkbox"
                          checked={form.mediaEnabled}
                          disabled={!canConfigure}
                          onChange={(event) =>
                            update("mediaEnabled", event.target.checked)
                          }
                        />
                        <span>
                          <b>
                            {t(
                              "tenant.group.configuration.messages.mediaTitle",
                            )}
                          </b>
                          <small>
                            {t("tenant.group.configuration.messages.mediaBody")}
                          </small>
                        </span>
                      </label>
                    </div>
                  </details>
                </div>

                <div
                  role="tabpanel"
                  id="group-panel-hours"
                  aria-labelledby="group-tab-hours"
                  className={styles.narrow}
                  hidden={tab !== "hours"}
                >
                  <Block
                    id="group-off"
                    title={t("groupSetup.hours.title")}
                    action={
                      canConfigure ? (
                        <a href="/app?view=settings&tab=hours">
                          {t("groupSetup.hours.edit")}
                        </a>
                      ) : null
                    }
                  >
                    <div className="group-config-grid">
                      <label htmlFor="group-business-hours">
                        {t("tenant.group.configuration.routing.businessHours")}
                        <select
                          id="group-business-hours"
                          value={form.businessHoursMode}
                          disabled={!canConfigure}
                          onChange={(event) =>
                            update(
                              "businessHoursMode",
                              event.target
                                .value as GroupConfigurationForm["businessHoursMode"],
                            )
                          }
                        >
                          <option value="ALWAYS">
                            {t(
                              "tenant.group.configuration.routing.alwaysActive",
                            )}
                          </option>
                          <option value="ZAMMAD_CALENDAR">
                            {t(
                              "tenant.group.configuration.routing.followCalendar",
                            )}
                          </option>
                        </select>
                      </label>
                      {form.businessHoursMode === "ZAMMAD_CALENDAR" ? (
                        <>
                          <RoutingCatalogSelect
                            id="group-business-hours-calendar"
                            label={t(
                              "tenant.group.configuration.routing.calendar",
                            )}
                            value={form.businessHoursCalendarId}
                            options={(routingCatalog?.calendars ?? []).map(
                              (calendar) => ({
                                value: calendar.id,
                                label: calendar.name,
                                description:
                                  calendar.timezone ??
                                  t(
                                    "tenant.group.configuration.routing.workspaceTimezone",
                                  ),
                                disabled: !calendar.active,
                              }),
                            )}
                            disabled={catalogDisabled}
                            required={canConfigure}
                            error={shownErrors.businessHoursCalendarId}
                            onChange={(value) =>
                              update("businessHoursCalendarId", value)
                            }
                            placeholder={t(
                              "tenant.group.configuration.routing.searchCalendars",
                            )}
                          />
                          <RoutingCatalogSelect
                            id="group-after-hours-zammad"
                            label={t(
                              "tenant.group.configuration.routing.afterHoursDestination",
                            )}
                            optional
                            describedBy="group-after-hours-help"
                            value={form.afterHoursZammadGroupId}
                            options={teamOptions}
                            disabled={catalogDisabled}
                            onChange={(value) =>
                              update("afterHoursZammadGroupId", value)
                            }
                            placeholder={t(
                              "tenant.group.configuration.routing.searchTeams",
                            )}
                          />
                          <label
                            className="group-config-wide"
                            htmlFor="group-after-hours-acknowledgement"
                          >
                            {t(
                              "tenant.group.configuration.routing.afterHoursAcknowledgement",
                            )}
                            <textarea
                              id="group-after-hours-acknowledgement"
                              dir="auto"
                              rows={2}
                              value={form.afterHoursAcknowledgementTemplate}
                              maxLength={1000}
                              disabled={!canConfigure || acknowledgementManaged}
                              aria-describedby="group-after-hours-help"
                              onChange={(event) =>
                                update(
                                  "afterHoursAcknowledgementTemplate",
                                  event.target.value,
                                )
                              }
                            />
                            <small id="group-after-hours-help">
                              {t(
                                acknowledgementManaged
                                  ? "tenant.group.configuration.messages.workflowManaged"
                                  : "tenant.group.configuration.routing.afterHoursHelp",
                              )}
                            </small>
                          </label>
                        </>
                      ) : null}
                    </div>
                  </Block>
                  <Block
                    id="group-target"
                    title={t("groupSetup.target.title")}
                    action={
                      canConfigure ? (
                        <a href="/app?view=settings&tab=targets">
                          {t("groupSetup.target.edit")}
                        </a>
                      ) : null
                    }
                  >
                    <div className="group-config-grid">
                      <div className="group-config-wide">
                        <RoutingCatalogSelect
                          id="group-sla"
                          label={t(
                            "tenant.group.configuration.routing.servicePolicy",
                          )}
                          optional
                          value={form.slaPolicyId}
                          options={(routingCatalog?.slas ?? []).map((sla) => ({
                            value: sla.id,
                            label: sla.name,
                            description: "",
                            disabled: !sla.active,
                          }))}
                          disabled={catalogDisabled}
                          onChange={(value) => update("slaPolicyId", value)}
                          placeholder={t(
                            "tenant.group.configuration.routing.searchPolicies",
                          )}
                        />
                      </div>
                    </div>
                  </Block>
                  <Block
                    id="group-priority-title"
                    title={t("tenant.group.configuration.routing.priority")}
                  >
                    <fieldset
                      id="group-priority"
                      className={styles.priority}
                      disabled={!canConfigure}
                    >
                      <Segmented
                        label={t("tenant.group.configuration.routing.priority")}
                        value={form.defaultPriority}
                        onChange={(value) => update("defaultPriority", value)}
                        options={[
                          {
                            value: "low",
                            label: t(
                              "tenant.group.configuration.routing.priorityLow",
                            ),
                          },
                          {
                            value: "normal",
                            label: t(
                              "tenant.group.configuration.routing.priorityNormal",
                            ),
                          },
                          {
                            value: "high",
                            label: t(
                              "tenant.group.configuration.routing.priorityHigh",
                            ),
                          },
                        ]}
                      />
                    </fieldset>
                  </Block>
                  <Block id="group-sender" title={t("groupSetup.sender.title")}>
                    <div className="group-config-grid">
                      <label htmlFor="group-agent-identity-placement">
                        {t(
                          "tenant.group.configuration.messages.agentIdentityPlacement",
                        )}
                        <select
                          id="group-agent-identity-placement"
                          value={form.agentIdentityPlacement}
                          disabled={!canConfigure || replyManaged}
                          aria-describedby="group-agent-workflow-help"
                          onChange={(event) =>
                            update(
                              "agentIdentityPlacement",
                              event.target
                                .value as GroupConfigurationForm["agentIdentityPlacement"],
                            )
                          }
                        >
                          <option value="HEADER">
                            {t(
                              "tenant.group.configuration.messages.agentIdentityHeader",
                            )}
                          </option>
                          <option value="FOOTER">
                            {t(
                              "tenant.group.configuration.messages.agentIdentityFooter",
                            )}
                          </option>
                          <option value="OFF">
                            {t(
                              "tenant.group.configuration.messages.agentIdentityOff",
                            )}
                          </option>
                        </select>
                        <small id="group-agent-workflow-help">
                          {replyManaged
                            ? t(
                                "tenant.group.configuration.messages.workflowManaged",
                              )
                            : null}
                        </small>
                      </label>
                      <EditorField
                        label={t(
                          "tenant.group.configuration.messages.agentPrefix",
                        )}
                        immediateError={shownErrors.agentPrefix}
                      >
                        <input
                          id="group-agent-prefix"
                          required={canConfigure && !replyManaged}
                          dir="auto"
                          value={form.agentPrefix}
                          maxLength={80}
                          disabled={
                            !canConfigure ||
                            replyManaged ||
                            // A blank label blocks saving even when it is not shown.
                            (form.agentIdentityPlacement === "OFF" &&
                              !bindingErrors.agentPrefix)
                          }
                          aria-describedby="group-agent-workflow-help"
                          onChange={(event) =>
                            update("agentPrefix", event.target.value)
                          }
                          placeholder={t(
                            "tenant.group.configuration.defaultAgentPrefix",
                          )}
                        />
                      </EditorField>
                      {!replyManaged ? (
                        <SenderPreview
                          placement={form.agentIdentityPlacement}
                          prefix={form.agentPrefix}
                        />
                      ) : null}
                    </div>
                  </Block>
                </div>

                <section
                  role="tabpanel"
                  id="group-panel-access"
                  aria-labelledby="group-tab-access"
                  className={styles.narrow}
                  hidden={tab !== "access"}
                >
                  {historyLoading ? (
                    <div className="group-history-status" role="status">
                      {t("tenant.group.history.loading")}
                    </div>
                  ) : historyError && !historyForm ? (
                    <div className="group-history-status error" role="alert">
                      <span>{historyError}</span>
                      <button
                        type="button"
                        className="button small"
                        onClick={() => void loadHistory()}
                      >
                        {t("common.actions.retry")}
                      </button>
                    </div>
                  ) : history && historyForm ? (
                    <>
                      {!history.group_workspace_enabled ? (
                        <div
                          className="group-history-status warning"
                          role="status"
                        >
                          <span>
                            {t("tenant.group.history.workspaceDisabled")}
                          </span>
                        </div>
                      ) : null}
                      {historyError ? (
                        <div
                          className="group-history-status error"
                          role="alert"
                        >
                          <span>{historyError}</span>
                        </div>
                      ) : null}
                      {historyNotice ? (
                        <div
                          className="group-history-status success"
                          ref={accessResult}
                          role="status"
                          tabIndex={-1}
                        >
                          <span>{historyNotice}</span>
                        </div>
                      ) : null}
                      <Block
                        id="group-readers"
                        title={t("tenant.group.history.access.title")}
                      >
                        <div className="group-config-grid">
                          <label
                            className="group-config-wide"
                            htmlFor="group-history-visibility"
                          >
                            {t("tenant.group.history.visibility")}
                            <select
                              id="group-history-visibility"
                              value={historyForm.visibility}
                              disabled={historyDisabled}
                              onChange={(event) =>
                                updateHistory(
                                  "visibility",
                                  event.target
                                    .value as GroupHistoryForm["visibility"],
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
                        {historyForm.visibility === "RESTRICTED" ? (
                          <div className="group-history-access">
                            <div className="group-history-grants">
                              {history.grants.length ? (
                                history.grants.map((grant) => (
                                  <div key={grant.id}>
                                    <IconTile
                                      icon={
                                        grant.subject_type === "TEAM"
                                          ? "people"
                                          : "user"
                                      }
                                    />
                                    <span>
                                      <bdi dir="auto">{grantLabel(grant)}</bdi>
                                      <small>
                                        {t(
                                          grant.subject_type === "TEAM"
                                            ? "tenant.group.history.access.team"
                                            : "tenant.group.history.access.member",
                                        )}
                                      </small>
                                    </span>
                                    {canConfigure ? (
                                      <IconButton
                                        icon="close"
                                        disabled={
                                          historyDirty ||
                                          (grantPending &&
                                            pendingGrant !== grant.id)
                                        }
                                        {...busyButton(
                                          pendingGrant === grant.id,
                                        )}
                                        label={`${t("common.actions.remove")}: ${grantLabel(grant)}`}
                                        onClick={() =>
                                          void mutateGrant(grant.id)
                                        }
                                      />
                                    ) : null}
                                  </div>
                                ))
                              ) : (
                                <p>{t("tenant.group.history.access.empty")}</p>
                              )}
                            </div>
                            {canConfigure ? (
                              <div
                                className={`group-config-grid ${styles.grantForm}`}
                              >
                                <label htmlFor="group-history-subject-type">
                                  {t("tenant.group.history.access.type")}
                                  <select
                                    id="group-history-subject-type"
                                    value={grantType}
                                    disabled={grantPending || historyDirty}
                                    onChange={(event) => {
                                      setGrantType(
                                        event.target.value as "USER" | "TEAM",
                                      );
                                      setGrantSubject("");
                                      setAccessRejected(false);
                                    }}
                                  >
                                    <option value="TEAM">
                                      {t("tenant.group.history.access.team")}
                                    </option>
                                    <option value="USER">
                                      {t("tenant.group.history.access.member")}
                                    </option>
                                  </select>
                                </label>
                                <RoutingCatalogSelect
                                  id="group-history-subject"
                                  label={t(
                                    grantType === "TEAM"
                                      ? "tenant.group.history.access.team"
                                      : "tenant.group.history.access.member",
                                  )}
                                  value={grantSubject}
                                  options={grantOptions}
                                  disabled={
                                    grantPending ||
                                    historyDirty ||
                                    catalogDisabled
                                  }
                                  required
                                  error={
                                    accessRejected && !grantSubject
                                      ? t(
                                          grantType === "TEAM"
                                            ? "tenant.group.configuration.blockers.destination"
                                            : "tenant.group.configuration.blockers.fixedOwner",
                                        )
                                      : null
                                  }
                                  onChange={setGrantSubject}
                                  placeholder={t(
                                    grantType === "TEAM"
                                      ? "tenant.group.history.access.searchTeams"
                                      : "tenant.group.history.access.searchMembers",
                                  )}
                                />
                                <button
                                  type="button"
                                  className="button secondary"
                                  disabled={
                                    pendingGrant !== "new" &&
                                    (grantPending ||
                                      historyDirty ||
                                      (catalogDisabled && !grantSubject))
                                  }
                                  {...busyButton(pendingGrant === "new")}
                                  onClick={() => {
                                    if (grantSubject) {
                                      void mutateGrant();
                                      return;
                                    }
                                    flushSync(() => setAccessRejected(true));
                                    document
                                      .getElementById("group-history-subject")
                                      ?.focus();
                                  }}
                                >
                                  {t(
                                    grantPending
                                      ? "tenant.group.history.access.updating"
                                      : "tenant.group.history.access.add",
                                  )}
                                </button>
                              </div>
                            ) : null}
                            <p className={styles.note}>
                              {historyDirty && canConfigure
                                ? t("tenant.group.history.access.saveFirst")
                                : t("tenant.group.history.access.help")}
                            </p>
                          </div>
                        ) : null}
                      </Block>
                      <Block
                        id="group-history-heading"
                        title={t("tenant.group.history.title")}
                      >
                        <div className="group-config-grid">
                          <label
                            className="group-config-check group-config-wide"
                            htmlFor="group-history-capture"
                          >
                            <input
                              id="group-history-capture"
                              type="checkbox"
                              aria-label={t(
                                "tenant.group.history.captureTitle",
                              )}
                              checked={historyForm.captureEnabled}
                              disabled={historyDisabled}
                              onChange={(event) =>
                                updateHistory(
                                  "captureEnabled",
                                  event.target.checked,
                                )
                              }
                            />
                            <span>
                              <b>{t("tenant.group.history.captureTitle")}</b>
                              <small>
                                {t("tenant.group.history.captureBody")}
                              </small>
                            </span>
                          </label>
                          <EditorField
                            label={t("tenant.group.history.retention")}
                            help={t("tenant.group.history.retentionHelp")}
                            immediateError={
                              historyRetentionInvalid
                                ? t(
                                    "tenant.group.configuration.blockers.retention",
                                    {
                                      min: formatNumber(1, locale),
                                      max: formatNumber(3650, locale),
                                    },
                                  )
                                : null
                            }
                          >
                            <input
                              id="group-history-retention"
                              required={canConfigure}
                              type="number"
                              min="1"
                              max="3650"
                              value={historyForm.retentionDays}
                              disabled={historyDisabled}
                              onChange={(event) =>
                                updateHistory(
                                  "retentionDays",
                                  event.target.value,
                                )
                              }
                            />
                          </EditorField>
                        </div>
                        <p className={styles.note}>
                          {history.enabled_at
                            ? t("tenant.group.history.started", {
                                time: formatRelativeTime(
                                  history.enabled_at,
                                  locale,
                                  renderedAt,
                                ),
                              })
                            : t("tenant.group.history.notStarted")}
                        </p>
                      </Block>
                      {captureOnly ? (
                        <Block
                          id="group-history-sender"
                          title={t("groupSetup.sender.title")}
                        >
                          <div className="group-config-grid">
                            <label htmlFor="group-history-agent-identity-placement">
                              {t(
                                "tenant.group.configuration.messages.agentIdentityPlacement",
                              )}
                              <select
                                id="group-history-agent-identity-placement"
                                value={historyForm.agentIdentityPlacement}
                                disabled={historyDisabled || replyManaged}
                                aria-describedby="group-history-agent-workflow-help"
                                onChange={(event) =>
                                  updateHistory(
                                    "agentIdentityPlacement",
                                    event.target
                                      .value as GroupHistoryForm["agentIdentityPlacement"],
                                  )
                                }
                              >
                                <option value="HEADER">
                                  {t(
                                    "tenant.group.configuration.messages.agentIdentityHeader",
                                  )}
                                </option>
                                <option value="FOOTER">
                                  {t(
                                    "tenant.group.configuration.messages.agentIdentityFooter",
                                  )}
                                </option>
                                <option value="OFF">
                                  {t(
                                    "tenant.group.configuration.messages.agentIdentityOff",
                                  )}
                                </option>
                              </select>
                              <small id="group-history-agent-workflow-help">
                                {replyManaged
                                  ? t(
                                      "tenant.group.configuration.messages.workflowManaged",
                                    )
                                  : null}
                              </small>
                            </label>
                            <EditorField
                              label={t(
                                "tenant.group.configuration.messages.agentPrefix",
                              )}
                              immediateError={
                                historyAgentPrefixInvalid
                                  ? t(
                                      "tenant.group.configuration.blockers.agentPrefix",
                                    )
                                  : null
                              }
                            >
                              <input
                                id="group-history-agent-prefix"
                                required={canConfigure && !replyManaged}
                                dir="auto"
                                value={historyForm.agentPrefix}
                                maxLength={80}
                                disabled={
                                  historyDisabled ||
                                  replyManaged ||
                                  historyForm.agentIdentityPlacement === "OFF"
                                }
                                aria-describedby="group-history-agent-workflow-help"
                                onChange={(event) =>
                                  updateHistory(
                                    "agentPrefix",
                                    event.target.value,
                                  )
                                }
                              />
                            </EditorField>
                            {!replyManaged ? (
                              <SenderPreview
                                placement={historyForm.agentIdentityPlacement}
                                prefix={historyForm.agentPrefix}
                              />
                            ) : null}
                          </div>
                        </Block>
                      ) : null}
                    </>
                  ) : null}
                </section>

                {readinessBlockers.length || tab === "cases" ? (
                  <section
                    className={`group-readiness ${readinessBlockers.length ? "has-blockers" : "is-ready"}`}
                    aria-labelledby="group-readiness-heading"
                  >
                    <div className="group-readiness-head">
                      <span>{readinessBlockers.length ? "!" : "✓"}</span>
                      <div>
                        <h3 id="group-readiness-heading">
                          {t(
                            readinessBlockers.length
                              ? form.state === "ACTIVE" && !formBlockers.length
                                ? "tenant.group.configuration.readiness.activeRefreshTitle"
                                : "tenant.group.configuration.readiness.blockedTitle"
                              : "tenant.group.configuration.readiness.readyTitle",
                          )}
                        </h3>
                        <p>
                          {t(
                            readinessBlockers.length
                              ? form.state === "ACTIVE" && !formBlockers.length
                                ? "tenant.group.configuration.readiness.activeRefreshBody"
                                : "tenant.group.configuration.readiness.blockedBody"
                              : "tenant.group.configuration.readiness.readyBody",
                          )}
                        </p>
                      </div>
                    </div>
                    {readinessBlockers.length ? (
                      <ul>
                        {readinessBlockers.map((blocker) => (
                          <li key={blocker}>{blocker}</li>
                        ))}
                      </ul>
                    ) : null}
                  </section>
                ) : null}
              </form>
              {/* Outside the form: these sections have their own actions, and the shared one its own form. */}
              {canManageInvites ? (
                <div className={styles.narrow} hidden={tab !== "access"}>
                  <GroupInvite
                    groupId={groupId}
                    mutationHeaders={mutationHeaders}
                    resetIntents={inviteResetIntents}
                  />
                </div>
              ) : null}
              <details className={styles.more} hidden={tab !== "cases"}>
                <summary>{t("groupSetup.sync")}</summary>
                <Suspense fallback={<SectionLoading />}>
                  <NativeRoutingSync
                    canWrite={canConfigure}
                    mutationHeaders={mutationHeaders}
                    refreshKey={JSON.stringify(savedForm)}
                  />
                </Suspense>
              </details>
            </div>

            {confirmClose ? (
              <InlineConfirmation
                className={`group-discard-confirm ${styles.discard}`}
                aria-labelledby="group-discard-title"
                aria-describedby="group-discard-description"
                cancel={() => setConfirmClose(false)}
              >
                <div>
                  <b id="group-discard-title">
                    {t("tenant.group.configuration.discard.title")}
                  </b>
                  <p id="group-discard-description">
                    {t("tenant.group.configuration.discard.body")}
                  </p>
                </div>
                <div>
                  <button
                    type="button"
                    className="button small"
                    data-inline-confirm-initial-focus
                    onClick={() => setConfirmClose(false)}
                  >
                    {t("tenant.group.configuration.discard.keepEditing")}
                  </button>
                  <button
                    type="button"
                    className="button small group-discard-button"
                    onClick={close}
                  >
                    {t("tenant.group.configuration.discard.confirm")}
                  </button>
                </div>
              </InlineConfirmation>
            ) : null}

            <footer className={`group-drawer-footer ${styles.footer}`}>
              <span aria-live="polite" ref={saveResult} tabIndex={-1}>
                {bindingDirty && (saveBlocked || formBlockers.length)
                  ? readinessBlockers[0]
                  : t(
                      dirty
                        ? "tenant.group.configuration.footer.unsaved"
                        : saveSuccess || historyNotice || about.done
                          ? "tenant.group.configuration.footer.saved"
                          : "tenant.group.configuration.footer.clean",
                    )}
              </span>
              <div>
                <button
                  type="button"
                  className="button secondary"
                  onClick={requestClose}
                >
                  {t("common.actions.close")}
                </button>
                {canConfigure ? (
                  <button
                    type="submit"
                    form="group-setup-form"
                    className="button primary"
                    disabled={!busySaving && !canSave}
                    {...busyButton(busySaving)}
                  >
                    {t(
                      busySaving
                        ? "tenant.group.configuration.footer.saving"
                        : bindingDirty && isOn && savedForm?.state !== "ACTIVE"
                          ? "tenant.group.configuration.footer.saveActivate"
                          : "tenant.group.configuration.footer.save",
                    )}
                  </button>
                ) : null}
              </div>
            </footer>
          </>
        )}
      </RecordSheet>
    </RecordPage>
  );
}

/** One plain step: what it answers, then its fields. */
function Step({
  children,
  hue,
  icon,
  id,
  title,
}: {
  children: ReactNode;
  hue: Hue;
  icon: IconName;
  id: string;
  title: string;
}) {
  return (
    <section className={styles.step} aria-labelledby={`${id}-title`}>
      <IconTile hue={hue} icon={icon} />
      <div>
        <h3 id={`${id}-title`}>{title}</h3>
        {children}
      </div>
    </section>
  );
}

function Block({
  action,
  children,
  id,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  id: string;
  title: string;
}) {
  return (
    <section className={styles.block} aria-labelledby={id}>
      <div className={styles.blockHead}>
        <h3 id={id}>{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function SenderPreview({
  placement,
  prefix,
}: {
  placement: "HEADER" | "FOOTER" | "OFF";
  prefix: string;
}) {
  const { t } = useI18n();
  const name = `${prefix || t("tenant.group.configuration.defaultAgentPrefix")} ${t("tenant.group.configuration.messages.previewAgent")}`;
  return (
    <div className="group-agent-preview group-config-wide" aria-live="polite">
      <small>{t("tenant.group.configuration.messages.preview")}</small>
      <div dir="auto">
        {placement === "HEADER" ? <b>{name}</b> : null}
        <span>{t("tenant.group.configuration.messages.previewMessage")}</span>
        {placement === "FOOTER" ? <b>{name}</b> : null}
      </div>
    </div>
  );
}
