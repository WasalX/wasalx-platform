"use client";

import { lazy, Suspense, useCallback, useEffect, useState, type SetStateAction } from "react";
import { type Row, type SupportTeam, type SupportOwner, type BotMediaAsset, State, formatTime, isolate } from "../shared";
import { NODE_TYPES, nodeForType, nextNodeId, nodeTitle, nodeDescription, workflowStepLabel } from "./flow-model";
import { BotFlowEntrySettings } from "./FlowSettings";
import { BotNodeEditor } from "./StepForm";
import { useI18n } from "../../I18nProvider";
import { ModalDialog } from "../../ModalDialog";
import { formatNumber } from "../../../lib/i18n/format";
import { operatorFailureMessage } from "../../../lib/operator-ui";
import { canRemoveWorkflowNode, serializeWorkflowDraftRecovery, workflowExecutionOverlays, type WorkflowPresentation } from "../../../lib/workflow-graph";
import { defaultBotKeepOpenPolicy, MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES, parseBotFlow, type BotFlowDefinition, type BotFlowNode } from "../../../packages/core/src/bot-flow";
export const WorkflowCanvas = lazy(() => import("../../WorkflowCanvas").then((module) => ({ default: module.WorkflowCanvas })));

export function FlowEditor({
  value,
  setValue,
  presentation,
  setPresentation,
  executionOverlays,
  executionRows,
  executionId,
  setExecutionId,
  executionLoading,
  executionError,
  actions,
  mediaAssets,
  uploadMediaAsset,
  supportTeams,
  supportOwners,
  cancel,
  save,
  saving,
  storageKey,
  initialSnapshot,
}: {
  value: BotFlowDefinition;
  setValue: (value: SetStateAction<BotFlowDefinition>) => void;
  presentation: WorkflowPresentation;
  setPresentation: (value: SetStateAction<WorkflowPresentation>) => void;
  executionOverlays: ReturnType<typeof workflowExecutionOverlays>;
  executionRows: Row[];
  executionId: string;
  setExecutionId: (id: string) => void;
  executionLoading: boolean;
  executionError: boolean;
  actions: Row[];
  mediaAssets:BotMediaAsset[];
  uploadMediaAsset:(file:File,replacedAssetId?:string)=>Promise<BotMediaAsset|null>;
  supportTeams: SupportTeam[];
  supportOwners: SupportOwner[];
  cancel: () => void;
  save: () => void;
  saving: boolean;
  storageKey: string;
  initialSnapshot: string;
}) {
  const { locale, t } = useI18n();
  const [newType, setNewType] = useState<BotFlowNode["type"]>("send_text");
  const [direction, setDirection] = useState<"auto" | "ltr" | "rtl">("auto");
  const [savedSnapshot, setSavedSnapshot] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const serializedValue = serializeWorkflowDraftRecovery(value, presentation);
  let parsed: BotFlowDefinition | null = null;
  let error = "";
  let entryError = false;
  try {
    parsed = parseBotFlow(value);
  } catch (problem) {
    entryError = problem instanceof Error && /entry command/iu.test(problem.message);
    const pause = value.keepOpenPolicy?.humanReplyPauseMinutes;
    const resend = value.welcomeResendMinutes;
    const invalidReturn = value.nodes.some(node => node.type === "handoff" && node.mainMenuReturn &&
      (!value.keepOpenPolicy?.mainMenu || !node.mainMenuReturn.label || node.mainMenuReturn.label !== node.mainMenuReturn.label.trim() || [...node.mainMenuReturn.label].length > 20));
    error = pause !== undefined && pause !== null && (!Number.isInteger(pause) || pause < 1 || pause > MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES)
      ? t("bot.keepOpen.minutesError", { min: formatNumber(1, locale), max: formatNumber(MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES, locale) })
      : resend != null && (!Number.isInteger(resend) || resend < 1 || resend > 1440)
        ? t("bot.welcome.minutesError", { min: formatNumber(1, locale), max: formatNumber(1440, locale) })
        : resend != null && value.nodes.find(node => node.id === value.start)?.type !== "choice"
          ? t("bot.welcome.choiceRequired")
          : invalidReturn ? t("bot.mainMenu.labelError", { min: formatNumber(1, locale), max: formatNumber(20, locale) })
          : entryError ? t("bot.entry.invalid", { min: formatNumber(1, locale), max: formatNumber(10, locale), length: formatNumber(80, locale) })
          : value.mainMenuNodeId != null && value.nodes.find(node => node.id === value.mainMenuNodeId)?.type !== "choice" ? t("bot.mainMenu.destinationError")
          : operatorFailureMessage(problem, t("bot.errors.flowInvalid"));
  }
  // Functional update: an async media upload must not overwrite edits made while it was in flight.
  const replace = (node: BotFlowNode) =>
    setValue((current) => ({
      ...current,
      nodes: current.nodes.map((item) => (item.id === node.id ? node : item)),
    }));
  const move = (index: number, offset: number) => {
    const nodes = [...value.nodes];
    const target = index + offset;
    if (target < 0 || target >= nodes.length) return;
    [nodes[index], nodes[target]] = [nodes[target]!, nodes[index]!];
    setValue({ ...value, nodes });
  };
  useEffect(() => {
    const timer = window.setTimeout(() => {
      // Blocked site storage only disables local draft recovery; it must not break editing.
      try { window.localStorage.setItem(storageKey, serializedValue); setSavedSnapshot(serializedValue); } catch { /* recovery unavailable */ }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [serializedValue, storageKey]);
  const add = (type = newType) => {
    const id = nextNodeId(value.nodes);
    const fallback = value.nodes.at(-1)?.id ?? id;
    setValue({
      ...value,
      nodes: [...value.nodes, nodeForType(type, id, fallback, actions,mediaAssets, t)],
    });
  };
  const focusNode = useCallback((nodeId: string) => {
    const target = document.getElementById(`bot-node-${nodeId}`);
    target?.scrollIntoView({ behavior: "auto", block: "center" });
    target?.querySelector<HTMLElement>("select, input, textarea, button")?.focus({ preventScroll: true });
  }, []);
  const canvasNodeTitle = useCallback((type: BotFlowNode["type"]) => nodeTitle(type, t), [t]);
  const canvasStepLabel = useCallback((nodeId: string) => workflowStepLabel(nodeId, { nodes: value.nodes }, "start", locale, t), [value.nodes, locale, t]);
  const canvasNodeDescription = useCallback((node: BotFlowNode) => nodeDescription(node, locale, t, supportTeams, value.nodes), [locale, t, supportTeams, value.nodes]);
  const setCanvasNodePosition = useCallback((nodeId: string, position: { x: number; y: number }) => {
    setPresentation((current) => {
      const previous = current.nodePositions[nodeId];
      return previous?.x === position.x && previous.y === position.y
        ? current
        : { nodePositions: { ...current.nodePositions, [nodeId]: position } };
    });
  }, [setPresentation]);
  return (
    <form
      className="panel bot-flow-editor"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div className="panel-heading">
        <div>
          <h2 id="bot-flow-editor-title" tabIndex={-1}>{t("bot.editor.title")}</h2>
          <p>{t("bot.editor.help")}</p>
        </div>
        <div className="workflow-draft-state"><State value={parsed ? "VALID" : "NEEDS_ATTENTION"} /><small aria-hidden="true">{t(savedSnapshot === serializedValue ? "bot.editor.localSaved" : "bot.editor.localSaving")}</small><span className="sr-only" role="status" aria-live="polite">{savedSnapshot === serializedValue ? t("bot.editor.draftSaved") : ""}</span></div>
      </div>
      <div
        className="bot-editor-layout"
        dir={direction === "auto" ? undefined : direction}
      >
        <fieldset className="bot-flow-settings">
          <legend>{t("bot.editor.settings")}</legend>
          <div className="bot-form-grid">
            <label htmlFor="bot-flow-name">
              {t("bot.editor.name")}
              <input
                id="bot-flow-name"
                name="flow_name"
                required
                maxLength={160}
                dir="auto"
                value={value.name}
                onChange={(event) =>
                  setValue({ ...value, name: event.target.value })
                }
              />
            </label>
            <label htmlFor="bot-flow-start">
              {t("bot.editor.firstStep")}
              <select
                id="bot-flow-start"
                name="flow_start"
                required
                value={value.start}
                onChange={(event) =>
                  setValue({ ...value, start: event.target.value })
                }
              >
                {value.nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {workflowStepLabel(node.id, value, "start", locale, t)}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="bot-flow-max-steps">
              {t("bot.editor.maxSteps")}
              <input
                id="bot-flow-max-steps"
                name="max_steps"
                required
                type="number"
                min={1}
                max={100}
                inputMode="numeric"
                value={value.maxSteps}
                onChange={(event) =>
                  setValue({ ...value, maxSteps: Number(event.target.value) })
                }
              />
              <small>
                {t("bot.editor.maxStepsHelp")}
              </small>
            </label>
            <label htmlFor="bot-flow-direction">
              {t("bot.editor.direction")}
              <select
                id="bot-flow-direction"
                name="editing_direction"
                value={direction}
                onChange={(event) =>
                  setDirection(event.target.value as "auto" | "ltr" | "rtl")
                }
              >
                <option value="auto">{t("bot.editor.directionAuto")}</option>
                <option value="ltr">{t("bot.editor.directionLtr")}</option>
                <option value="rtl">{t("bot.editor.directionRtl")}</option>
              </select>
              <small>
                {t("bot.editor.directionHelp")}
              </small>
            </label>
          </div>
        </fieldset>
        <fieldset className="bot-flow-settings" disabled={saving}>
          <legend>{t("bot.keepOpen.title")}</legend>
          <div className="bot-form-grid">
            <label className="bot-form-wide" htmlFor="bot-keep-open-mode">
              {t("bot.keepOpen.mode")}
              <select id="bot-keep-open-mode" name="keep_open_mode" aria-describedby="bot-keep-open-help" value={value.keepOpenPolicy ? "enabled" : "existing"} onChange={event => {
                const next = { ...value };
                if (event.target.value === "enabled") next.keepOpenPolicy = defaultBotKeepOpenPolicy();
                else delete next.keepOpenPolicy;
                setValue(next);
              }}>
                <option value="existing">{t("bot.keepOpen.existing")}</option>
                <option value="enabled">{t("bot.keepOpen.enabled")}</option>
              </select>
              <small id="bot-keep-open-help">{t(value.keepOpenPolicy ? "bot.keepOpen.help" : "bot.keepOpen.existingHelp")}</small>
            </label>
            {value.keepOpenPolicy ? <>
              <label htmlFor="bot-keep-open-return">
                {t("bot.keepOpen.return")}
                <select id="bot-keep-open-return" name="bot_return" aria-describedby="bot-keep-open-return-help" value={value.keepOpenPolicy.humanReplyPauseMinutes === null ? "off" : "on"} onChange={event => setValue({ ...value, keepOpenPolicy: { ...value.keepOpenPolicy!, humanReplyPauseMinutes: event.target.value === "off" ? null : defaultBotKeepOpenPolicy().humanReplyPauseMinutes } })}>
                  <option value="on">{t("bot.keepOpen.returnOn")}</option>
                  <option value="off">{t("bot.keepOpen.returnOff")}</option>
                </select>
                <small id="bot-keep-open-return-help">{t(value.keepOpenPolicy.humanReplyPauseMinutes === null ? "bot.keepOpen.returnOffHelp" : "bot.keepOpen.returnHelp")}</small>
              </label>
              {value.keepOpenPolicy.humanReplyPauseMinutes !== null ? <label htmlFor="bot-keep-open-minutes">
                {t("bot.keepOpen.minutes")}
                <input id="bot-keep-open-minutes" name="human_reply_pause_minutes" type="number" inputMode="numeric" min={1} max={MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES} step={1} required aria-describedby="bot-keep-open-minutes-help" value={value.keepOpenPolicy.humanReplyPauseMinutes || ""} onChange={event => setValue({ ...value, keepOpenPolicy: { ...value.keepOpenPolicy!, humanReplyPauseMinutes: Number(event.target.value) } })}/>
                <small id="bot-keep-open-minutes-help">{t("bot.keepOpen.minutesHelp", { min: formatNumber(1, locale), max: formatNumber(MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES, locale), default: formatNumber(defaultBotKeepOpenPolicy().humanReplyPauseMinutes!, locale) })}</small>
              </label> : null}
              <label htmlFor="bot-keep-open-menu">
                {t("bot.keepOpen.mainMenu")}
                <select id="bot-keep-open-menu" name="customer_main_menu" aria-describedby="bot-keep-open-menu-help" value={String(value.keepOpenPolicy.mainMenu)} onChange={event => setValue({ ...value, keepOpenPolicy: { ...value.keepOpenPolicy!, mainMenu: event.target.value === "true" } })}>
                  <option value="true">{t("bot.keepOpen.available")}</option>
                  <option value="false">{t("bot.keepOpen.unavailable")}</option>
                </select>
                <small id="bot-keep-open-menu-help">{t("bot.keepOpen.mainMenuHelp")}</small>
              </label>
              <label htmlFor="bot-keep-open-resolution">
                {t("bot.keepOpen.customerResolution")}
                <select id="bot-keep-open-resolution" name="customer_resolution" aria-describedby="bot-keep-open-resolution-help" value={String(value.keepOpenPolicy.customerResolution)} onChange={event => setValue({ ...value, keepOpenPolicy: { ...value.keepOpenPolicy!, customerResolution: event.target.value === "true" } })}>
                  <option value="true">{t("bot.keepOpen.available")}</option>
                  <option value="false">{t("bot.keepOpen.unavailable")}</option>
                </select>
                <small id="bot-keep-open-resolution-help">{t("bot.keepOpen.customerResolutionHelp")}</small>
              </label>
            </> : null}
          </div>
        </fieldset>
        <BotFlowEntrySettings value={value} setValue={setValue} saving={saving} entryError={entryError} />
        {executionRows.length ? <fieldset className="bot-flow-settings">
          <legend>{t("bot.executionOverlay.title")}</legend>
          <div className="bot-form-grid">
            <label className="bot-form-wide" htmlFor="bot-execution-overlay">
              {t("bot.executionOverlay.execution")}
              <select id="bot-execution-overlay" value={executionId} onChange={(event) => setExecutionId(event.target.value)}>
                {executionRows.map((row) => <option key={String(row.id)} value={String(row.id)}>
                  {t("bot.executionOverlay.option", { ticket: isolate(`#${String(row.zammad_ticket_number ?? t("bot.conversations.pending"))}`), time: formatTime(row.last_activity_at, locale, t) })}
                </option>)}
              </select>
              <small>{t(executionLoading ? "bot.executionOverlay.loading" : executionError ? "bot.executionOverlay.failed" : "bot.executionOverlay.help")}</small>
            </label>
          </div>
        </fieldset> : null}
        <Suspense fallback={<section className="workflow-canvas bot-loading" aria-busy="true"><p className="sr-only" role="status" aria-label={t("bot.canvas.loading")}>{t("bot.canvas.loading")}</p><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></section>}>
          <WorkflowCanvas
            definition={value}
            palette={NODE_TYPES.map((type) => ({ type, label: nodeTitle(type, t) }))}
            addNode={add}
            describeNode={canvasNodeDescription}
            nodeTitle={canvasNodeTitle}
            stepLabel={canvasStepLabel}
            setDefinition={setValue}
            focusNode={focusNode}
            positions={presentation.nodePositions}
            setNodePosition={setCanvasNodePosition}
            executionOverlays={executionOverlays}
          />
        </Suspense>
        <section className="bot-node-editor" aria-labelledby="bot-steps-title">
          <div className="bot-section-head">
            <div>
              <h3 id="bot-steps-title">{t("bot.editor.steps")}</h3>
              <p>{t("bot.editor.stepsHelp")}</p>
            </div>
          </div>
          <ol>
            {value.nodes.map((node, index) => (
              <li key={node.id}>
                <BotNodeEditor
                  node={node}
                  nodes={value.nodes}
                  actions={actions}
                  mediaAssets={mediaAssets}
                  uploadMediaAsset={uploadMediaAsset}
                  supportTeams={supportTeams}
                  supportOwners={supportOwners}
                  isStart={node.id === value.start}
                  isEntry={Boolean(value.entryCommands?.some(entry => entry.target === node.id))}
                  mainMenuEnabled={value.keepOpenPolicy?.mainMenu === true}
                  replace={replace}
                  remove={() =>
                    setValue({
                      ...value,
                      nodes: value.nodes.filter((item) => item.id !== node.id),
                    })
                  }
                  canRemove={canRemoveWorkflowNode(value, node.id)}
                  moveUp={() => move(index, -1)}
                  moveDown={() => move(index, 1)}
                  first={index === 0}
                  last={index === value.nodes.length - 1}
                />
              </li>
            ))}
          </ol>
          <div className="bot-add-step">
            <label htmlFor="bot-new-step-type">
              {t("bot.editor.newStepType")}
              <select
                id="bot-new-step-type"
                value={newType}
                onChange={(event) =>
                  setNewType(event.target.value as BotFlowNode["type"])
                }
              >
                {NODE_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {nodeTitle(type, t)}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="button secondary" onClick={() => add()}>
              {t("bot.editor.addStep")}
            </button>
          </div>
        </section>
        {error ? (
          <div
            id="bot-flow-error"
            className="settings-feedback error bot-flow-error"
            role="alert"
          >
            <span>!</span>
            <p>
              <b>{t("bot.editor.attention")}</b> {error}
            </p>
          </div>
        ) : (
          <div
            className="settings-feedback success bot-flow-error"
            role="status"
          >
            <span>✓</span>
            <p>{t("bot.editor.ready")}</p>
          </div>
        )}
      </div>
      <div className="bot-form-actions">
        <button type="button" className="button secondary" onClick={() => serializedValue === initialSnapshot ? cancel() : setConfirmDiscard(true)}>
          {t("bot.editor.close")}
        </button>
        <button className="button primary" disabled={saving}>
          {t(saving ? "bot.command.saving" : "bot.editor.save")}
        </button>
      </div>
      {confirmDiscard ? (
        <ModalDialog
          close={() => setConfirmDiscard(false)}
          className="modal-backdrop"
          aria-labelledby="bot-discard-draft-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="bot-discard-draft-title">{t("bot.editor.discardTitle")}</h2>
              <p>{t("bot.editor.discardHelp")}</p>
            </div>
            <span>
              <button data-modal-initial-focus className="button secondary" type="button" onClick={() => setConfirmDiscard(false)}>{t("bot.editor.keepEditing")}</button>
              <button className="button primary" type="button" onClick={cancel}>{t("bot.editor.discard")}</button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
    </form>
  );
}
