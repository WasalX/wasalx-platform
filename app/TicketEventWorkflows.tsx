"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  parseTicketEventFlow,
  ticketEvents,
  type TicketEvent,
  type TicketEventDefinition,
} from "../packages/core/src/ticket-event-flow.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
  operatorResponseFailure,
} from "../lib/operator-ui.ts";
import { automationDraftKey } from "../lib/automation-drafts.ts";
import { formatList, formatNumber } from "../lib/i18n/format.ts";
import { useI18n } from "./I18nProvider.tsx";
import {
  InlineConfirmation,
  useEditorEscape,
  useEditorReturnFocus,
} from "./ModalDialog.tsx";
import {
  TicketEventEditor,
  TicketEventPreviewPanel,
} from "./TicketEventEditor.tsx";
import { EmptyNote, IconTile, Tag } from "./design-system/kit.tsx";
import { Button } from "./design-system/primitives.tsx";
import { MarketingIcon } from "./MarketingIcon.tsx";
import { Choices } from "./event-rules/Choices.tsx";
import styles from "./event-rules/EventRules.module.css";
import { RuleCard } from "./event-rules/RuleCard.tsx";
import {
  RuleGroups,
  ruleUse,
  type Binding,
  type BindingDraft,
  type Configuration,
  type Row,
} from "./event-rules/RuleGroups.tsx";
import {
  ruleProblem,
  ticketEventStarter,
  type RuleProblem,
} from "./event-rules/rule-shape.ts";

type Draft = {
  definition: TicketEventDefinition;
  sourceId?: string;
  sourceEvent: TicketEvent;
  storageKey: string;
  initial: string;
  recoveryWritable: boolean;
};
type Props = {
  active: boolean;
  flows: Row[];
  canWrite: boolean;
  recoveryScope: string;
  mutationHeaders: Record<string, string>;
  onFlow: (row: Row) => void;
  nextCursor: string | null;
  loadingMore: boolean;
  paginationError: string | null;
  loadMore: () => void;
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

/** The newest loaded version of every rule, in catalogue order. */
function familyLeads(rows: readonly Row[]) {
  const leads = new Map<string, Row>();
  for (const row of rows) {
    const family = String(row.family_id);
    const lead = leads.get(family);
    if (!lead || Number(row.version) > Number(lead.version))
      leads.set(family, row);
  }
  return [...leads.values()];
}

export function TicketEventWorkflows({
  active,
  flows,
  canWrite,
  recoveryScope,
  mutationHeaders,
  onFlow,
  nextCursor,
  loadingMore,
  paginationError,
  loadMore,
}: Props) {
  const { t, locale } = useI18n();
  const id = useId();
  const [configuration, setConfiguration] = useState<Configuration | null>(
    null,
  );
  const [configurationError, setConfigurationError] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<Row | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [definitions, setDefinitions] = useState<
    Record<string, TicketEventDefinition | null>
  >({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [discard, setDiscard] = useState(false);
  const [publish, setPublish] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [groupId, setGroupId] = useState("");
  const [event, setEvent] = useState<TicketEvent>("reference_received");
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [bindingDraft, setBindingDraft] = useState<BindingDraft | null>(null);
  const intents = useRef(new Map<string, string>());
  const rememberEditorFocus = useEditorReturnFocus(draft !== null);
  const draftRef = useRef<HTMLDivElement>(null);
  const requestBusy = useRef(false);
  const rows = flows.filter(isTicketEventFlowRow);
  const selected = selectedId;
  const selectedDetail =
    detail && String(detail.flow_version_id) === selected ? detail : null;
  const members =
    configuration?.members.map((member) => ({
      id: member.id,
      label: member.display_name,
    })) ?? [];
  const read = useCallback(
    async <T,>(url: string, signal?: AbortSignal): Promise<T> => {
      const response = await fetch(url, { cache: "no-store", signal });
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          t("eventRules.loadFailed"),
          locale,
        );
      return response.json() as Promise<T>;
    },
    [locale, t],
  );
  const fetchDetail = useCallback(
    async (flowId: string, signal?: AbortSignal) => {
      const row = await read<Row>(
        `/api/bot-flows/${encodeURIComponent(flowId)}`,
        signal,
      );
      const definition = parseTicketEventFlow(row.definition);
      if (String(row.flow_version_id) !== flowId)
        throw new Error(t("eventRules.loadFailed"));
      return { ...row, kind: "TICKET_EVENT", event: definition.event };
    },
    [read, t],
  );
  useEffect(() => {
    if (!active || configuration) return;
    const controller = new AbortController();
    void read<Configuration>("/api/bot-flows/ticket-events", controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setConfiguration(value);
          setConfigurationError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setConfigurationError(true);
      });
    return () => controller.abort();
  }, [active, configuration, read]);
  useEffect(() => {
    if (!active || !selected) return;
    const controller = new AbortController();
    void fetchDetail(selected, controller.signal)
      .then((row) => {
        if (!controller.signal.aborted) {
          setDetail(row);
          setDetailError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setDetailError(true);
      });
    return () => controller.abort();
  }, [active, fetchDetail, selected]);
  const draftText = draft ? JSON.stringify(draft.definition) : "";
  const dirty =
    Boolean(draft && draftText !== draft.initial) || bindingDraft !== null;
  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  useEffect(() => {
    if (!draft?.recoveryWritable) return;
    const timer = window.setTimeout(() => {
      try {
        parseTicketEventFlow(JSON.parse(draftText));
        window.localStorage.setItem(draft.storageKey, draftText);
      } catch {
        /* Keep the last valid recovery copy; incomplete edits remain in memory. */
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [draft?.recoveryWritable, draft?.storageKey, draftText]);
  // The list describes each rule by its newest loaded version; the catalogue has no steps.
  const wanted = active
    ? familyLeads(rows)
        .map((row) => String(row.flow_version_id))
        .filter((versionId) => !Object.hasOwn(definitions, versionId))
        .slice(0, 5)
        .join(",")
    : "";
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    void Promise.all(
      wanted.split(",").map((versionId) =>
        fetchDetail(versionId, controller.signal).then(
          (row) =>
            [versionId, parseTicketEventFlow((row as Row).definition)] as const,
          () => [versionId, null] as const,
        ),
      ),
    ).then((loaded) => {
      if (!controller.signal.aborted)
        setDefinitions((known) => ({
          ...known,
          ...Object.fromEntries(loaded),
        }));
    });
    return () => controller.abort();
  }, [fetchDetail, wanted]);
  function focusSoon(elementId: string) {
    window.requestAnimationFrame(() =>
      document.getElementById(elementId)?.focus(),
    );
  }
  function showError(problem: unknown) {
    setError(
      operatorFailureMessage(problem, t("common.errors.generic"), locale),
    );
  }
  async function refreshConfiguration() {
    try {
      setConfiguration(
        await read<Configuration>("/api/bot-flows/ticket-events"),
      );
      setConfigurationError(false);
    } catch (problem) {
      setConfigurationError(true);
      showError(problem);
    }
  }
  async function post<T>(url: string, body: unknown): Promise<T> {
    const intent = JSON.stringify([url, body]);
    const key = intents.current.get(intent) ?? crypto.randomUUID();
    intents.current.set(intent, key);
    const response = await fetch(url, {
      method: "POST",
      headers: { ...mutationHeaders, "idempotency-key": key },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw await operatorResponseFailure(
        response,
        t("eventRules.saveFailed"),
        locale,
      );
    const result = (await response.json()) as T;
    intents.current.delete(intent);
    return result;
  }
  function openDraft(definition: TicketEventDefinition, sourceId?: string) {
    const storageKey = automationDraftKey(
      "ticket-event",
      recoveryScope,
      sourceId ?? `new:${definition.event}`,
    );
    let recovered = definition,
      recoveryWritable = true;
    setNotice("");
    setError("");
    try {
      const stored = window.localStorage.getItem(storageKey);
      if (stored) {
        recovered = parseTicketEventFlow(JSON.parse(stored));
        setNotice(t("eventRules.recovered"));
      }
    } catch {
      recoveryWritable = false;
      setNotice(t("eventRules.recoveryUnavailable"));
    }
    rememberEditorFocus(
      sourceId ? `ticket-event-version-${sourceId}` : undefined,
    );
    setDraft({
      definition: recovered,
      sourceId,
      sourceEvent: definition.event,
      storageKey,
      initial: JSON.stringify(definition),
      recoveryWritable,
    });
    focusSoon(`${id}-title`);
  }
  function closeDraft() {
    if (draft?.recoveryWritable)
      try {
        window.localStorage.removeItem(draft.storageKey);
      } catch {
        /* The editor can still close. */
      }
    setDraft(null);
    setDiscard(false);
  }
  function requestClose() {
    if (!draft || saving) return;
    if (draftText === draft.initial) closeDraft();
    else setDiscard(true);
  }
  useEditorEscape(draftRef, requestClose, {
    active: draft !== null,
    disabled: saving,
  });
  function checkMembers(definition: TicketEventDefinition) {
    if (
      definition.permission?.mode === "SPECIFIC" &&
      (!configuration ||
        definition.permission.memberIds.some(
          (member) =>
            !configuration.members.some((option) => option.id === member),
        ))
    ) {
      throw operatorLocalFailure(t("eventRules.problem.membersUnavailable"));
    }
  }
  async function saveDraft(event: FormEvent) {
    event.preventDefault();
    if (!canWrite || !draft || requestBusy.current) return;
    let definition: TicketEventDefinition;
    try {
      definition = parseTicketEventFlow(draft.definition);
      checkMembers(definition);
    } catch {
      const problem: RuleProblem =
        ruleProblem(
          draft.definition,
          members.map((member) => member.id),
        ) ?? "paths";
      setError(t(`eventRules.problem.${problem}`));
      return;
    }
    requestBusy.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const sameFamily =
        draft.sourceId && draft.sourceEvent === definition.event;
      const result = await post<{ id: string }>(
        sameFamily
          ? `/api/bot-flows/${encodeURIComponent(draft.sourceId!)}/clone`
          : "/api/bot-flows",
        definition,
      );
      // Acknowledged save is not repeated if the subsequent read fails.
      closeDraft();
      setSelectedId(result.id);
      setNotice(t("eventRules.saved"));
      try {
        const row = await fetchDetail(result.id);
        setDetail(row);
        onFlow(row);
      } catch {
        setDetailError(true);
        setError(t("eventRules.savedReload"));
      }
    } catch (problem) {
      showError(problem);
    } finally {
      requestBusy.current = false;
      setSaving(false);
    }
  }
  async function publishDraft() {
    if (!canWrite || !selectedDetail || requestBusy.current) return;
    requestBusy.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const definition = parseTicketEventFlow(selectedDetail.definition);
      checkMembers(definition);
      if (!Object.hasOwn(selectedDetail, "active_flow_version_id"))
        throw new Error("Missing activation context");
      const result = await post<{
        flowVersionId: string;
        retiredFlowVersionId: string | null;
        revision: number;
      }>(`/api/bot-flows/${encodeURIComponent(selected)}/activate`, {
        expectedRevision: Number(selectedDetail.revision),
        expectedActiveFlowVersionId:
          selectedDetail.active_flow_version_id ?? null,
      });
      setPublish(false);
      setNotice(t("eventRules.published"));
      setGroupsOpen(true);
      const acknowledged = {
        ...selectedDetail,
        state: "ACTIVE",
        revision: result.revision,
        active_flow_version_id: result.flowVersionId,
      };
      setDetail(acknowledged);
      onFlow(acknowledged);
      try {
        const row = await fetchDetail(result.flowVersionId);
        setDetail(row);
        onFlow(row);
        if (result.retiredFlowVersionId)
          onFlow(await fetchDetail(result.retiredFlowVersionId));
      } catch {
        setError(t("eventRules.publishedReload"));
      }
    } catch (problem) {
      showError(problem);
    } finally {
      requestBusy.current = false;
      setSaving(false);
    }
  }
  const saved = configuration?.bindings.find(
    (item) =>
      item.event === event && item.whatsapp_group_id === (groupId || null),
  );
  const binding: BindingDraft = bindingDraft ?? {
    groupId: groupId || null,
    event,
    mode: saved?.mode ?? (groupId ? "INHERIT" : "OFF"),
    flowVersionId: saved?.flow_version_id ?? null,
    expectedRevision: Number(saved?.revision ?? 0),
  };
  async function saveBinding(event: FormEvent) {
    event.preventDefault();
    if (!canWrite || !bindingDraft || !configuration || requestBusy.current)
      return;
    requestBusy.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await post<{ id: string; revision: number }>(
        "/api/bot-flows/ticket-events",
        bindingDraft,
      );
      const saved: Binding = {
        id: result.id,
        revision: result.revision,
        event: bindingDraft.event,
        whatsapp_group_id: bindingDraft.groupId,
        mode: bindingDraft.mode,
        flow_version_id: bindingDraft.flowVersionId,
      };
      setConfiguration({
        ...configuration,
        bindings: [
          ...configuration.bindings.filter(
            (item) =>
              item.event !== saved.event ||
              item.whatsapp_group_id !== saved.whatsapp_group_id,
          ),
          saved,
        ],
      });
      setBindingDraft(null);
      setGroupsOpen(false);
      setNotice(t("eventRules.groups.saved"));
    } catch (problem) {
      showError(problem);
    } finally {
      requestBusy.current = false;
      setSaving(false);
    }
  }
  let selectedDefinition: TicketEventDefinition | null = null;
  try {
    if (selectedDetail)
      selectedDefinition = parseTicketEventFlow(selectedDetail.definition);
  } catch {
    /* Fail closed while loading an invalid version. */
  }

  function reloadVersion() {
    void fetchDetail(selected)
      .then((row) => {
        setDetail(row);
        setDetailError(false);
        setError("");
        onFlow(row);
      })
      .catch(showError);
  }
  function openRule(row: Row) {
    if (bindingDraft) {
      setError(t("eventRules.groups.saveFirst"));
      return;
    }
    setNotice("");
    setError("");
    setSelectedId(String(row.flow_version_id));
    setDetailError(false);
    setEvent(row.event as TicketEvent);
    setGroupId("");
    setGroupsOpen(false);
    focusSoon(`${id}-title`);
  }
  function closeRule() {
    const family = String(selectedRow?.family_id ?? "");
    setNotice("");
    setError("");
    setSelectedId("");
    setDetail(null);
    focusSoon(`${id}-rule-${family}`);
  }
  function sentence(row: Row) {
    const when = t(`eventRules.clause.${String(row.event)}`);
    const definition = definitions[String(row.flow_version_id)];
    if (!definition) return t("eventRules.sentence.when", { event: when });
    const types = [
      ...new Set(
        definition.nodes
          .map((node) => node.type)
          .filter((type) => type !== "condition" && type !== "end"),
      ),
    ];
    return t(
      definition.nodes.some((node) => node.type === "condition")
        ? "eventRules.sentence.checked"
        : "eventRules.sentence",
      {
        event: when,
        actions: types.length
          ? formatList(
              types.map((type) => t(`eventRules.clause.${type}`)),
              locale,
            )
          : t("eventRules.clause.nothing"),
      },
    );
  }

  const selectedRow = rows.find(
    (row) => String(row.flow_version_id) === selected,
  );
  const familyId = String(
    selectedDetail?.family_id ?? selectedRow?.family_id ?? "",
  );
  const versions = rows
    .filter((row) => String(row.family_id) === familyId)
    .sort((first, second) => Number(second.version) - Number(first.version));
  const stateTag = (state: unknown) => (
    <Tag
      filled
      hue={state === "ACTIVE" ? "teal" : state === "DRAFT" ? "amber" : "gray"}
    >
      {t(`eventRules.state.${String(state)}`)}
    </Tag>
  );
  const versionLabel = (row: Row) =>
    t("eventRules.version", {
      version: formatNumber(Number(row.version), locale),
    });
  const feedback = (
    <>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      ) : null}
      {configurationError ? (
        <div className={styles.error} role="alert">
          <p>{t("eventRules.loadFailed")}</p>
          <Button onClick={() => void refreshConfiguration()}>
            {t("automation.common.reload")}
          </Button>
        </div>
      ) : null}
    </>
  );
  const groups = (rule?: { familyId: string; versionId: string }) => (
    <RuleGroups
      binding={binding}
      canWrite={canWrite}
      configuration={configuration}
      configurationError={configurationError}
      dirty={bindingDraft !== null}
      event={event}
      familyId={rule?.familyId}
      groupId={groupId}
      moreVersions={nextCursor !== null}
      onCancel={() => {
        setBindingDraft(null);
        setGroupsOpen(false);
      }}
      onChange={setBindingDraft}
      onEvent={setEvent}
      onGroup={setGroupId}
      onOpen={() => setGroupsOpen(true)}
      onReload={() => void refreshConfiguration()}
      onSave={saveBinding}
      open={groupsOpen || bindingDraft !== null}
      rows={rows}
      saving={saving}
      shownVersionId={rule?.versionId}
    />
  );
  const loadMoreVersions = (
    <>
      {paginationError ? (
        <p className={styles.error} role="alert">
          {paginationError}
        </p>
      ) : null}
      {nextCursor ? (
        <Button disabled={loadingMore || saving} onClick={loadMore}>
          {t(loadingMore ? "bot.flows.loadingMore" : "bot.flows.loadMore")}
        </Button>
      ) : null}
    </>
  );

  if (draft)
    return (
      <div className={styles.workspace} data-event-rule-draft="" ref={draftRef}>
        <header className={styles.head}>
          <h2 id={`${id}-title`} tabIndex={-1}>
            {t(draft.sourceId ? "eventRules.draft.edit" : "eventRules.new")}
          </h2>
          <div className={styles.buttons}>
            <Button disabled={saving} onClick={requestClose}>
              {t("automation.common.cancel")}
            </Button>
            <Button
              disabled={!canWrite || saving}
              form={`${id}-draft`}
              type="submit"
              variant="primary"
            >
              {t(saving ? "bot.command.saving" : "eventRules.save")}
            </Button>
          </div>
        </header>
        {discard ? (
          <InlineConfirmation
            aria-labelledby={`${id}-discard-title`}
            busy={saving}
            cancel={() => setDiscard(false)}
            className={styles.confirm}
          >
            <h4 id={`${id}-discard-title`}>{t("eventRules.discard")}</h4>
            <div className={styles.buttons}>
              <Button
                data-inline-confirm-initial-focus
                onClick={() => setDiscard(false)}
              >
                {t("bot.editor.keepEditing")}
              </Button>
              <Button onClick={closeDraft} variant="danger">
                {t("bot.editor.discard")}
              </Button>
            </div>
          </InlineConfirmation>
        ) : null}
        {feedback}
        <form
          className={styles.stack}
          id={`${id}-draft`}
          noValidate
          onSubmit={saveDraft}
        >
          <label className={styles.field} htmlFor={`${id}-name`}>
            <span className={styles.label}>{t("eventRules.name")}</span>
            <input
              dir="auto"
              disabled={!canWrite || saving}
              id={`${id}-name`}
              maxLength={160}
              name={`${id}-name`}
              onChange={(change) =>
                setDraft({
                  ...draft,
                  definition: {
                    ...draft.definition,
                    name: change.target.value,
                  },
                })
              }
              required
              value={draft.definition.name}
            />
          </label>
          <TicketEventEditor
            definition={draft.definition}
            onChange={(definition) => setDraft({ ...draft, definition })}
            disabled={!canWrite || saving}
            memberOptions={members}
          />
        </form>
        <TicketEventPreviewPanel
          definition={draft.definition}
          memberOptions={members}
        />
      </div>
    );

  if (selected)
    return (
      <div className={styles.workspace} data-event-rule="">
        <button
          className={styles.back}
          disabled={saving || publish}
          onClick={closeRule}
          type="button"
        >
          <MarketingIcon name="chevronstart" />
          {t("eventRules.title")}
        </button>
        <header className={styles.head}>
          <div className={styles.headText}>
            <h2 dir="auto" id={`${id}-title`} tabIndex={-1}>
              {String(selectedDetail?.name ?? selectedRow?.name ?? "")}
            </h2>
            {selectedDetail ? stateTag(selectedDetail.state) : null}
          </div>
          {canWrite && selectedDefinition && selectedDetail ? (
            <div className={styles.buttons}>
              <Button
                disabled={saving || publish}
                id={`${id}-edit`}
                onClick={() => openDraft(selectedDefinition, selected)}
              >
                {t("eventRules.edit")}
              </Button>
              {selectedDetail.state === "DRAFT" ? (
                <Button
                  disabled={
                    saving ||
                    !configuration ||
                    !Object.hasOwn(selectedDetail, "active_flow_version_id")
                  }
                  onClick={() => setPublish(true)}
                  variant="primary"
                >
                  {t("eventRules.publish")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </header>
        {feedback}
        {publish ? (
          <InlineConfirmation
            aria-labelledby={`${id}-publish-title`}
            busy={saving}
            cancel={() => {
              if (!saving) setPublish(false);
            }}
            className={styles.confirm}
          >
            <h4 id={`${id}-publish-title`}>{t("eventRules.publish.title")}</h4>
            <p>{t("eventRules.publish.help")}</p>
            <div className={styles.buttons}>
              <Button
                data-inline-confirm-initial-focus
                disabled={saving}
                onClick={() => setPublish(false)}
              >
                {t("automation.common.cancel")}
              </Button>
              <Button
                disabled={saving}
                onClick={() => void publishDraft()}
                variant="primary"
              >
                {t("eventRules.publish")}
              </Button>
            </div>
          </InlineConfirmation>
        ) : null}
        {selectedDefinition && selectedDetail ? (
          <>
            <Fragment key={selected}>
              <TicketEventEditor
                definition={selectedDefinition}
                onChange={() => {}}
                disabled
                memberOptions={members}
              />
              <TicketEventPreviewPanel
                definition={selectedDefinition}
                memberOptions={members}
              />
            </Fragment>
            {groups({ familyId, versionId: selected })}
            <RuleCard
              action={
                <Button disabled={saving || publish} onClick={reloadVersion}>
                  {t("automation.common.reload")}
                </Button>
              }
              title={t("eventRules.versions")}
            >
              <ul className={styles.rows} role="list">
                {versions.map((row) => (
                  <li key={String(row.flow_version_id)}>
                    <button
                      aria-current={
                        String(row.flow_version_id) === selected
                          ? "true"
                          : undefined
                      }
                      className={styles.version}
                      disabled={saving || publish}
                      id={`ticket-event-version-${String(row.flow_version_id)}`}
                      onClick={() => {
                        setSelectedId(String(row.flow_version_id));
                        setDetailError(false);
                      }}
                      type="button"
                    >
                      <span>
                        <b>{versionLabel(row)}</b>
                        <small dir="auto">{String(row.name)}</small>
                      </span>
                      {stateTag(row.state)}
                    </button>
                  </li>
                ))}
              </ul>
              {loadMoreVersions}
            </RuleCard>
          </>
        ) : (
          <div className={styles.stack}>
            <p role={detailError ? "alert" : "status"}>
              {t(detailError ? "eventRules.loadFailed" : "bot.loading")}
            </p>
            {detailError ? (
              <Button className={styles.start} onClick={reloadVersion}>
                {t("automation.common.reload")}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    );

  const leads = familyLeads(rows);
  return (
    <div className={styles.workspace} data-event-rules="">
      <header className={styles.head}>
        <h2 id={`${id}-title`} tabIndex={-1}>
          {t("eventRules.title")}
        </h2>
        {canWrite ? (
          <Choices
            align="end"
            disabled={saving}
            id={`${id}-new-rule`}
            label={t("eventRules.new")}
            onChoose={(value) =>
              openDraft(ticketEventStarter(value as TicketEvent, t))
            }
            options={ticketEvents.map((value) => ({
              value,
              label: t(`eventRules.event.${value}`),
            }))}
            variant="primary"
          />
        ) : null}
      </header>
      {feedback}
      {leads.length ? (
        <ul className={styles.list} role="list">
          {leads.map((row) => {
            const family = String(row.family_id);
            const use = configuration
              ? ruleUse(configuration, rows, row.event as TicketEvent, family)
              : null;
            const on = use && (use.everywhere || use.groups.length > 0);
            return (
              <li key={family}>
                <IconTile
                  icon={
                    row.event === "ticket_closed"
                      ? "check"
                      : row.event === "before_agent_reply"
                        ? "reply"
                        : row.event === "quoted_command"
                          ? "bolt"
                          : "message"
                  }
                />
                <span className={styles.rowText}>
                  <button
                    id={`${id}-rule-${family}`}
                    onClick={() => openRule(row)}
                    type="button"
                  >
                    <bdi>{String(row.name)}</bdi>
                  </button>
                  <small>{sentence(row)}</small>
                </span>
                <span className={styles.rowEnd}>
                  {on ? (
                    <small>
                      {use.everywhere
                        ? t("eventRules.groups.all")
                        : formatList(use.groups, locale)}
                    </small>
                  ) : null}
                  {on ? (
                    <Tag filled hue="teal" icon="check">
                      {t("eventRules.on")}
                    </Tag>
                  ) : use?.known ? (
                    <Tag filled>{t("eventRules.off")}</Tag>
                  ) : null}
                  {row.state === "DRAFT" ? stateTag(row.state) : null}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className={styles.list}>
          <EmptyNote
            icon="bolt"
            title={t(
              nextCursor ? "eventRules.emptyLoaded" : "eventRules.empty",
            )}
          />
        </div>
      )}
      {loadMoreVersions}
      {groups()}
    </div>
  );
}
