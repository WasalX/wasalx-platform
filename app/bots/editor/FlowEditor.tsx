"use client";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { formatNumber } from "../../../lib/i18n/format";
import { operatorFailureMessage } from "../../../lib/operator-ui";
import {
  insertWorkflowStep,
  removeWorkflowStep,
  serializeWorkflowDraftRecovery,
  type WorkflowPresentation,
  workflowTransitions,
  type workflowExecutionOverlays,
} from "../../../lib/workflow-graph";
import {
  MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES,
  parseBotFlow,
  type BotFlowDefinition,
  type BotFlowNode,
} from "../../../packages/core/src/bot-flow";
import { IconButton, IconTile } from "../../design-system/kit";
import {
  EditorField,
  EditorForm,
  focusFirstInvalidField,
} from "../../EditorForm";
import { useI18n } from "../../I18nProvider";
import { MarketingIcon } from "../../MarketingIcon";
import { ModalDialog, useEditorEscape } from "../../ModalDialog";
import {
  formatTime,
  isolate,
  type BotMediaAsset,
  type Row,
  type SupportOwner,
  type SupportTeam,
} from "../shared";
import styles from "./editor.module.css";
import {
  STEP_LOOK,
  nextNodeId,
  nodeDescription,
  nodeForType,
  workflowStepLabel,
} from "./flow-model";
import { SectionLoading } from "../../tenant-ui";
import { stepProblems } from "./flow-problems";
import type { EditingDirection } from "./FlowSettings";

const WorkflowCanvas = lazy(() =>
  import("../../WorkflowCanvas").then((module) => ({
    default: module.WorkflowCanvas,
  })),
);
const FlowOutline = lazy(() =>
  import("./FlowOutline").then((module) => ({
    default: module.FlowOutline,
  })),
);
const BotFlowSettings = lazy(() =>
  import("./FlowSettings").then((module) => ({
    default: module.BotFlowSettings,
  })),
);
const FlowSimulator = lazy(() =>
  import("./FlowSimulator").then((module) => ({
    default: module.FlowSimulator,
  })),
);
const BotNodeEditor = lazy(() =>
  import("./StepForm").then((module) => ({
    default: module.BotNodeEditor,
  })),
);
const StepPicker = lazy(() =>
  import("./StepPicker").then((module) => ({
    default: module.StepPicker,
  })),
);

type Panel =
  { kind: "try" } | { kind: "settings" } | { kind: "step"; id: string };
/** Where a new step goes: on one path, or on the canvas without a path yet. */
type AddAt = { source: string | null; handle: string } | "loose";

function useNarrow(query: string) {
  return useSyncExternalStore(
    (changed) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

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
  publish,
  saving,
  storageKey,
  initialSnapshot,
  initialStep,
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
  mediaAssets: BotMediaAsset[];
  uploadMediaAsset: (
    file: File,
    replacedAssetId?: string,
  ) => Promise<BotMediaAsset | null>;
  supportTeams: SupportTeam[];
  supportOwners: SupportOwner[];
  cancel: () => void;
  save: () => void;
  /** Opens the publish confirmation of the saved draft this editor started from. */
  publish?: () => void;
  saving: boolean;
  storageKey: string;
  initialSnapshot: string;
  /** The step to open first; a recovered draft may no longer have it. */
  initialStep?: string;
}) {
  const { locale, t } = useI18n();
  const phone = useNarrow("(max-width: 760px)");
  const sheet = useNarrow("(max-width: 1100px)");
  const [panel, setPanel] = useState<Panel>(() =>
    initialStep && value.nodes.some((node) => node.id === initialStep)
      ? { kind: "step", id: initialStep }
      : { kind: "try" },
  );
  const [addAt, setAddAt] = useState<AddAt | null>(null);
  const [direction, setDirection] = useState<EditingDirection>("auto");
  const [savedSnapshot, setSavedSnapshot] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const serializedValue = serializeWorkflowDraftRecovery(value, presentation);
  const dirty = serializedValue !== initialSnapshot;
  const requestClose = () => (dirty ? setConfirmDiscard(true) : cancel());
  useEditorEscape(formRef, requestClose, {
    disabled: saving,
    // The graph uses Escape to clear its selection.
    ignore: (target) =>
      target instanceof Element && Boolean(target.closest(".workflow-graph")),
  });
  const problems = useMemo(() => stepProblems(value), [value]);
  let parsed: BotFlowDefinition | null = null;
  let error = "";
  let entryError = false;
  let errorPanel: Panel = { kind: "settings" };
  try {
    parsed = parseBotFlow(value);
  } catch (problem) {
    entryError =
      problem instanceof Error && /entry command/iu.test(problem.message);
    const pause = value.keepOpenPolicy?.humanReplyPauseMinutes;
    const resend = value.welcomeResendMinutes;
    const invalidReturn = value.nodes.find(
      (node) =>
        node.type === "handoff" &&
        node.mainMenuReturn &&
        (!value.keepOpenPolicy?.mainMenu ||
          !node.mainMenuReturn.label ||
          node.mainMenuReturn.label !== node.mainMenuReturn.label.trim() ||
          [...node.mainMenuReturn.label].length > 20),
    );
    if (
      pause != null &&
      (!Number.isInteger(pause) ||
        pause < 1 ||
        pause > MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES)
    )
      error = t("bot.keepOpen.minutesError", {
        min: formatNumber(1, locale),
        max: formatNumber(MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES, locale),
      });
    else if (
      resend != null &&
      (!Number.isInteger(resend) || resend < 1 || resend > 1440)
    )
      error = t("bot.welcome.minutesError", {
        min: formatNumber(1, locale),
        max: formatNumber(1440, locale),
      });
    else if (
      resend != null &&
      value.nodes.find((node) => node.id === value.start)?.type !== "choice"
    )
      error = t("bot.welcome.choiceRequired");
    else if (invalidReturn) {
      error = t("bot.mainMenu.labelError", {
        min: formatNumber(1, locale),
        max: formatNumber(20, locale),
      });
      errorPanel = { kind: "step", id: invalidReturn.id };
    } else if (entryError)
      error = t("bot.entry.invalid", {
        min: formatNumber(1, locale),
        max: formatNumber(10, locale),
        length: formatNumber(80, locale),
      });
    else if (
      value.mainMenuNodeId != null &&
      value.nodes.find((node) => node.id === value.mainMenuNodeId)?.type !==
        "choice"
    )
      error = t("bot.mainMenu.destinationError");
    else if (!value.name.trim()) error = t("bots.problem.name");
    else if (!problems.length)
      error = operatorFailureMessage(problem, t("bot.errors.flowInvalid"));
  }
  // Functional update: an async media upload must not overwrite edits made while it was in flight.
  const patch = (nodeId: string, change: (node: BotFlowNode) => BotFlowNode) =>
    setValue((current) => ({
      ...current,
      nodes: current.nodes.map((item) =>
        item.id === nodeId ? change(item) : item,
      ),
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
      try {
        window.localStorage.setItem(storageKey, serializedValue);
        setSavedSnapshot(serializedValue);
      } catch {
        /* recovery unavailable */
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [serializedValue, storageKey]);
  const selectNode = useCallback(
    (id: string) =>
      setPanel((current) =>
        current.kind === "step" && current.id === id
          ? current
          : { kind: "step", id },
      ),
    [],
  );
  const openSettings = useCallback(() => setPanel({ kind: "settings" }), []);
  const focusNode = useCallback(
    (nodeId: string) => {
      selectNode(nodeId);
      window.requestAnimationFrame(() => {
        const target = document.getElementById(`bot-node-${nodeId}`);
        target?.scrollIntoView({ behavior: "auto", block: "nearest" });
        target
          ?.querySelector<HTMLElement>("select, input, textarea, button")
          ?.focus({ preventScroll: true });
      });
    },
    [selectNode],
  );
  const addBetween = useCallback(
    (source: string | null, handle: string) => setAddAt({ source, handle }),
    [],
  );
  const add = (type: BotFlowNode["type"]) => {
    if (!addAt) return;
    const id = nextNodeId(value.nodes);
    if (addAt === "loose") {
      const next = value.nodes.at(-1)?.id ?? id;
      const step = nodeForType(type, id, next, actions, mediaAssets, t);
      setValue({ ...value, nodes: [...value.nodes, step] });
    } else {
      const source = value.nodes.find((node) => node.id === addAt.source);
      const next = source
        ? workflowTransitions(source).find(
            ({ handle }) => handle === addAt.handle,
          )?.target
        : value.start;
      const step = nodeForType(
        type,
        id,
        next ?? value.start,
        actions,
        mediaAssets,
        t,
      );
      setValue(insertWorkflowStep(value, addAt.source, addAt.handle, step));
    }
    setAddAt(null);
    // The picker returns focus to its opener as it closes; the new step takes it after that.
    window.setTimeout(() => focusNode(id));
  };
  const stepLabel = useCallback(
    (nodeId: string) =>
      workflowStepLabel(nodeId, { nodes: value.nodes }, "start", locale, t),
    [value.nodes, locale, t],
  );
  const describeNode = useCallback(
    (node: BotFlowNode) =>
      nodeDescription(node, locale, t, supportTeams, value.nodes),
    [locale, t, supportTeams, value.nodes],
  );
  const setCanvasNodePosition = useCallback(
    (nodeId: string, position: { x: number; y: number }) => {
      setPresentation((current) => {
        const previous = current.nodePositions[nodeId];
        return previous?.x === position.x && previous.y === position.y
          ? current
          : { nodePositions: { ...current.nodePositions, [nodeId]: position } };
      });
    },
    [setPresentation],
  );
  const stepErrors = useMemo(
    () =>
      Object.fromEntries(
        [...problems].reverse().map(({ nodeId, key }) => [nodeId, t(key)]),
      ),
    [problems, t],
  );
  const problemRows = [
    ...(error ? [{ id: "flow", text: error, panel: errorPanel }] : []),
    ...problems
      .filter(
        ({ nodeId }) =>
          !(error && errorPanel.kind === "step" && errorPanel.id === nodeId),
      )
      .map(({ nodeId, key }) => ({
        id: `${nodeId}:${key}`,
        text: `${stepLabel(nodeId)}: ${t(key)}`,
        panel: { kind: "step", id: nodeId } as Panel,
      })),
  ];
  const showProblem = (target: Panel) =>
    target.kind === "step" ? focusNode(target.id) : setPanel(target);
  const closePanel = () => setPanel({ kind: "try" });
  const openStep =
    panel.kind === "step"
      ? value.nodes.find((node) => node.id === panel.id)
      : undefined;
  const openIndex = openStep ? value.nodes.indexOf(openStep) : -1;
  const withoutOpenStep = openStep
    ? removeWorkflowStep(value, openStep.id)
    : null;
  const panelTitle = openStep
    ? stepLabel(openStep.id)
    : t("bot.editor.settings");
  const panelBody = openStep ? (
    <Suspense fallback={<SectionLoading />}>
      {stepErrors[openStep.id] ? (
        <p className={styles.stepProblem} role="status">
          {stepErrors[openStep.id]}
        </p>
      ) : null}
      <BotNodeEditor
        key={openStep.id}
        node={openStep}
        nodes={value.nodes}
        actions={actions}
        mediaAssets={mediaAssets}
        uploadMediaAsset={uploadMediaAsset}
        supportTeams={supportTeams}
        supportOwners={supportOwners}
        isStart={openStep.id === value.start}
        isEntry={Boolean(
          value.entryCommands?.some((entry) => entry.target === openStep.id),
        )}
        mainMenuEnabled={value.keepOpenPolicy?.mainMenu === true}
        replace={(node) => patch(openStep.id, () => node)}
        patch={(change) => patch(openStep.id, change)}
        remove={() => {
          if (!withoutOpenStep) return;
          setValue(withoutOpenStep);
          closePanel();
          document
            .getElementById("bot-flow-editor-title")
            ?.focus({ preventScroll: true });
        }}
        canRemove={withoutOpenStep !== null}
        moveUp={() => move(openIndex, -1)}
        moveDown={() => move(openIndex, 1)}
        first={openIndex === 0}
        last={openIndex === value.nodes.length - 1}
      />
    </Suspense>
  ) : panel.kind === "settings" ? (
    <Suspense fallback={<SectionLoading />}>
      {sheet && error && errorPanel.kind === "settings" ? (
        // The sheet covers the list of problems.
        <p className={styles.stepProblem} role="status">
          {error}
        </p>
      ) : null}
      <BotFlowSettings
        value={value}
        setValue={setValue}
        saving={saving}
        entryError={entryError}
        direction={direction}
        setDirection={setDirection}
      />
    </Suspense>
  ) : null;
  const tryOut = parsed ? (
    // A changed draft starts the conversation again, so the preview never shows an older bot.
    <Suspense fallback={<SectionLoading />}>
      <FlowSimulator
        key={JSON.stringify(parsed)}
        definition={parsed}
        supportTeams={supportTeams}
      />
    </Suspense>
  ) : (
    <section
      aria-labelledby="bot-simulator-title"
      className={`bot-simulator ${styles.try}`}
    >
      <div className={styles.panelHead}>
        <h2 id="bot-simulator-title">{t("bot.simulator.title")}</h2>
      </div>
      <p className={styles.tryBlocked}>{t("bots.try.blocked")}</p>
    </section>
  );
  const shared = useMemo(
    () => ({
      addBetween,
      definition: value,
      describeNode,
      executionOverlays,
      focusNode,
      openTrigger: openSettings,
      problems: stepErrors,
      stepLabel,
    }),
    [
      addBetween,
      describeNode,
      executionOverlays,
      focusNode,
      openSettings,
      stepErrors,
      stepLabel,
      value,
    ],
  );
  return (
    <EditorForm
      ref={formRef}
      className={`panel bot-flow-editor ${styles.editor}`}
      onSubmit={(event) => {
        // The list of problems says what to fix; the first one opens.
        if (problemRows.length) {
          const form = event.currentTarget;
          const target = problemRows[0]!.panel;
          flushSync(() => setPanel(target));
          if (!focusFirstInvalidField(form)) showProblem(target);
        } else {
          save();
        }
      }}
    >
      <header className={styles.head}>
        <IconButton
          className={styles.back}
          icon="chevronstart"
          label={t("bot.editor.close")}
          onClick={requestClose}
        />
        <span className={styles.headTile}>
          <IconTile hue="violet" icon="bot" />
        </span>
        <div className={styles.name}>
          <EditorField label={t("bot.editor.name")} labelClassName="sr-only">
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
          </EditorField>
          <span className="workflow-draft-state">
            <h2 id="bot-flow-editor-title" tabIndex={-1}>
              {t("bot.editor.title")}
            </h2>
            <small aria-hidden="true">
              {t(
                savedSnapshot === serializedValue
                  ? "bot.editor.localSaved"
                  : "bot.editor.localSaving",
              )}
            </small>
            <span className="sr-only" role="status" aria-live="polite">
              {savedSnapshot === serializedValue
                ? t("bot.editor.draftSaved")
                : ""}
            </span>
          </span>
        </div>
        <div className={styles.headActions}>
          <IconButton
            aria-pressed={panel.kind === "settings"}
            icon="sliders"
            label={t("bot.editor.settings")}
            onClick={() =>
              panel.kind === "settings" ? closePanel() : openSettings()
            }
          />
          <button
            className={`button ${publish && !dirty ? "secondary" : "primary"}`}
            disabled={saving}
          >
            {t(saving ? "bot.command.saving" : "bot.editor.save")}
          </button>
          {publish ? (
            <button
              className={`button ${dirty ? "secondary" : "primary"}`}
              disabled={saving || dirty}
              onClick={publish}
              title={dirty ? t("bots.publish.saveFirst") : undefined}
              type="button"
            >
              {t("bots.publish.action")}
            </button>
          ) : null}
        </div>
      </header>
      {problemRows.length ? (
        <div
          id="bot-flow-error"
          className={`bot-flow-error ${styles.problems}`}
          role="alert"
        >
          <b>{t("bot.editor.attention")}</b>
          <ul>
            {problemRows.map((row) => (
              <li key={row.id}>
                <span>{row.text}</span>
                <button
                  className="text-button"
                  onClick={() => showProblem(row.panel)}
                  type="button"
                >
                  {t("bots.problem.show")}
                  <span className="sr-only"> {row.text}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div
        className={`bot-editor-layout ${styles.layout}`}
        dir={direction === "auto" ? undefined : direction}
      >
        <div className={`workflow-canvas ${styles.stage}`}>
          <div className={styles.stageBar}>
            <button
              className="button secondary small icon-action"
              onClick={() => setAddAt("loose")}
              type="button"
            >
              <MarketingIcon name="plus" />
              {t("bot.editor.addStep")}
            </button>
            {executionRows.length ? (
              <label htmlFor="bot-execution-overlay">
                <span>{t("bot.executionOverlay.execution")}</span>
                <select
                  id="bot-execution-overlay"
                  value={executionId}
                  onChange={(event) => setExecutionId(event.target.value)}
                >
                  {executionRows.map((row) => (
                    <option key={String(row.id)} value={String(row.id)}>
                      {t("bot.executionOverlay.option", {
                        ticket: isolate(
                          `#${String(row.zammad_ticket_number ?? t("bot.conversations.pending"))}`,
                        ),
                        time: formatTime(row.last_activity_at, locale, t),
                      })}
                    </option>
                  ))}
                </select>
                {executionLoading || executionError ? (
                  <small role="status">
                    {t(
                      executionLoading
                        ? "bot.executionOverlay.loading"
                        : "bot.executionOverlay.failed",
                    )}
                  </small>
                ) : null}
              </label>
            ) : null}
          </div>
          <Suspense fallback={<SectionLoading />}>
            {phone ? (
              <FlowOutline {...shared} />
            ) : (
              <Suspense
                fallback={
                  <section className="bot-loading" aria-busy="true">
                    <p
                      className="sr-only"
                      role="status"
                      aria-label={t("bot.canvas.loading")}
                    >
                      {t("bot.canvas.loading")}
                    </p>
                    <span aria-hidden="true" />
                    <span aria-hidden="true" />
                    <span aria-hidden="true" />
                  </section>
                }
              >
                <WorkflowCanvas
                  {...shared}
                  openNodeId={openStep?.id ?? null}
                  positions={presentation.nodePositions}
                  selectNode={selectNode}
                  setDefinition={setValue}
                  setNodePosition={setCanvasNodePosition}
                  triggerOpen={panel.kind === "settings"}
                />
              </Suspense>
            )}
          </Suspense>
        </div>
        {panelBody && !sheet ? (
          <aside aria-label={panelTitle} className={styles.panel}>
            <div className={styles.panelHead}>
              {openStep ? <IconTile {...STEP_LOOK[openStep.type]} /> : null}
              <h2>{panelTitle}</h2>
              <IconButton
                icon="close"
                label={t("bots.panel.close")}
                onClick={closePanel}
              />
            </div>
            {panelBody}
          </aside>
        ) : (
          <aside className={styles.panel}>{tryOut}</aside>
        )}
      </div>
      {panelBody && sheet ? (
        <ModalDialog
          aria-labelledby="bot-editor-panel-title"
          className={styles.sheet}
          close={closePanel}
          dir={direction === "auto" ? undefined : direction}
        >
          <div className={styles.sheetHead}>
            <IconButton
              className={styles.back}
              data-modal-initial-focus
              icon="chevronstart"
              label={t("bots.panel.close")}
              onClick={closePanel}
            />
            <h2 id="bot-editor-panel-title">{panelTitle}</h2>
            <button
              className="button primary"
              onClick={closePanel}
              type="button"
            >
              {t("bots.panel.done")}
            </button>
          </div>
          <div className={styles.sheetBody}>{panelBody}</div>
        </ModalDialog>
      ) : null}
      {addAt ? (
        <Suspense fallback={<SectionLoading />}>
          <StepPicker close={() => setAddAt(null)} pick={add} />
        </Suspense>
      ) : null}
      {confirmDiscard ? (
        <ModalDialog
          close={() => setConfirmDiscard(false)}
          className="modal-backdrop"
          aria-labelledby="bot-discard-draft-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="bot-discard-draft-title">
                {t("bot.editor.discardTitle")}
              </h2>
              <p>{t("bot.editor.discardHelp")}</p>
            </div>
            <span>
              <button
                data-modal-initial-focus
                className="button secondary"
                type="button"
                onClick={() => setConfirmDiscard(false)}
              >
                {t("bot.editor.keepEditing")}
              </button>
              <button className="button primary" type="button" onClick={cancel}>
                {t("bot.editor.discard")}
              </button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
    </EditorForm>
  );
}
