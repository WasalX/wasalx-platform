"use client";

import "@xyflow/react/dist/style.css";

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
} from "react";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  getSmoothStepPath,
  useNodesState,
  useStore,
  type AriaLabelConfig,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import {
  WORKFLOW_CARD,
  reconnectWorkflowNode,
  workflowCanvasPosition,
  workflowLayout,
  workflowTransitions,
  type WorkflowExecutionState,
  type WorkflowNodePosition,
} from "../lib/workflow-graph.ts";
import type {
  BotFlowDefinition,
  BotFlowNode,
} from "../packages/core/src/bot-flow.ts";
import { formatNumber } from "../lib/i18n/format.ts";
import { STEP_LOOK, overlayLabel, overlayTone } from "./bots/editor/flow-model";
import { IconTile, type Hue } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { MarketingIcon, type IconName } from "./MarketingIcon";
import styles from "./bots/editor/editor.module.css";

type CanvasNodeData = {
  description: string;
  entryLabel?: string;
  hue: Hue;
  icon: IconName;
  open: boolean;
  outputs: Array<{ handle: string; label: string }>;
  overlay?: { label: string; state: WorkflowExecutionState };
  problem?: string;
  rtl: boolean;
  title: string;
};
type StepNode = Node<CanvasNodeData, "workflow">;
type TriggerNode = Node<
  { description: string; open: boolean; title: string },
  "trigger"
>;
type CanvasNode = StepNode | TriggerNode;
type StepEdge = Edge<
  {
    addLabel: string;
    handle: string;
    label?: string;
    row: number;
    source: string | null;
  },
  "step"
>;

/** Room between the first step and the "Customer writes" card above it. */
const TRIGGER_GAP = 72;
/** Not a step id: those have no colon. */
const TRIGGER_ID = "trigger:start";

const AddBetweenContext = createContext<
  (source: string | null, handle: string) => void
>(() => {});

// axe's label-in-name check reads the node's texts as one string, trimming
// each element's text, and needs it inside the node's name (#1508). The spaces
// between the elements keep their words apart; flex layout does not render them.
const WorkflowNode = memo(function WorkflowNode({ data }: NodeProps<StepNode>) {
  return (
    <div
      className={`workflow-graph-node ${styles.card}`}
      data-open={data.open || undefined}
      data-problem={data.problem ? "true" : undefined}
    >
      <Handle position={Position.Top} type="target" />
      <IconTile hue={data.hue} icon={data.icon} />
      <span className={styles.cardText}>
        <b>{data.title}</b>{" "}
        <small>
          <bdi>{data.problem ?? data.description}</bdi>
        </small>
      </span>{" "}
      {data.entryLabel ? (
        <small className={styles.cardMark}>{data.entryLabel}</small>
      ) : null}{" "}
      {data.overlay ? (
        <small
          className={`workflow-node-overlay status status-${overlayTone(data.overlay.state)} ${styles.cardOverlay}`}
        >
          <i aria-hidden="true" />
          {data.overlay.label}
        </small>
      ) : null}
      {data.outputs.map((output, index) => {
        const share = ((index + 1) / (data.outputs.length + 1)) * 100;
        return (
          <Handle
            aria-label={output.label}
            id={output.handle}
            key={output.handle}
            position={Position.Bottom}
            // The first branch leaves on the reading side.
            style={{ left: `${data.rtl ? 100 - share : share}%` }}
            title={output.label}
            type="source"
          />
        );
      })}
    </div>
  );
});

const TriggerCard = memo(function TriggerCard({
  data,
}: NodeProps<TriggerNode>) {
  return (
    <div className={styles.card} data-open={data.open || undefined}>
      <IconTile hue="coral" icon="chat" />
      <span className={styles.cardText}>
        <b>{data.title}</b> <small>{data.description}</small>
      </span>
      <Handle
        id="start"
        isConnectable={false}
        position={Position.Bottom}
        type="source"
      />
    </div>
  );
});

const StepEdgeLine = memo(function StepEdgeLine({
  data,
  markerEnd,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<StepEdge>) {
  const addBetween = useContext(AddBetweenContext);
  // Zoomed out, the button grows back to its 24 px target (WCAG 2.5.8).
  const buttonScale = useStore(({ transform }) =>
    Math.max(1, 1 / transform[2]),
  );
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition: Position.Bottom,
    targetX,
    targetY,
    targetPosition: Position.Top,
    borderRadius: 8,
    // Branches part right under their step, so each label stands over its own step.
    ...(targetY > sourceY + 40 ? { centerY: sourceY + 20 } : {}),
  });
  if (!data) return null;
  return (
    <>
      <BaseEdge markerEnd={markerEnd} path={path} />
      <EdgeLabelRenderer>
        <span
          className={`nodrag nopan ${styles.path}`}
          style={{
            // A branch is named over the step it leads to; a plain path keeps its button under its own step.
            transform: `translate(-50%, -50%) translate(${
              data.label
                ? `${targetX}px, ${targetY - 26 - data.row * 26}px`
                : `${sourceX}px, ${sourceY + 24}px`
            })`,
          }}
        >
          {data.label ? <bdi title={data.label}>{data.label}</bdi> : null}
          <button
            aria-label={data.addLabel}
            onClick={() => addBetween(data.source, data.handle)}
            style={{ scale: buttonScale }}
            title={data.addLabel}
            type="button"
          >
            <MarketingIcon name="plus" />
          </button>
        </span>
      </EdgeLabelRenderer>
    </>
  );
});

const nodeTypes = { workflow: WorkflowNode, trigger: TriggerCard };
const edgeTypes = { step: StepEdgeLine };
const FIT_VIEW_OPTIONS = { maxZoom: 1, padding: 0.12 } as const;
const PRO_OPTIONS = { hideAttribution: true } as const;

export function WorkflowCanvas({
  addBetween,
  definition,
  describeNode,
  executionOverlays,
  focusNode,
  openNodeId,
  openTrigger,
  positions,
  problems,
  selectNode,
  setDefinition,
  setNodePosition,
  stepLabel,
  triggerOpen,
}: {
  /** Asks for a step to put on this path; a null source is the path into the first step. */
  addBetween: (source: string | null, handle: string) => void;
  definition: BotFlowDefinition;
  describeNode: (node: BotFlowNode) => string;
  executionOverlays: Record<string, WorkflowExecutionState>;
  /** Opens the step and moves focus into its fields. */
  focusNode: (nodeId: string) => void;
  openNodeId: string | null;
  openTrigger: () => void;
  positions: Record<string, WorkflowNodePosition>;
  problems: Record<string, string>;
  /** Shows the step beside the canvas and leaves focus on the canvas. */
  selectNode: (nodeId: string) => void;
  setDefinition: (definition: BotFlowDefinition) => void;
  setNodePosition: (nodeId: string, position: WorkflowNodePosition) => void;
  stepLabel: (nodeId: string) => string;
  triggerOpen: boolean;
}) {
  const { direction, locale, t } = useI18n();
  const layout = useMemo(() => workflowLayout(definition), [definition]);
  const projectedNodes = useMemo<CanvasNode[]>(() => {
    const place = (nodeId: string) =>
      workflowCanvasPosition(positions[nodeId] ?? layout[nodeId]!, direction);
    const steps = definition.nodes.map((node): StepNode => {
      const entryLabel = definition.entryCommands?.some(
        (entry) => entry.target === node.id,
      )
        ? t("bot.entry.point")
        : undefined;
      const overlayState = executionOverlays[node.id];
      const overlay = overlayState
        ? { state: overlayState, label: overlayLabel(overlayState, t) }
        : undefined;
      const title = stepLabel(node.id);
      const description = describeNode(node);
      const problem = problems[node.id];
      // WCAG 2.5.3 Label in Name (#1508): the name starts with the step title,
      // carries the rest of its visible text in reading order, and ends with
      // the action, so speech input and axe find what the node shows.
      const visibleText = [
        title,
        problem ?? description,
        entryLabel,
        overlay?.label,
      ];
      return {
        id: node.id,
        type: "workflow",
        position: place(node.id),
        ...WORKFLOW_CARD,
        data: {
          ...STEP_LOOK[node.type],
          description,
          entryLabel,
          open: node.id === openNodeId,
          outputs: workflowTransitions(node).map((transition) => ({
            handle: transition.handle,
            label: transition.label ?? t(`bot.canvas.${transition.kind}`),
          })),
          overlay,
          problem,
          rtl: direction === "rtl",
          title,
        },
        ariaLabel: t("bot.canvas.edit", {
          content: visibleText
            .filter(Boolean)
            .join(t("bot.canvas.textSeparator")),
        }),
        ariaRole: "button",
        domAttributes: { "aria-roledescription": t("bot.canvas.nodeRole") },
      };
    });
    const first = steps.find((node) => node.id === definition.start);
    if (!first) return steps;
    return [
      ...steps,
      {
        id: TRIGGER_ID,
        type: "trigger",
        position: {
          x: first.position.x,
          y: first.position.y - WORKFLOW_CARD.height - TRIGGER_GAP,
        },
        ...WORKFLOW_CARD,
        data: {
          title: t("bots.trigger.title"),
          description: t("bots.trigger.detail"),
          open: triggerOpen,
        },
        ariaLabel: [
          t("bots.trigger.title"),
          t("bots.trigger.detail"),
          t("bot.editor.settings"),
        ].join(t("bot.canvas.textSeparator")),
        ariaRole: "button",
        draggable: false,
        connectable: false,
      },
    ];
  }, [
    definition.entryCommands,
    definition.nodes,
    definition.start,
    describeNode,
    direction,
    executionOverlays,
    layout,
    openNodeId,
    positions,
    problems,
    stepLabel,
    t,
    triggerOpen,
  ]);
  const [nodes, setNodes, onNodesChange] =
    useNodesState<CanvasNode>(projectedNodes);

  useEffect(() => {
    setNodes((current) =>
      projectedNodes.map((node) => {
        const previous = current.find((candidate) => candidate.id === node.id);
        return {
          ...node,
          measured: previous?.measured,
          selected: previous?.selected ?? node.selected,
        };
      }),
    );
  }, [projectedNodes, setNodes]);

  // A step added below the visible part comes into view.
  const instance = useRef<ReactFlowInstance<CanvasNode, StepEdge> | null>(null);
  const stepCount = definition.nodes.length;
  const shownSteps = useRef(stepCount);
  useEffect(() => {
    if (shownSteps.current === stepCount) return;
    shownSteps.current = stepCount;
    const frame = window.requestAnimationFrame(
      () => void instance.current?.fitView({ maxZoom: 1, padding: 0.12 }),
    );
    return () => window.cancelAnimationFrame(frame);
  }, [stepCount]);

  const changeNodes = useCallback(
    (changes: NodeChange<CanvasNode>[]) => {
      onNodesChange(changes);
      for (const change of changes) {
        if (!("id" in change) || change.id === TRIGGER_ID) {
          if (change.type === "select" && change.selected) openTrigger();
          continue;
        }
        if (change.type === "select" && change.selected) selectNode(change.id);
        if (
          change.type === "position" &&
          change.position &&
          change.dragging !== true
        ) {
          setNodePosition(
            change.id,
            workflowCanvasPosition(change.position, direction),
          );
        }
      }
    },
    [direction, onNodesChange, openTrigger, selectNode, setNodePosition],
  );

  const finishNodeDrag = useCallback(
    (_: MouseEvent | TouchEvent, node: CanvasNode) => {
      setNodePosition(
        node.id,
        workflowCanvasPosition(node.position, direction),
      );
    },
    [direction, setNodePosition],
  );

  const edges = useMemo<StepEdge[]>(() => {
    const rows = new Map<string, number>();
    const rowInto = (target: string) => {
      const row = rows.get(target) ?? 0;
      rows.set(target, row + 1);
      return row;
    };
    const paths = definition.nodes.flatMap((node) =>
      workflowTransitions(node).map((transition): StepEdge => {
        const label = transition.label ?? t(`bot.canvas.${transition.kind}`);
        return {
          id: `${node.id}:${transition.handle}`,
          source: node.id,
          sourceHandle: transition.handle,
          target: transition.target,
          type: "step",
          data: {
            addLabel: t("bots.add.between", {
              from: stepLabel(node.id),
              to: stepLabel(transition.target),
            }),
            handle: transition.handle,
            label: transition.kind === "next" ? undefined : label,
            row: transition.kind === "next" ? 0 : rowInto(transition.target),
            source: node.id,
          },
          ariaLabel: t("bot.canvas.edge", {
            from: stepLabel(node.id),
            to: stepLabel(transition.target),
            transition: label,
          }),
          markerEnd: { type: MarkerType.ArrowClosed },
          deletable: false,
          focusable: true,
          domAttributes: {
            "aria-roledescription": t("bot.canvas.edgeRole"),
          },
        };
      }),
    );
    if (!definition.nodes.some((node) => node.id === definition.start))
      return paths;
    return [
      ...paths,
      {
        id: TRIGGER_ID,
        source: TRIGGER_ID,
        sourceHandle: "start",
        target: definition.start,
        type: "step",
        data: {
          addLabel: t("bots.add.first"),
          handle: "start",
          row: 0,
          source: null,
        },
        markerEnd: { type: MarkerType.ArrowClosed },
        deletable: false,
        focusable: false,
      },
    ];
  }, [definition.nodes, definition.start, stepLabel, t]);

  const connect = useCallback(
    (connection: Connection) => {
      if (
        !connection.source ||
        !connection.sourceHandle ||
        !connection.target ||
        connection.source === TRIGGER_ID ||
        connection.target === TRIGGER_ID
      )
        return;
      setDefinition({
        ...definition,
        nodes: definition.nodes.map((node) =>
          node.id === connection.source
            ? reconnectWorkflowNode(
                node,
                connection.sourceHandle!,
                connection.target,
              )
            : node,
        ),
      });
    },
    [definition, setDefinition],
  );

  // Enter chooses a step; Enter on a chosen step goes on into its fields.
  const enterChosenNode = useCallback(
    (event: KeyboardEvent) => {
      // The panel may take focus while the key is down; the key must not also press what it lands on.
      if (
        ["Enter", " "].includes(event.key) &&
        (event.target as Element).matches(".react-flow__node")
      )
        event.preventDefault();
      if (event.key !== "Enter" || event.ctrlKey || event.metaKey) return;
      const node = (event.target as Element).closest(
        ".react-flow__node.selected",
      );
      if (node !== event.target) return;
      const nodeId = node.getAttribute("data-id");
      if (!nodeId || nodeId === TRIGGER_ID) return;
      event.stopPropagation();
      focusNode(nodeId);
    },
    [focusNode],
  );

  const ariaLabels = useMemo<Partial<AriaLabelConfig>>(
    () => ({
      "node.a11yDescription.default": t("bot.canvas.nodeKeyboardHelp"),
      "node.a11yDescription.keyboardDisabled": t("bot.canvas.nodeKeyboardHelp"),
      "node.a11yDescription.ariaLiveMessage": ({ x, y }) =>
        t("bot.canvas.nodeMoved", {
          x: formatNumber(x, locale),
          y: formatNumber(y, locale),
        }),
      "edge.a11yDescription.default": t("bot.canvas.edgeKeyboardHelp"),
      "controls.ariaLabel": t("bot.canvas.controls"),
      "controls.zoomIn.ariaLabel": t("bot.canvas.zoomIn"),
      "controls.zoomOut.ariaLabel": t("bot.canvas.zoomOut"),
      "controls.fitView.ariaLabel": t("bot.canvas.fit"),
      "controls.interactive.ariaLabel": t("bot.canvas.interactive"),
      "minimap.ariaLabel": t("bot.canvas.minimap"),
      "handle.ariaLabel": t("bot.canvas.handle"),
    }),
    [locale, t],
  );

  const handleInit = useCallback(
    (flow: ReactFlowInstance<CanvasNode, StepEdge>) => {
      instance.current = flow;
    },
    [],
  );

  const handleNodeClick = useCallback(
    (_: unknown, node: CanvasNode) =>
      node.id === TRIGGER_ID ? openTrigger() : focusNode(node.id),
    [focusNode, openTrigger],
  );

  return (
    <div
      aria-label={t("bot.canvas.region")}
      className={`workflow-graph ${styles.canvas}`}
      onKeyDownCapture={enterChosenNode}
      role="region"
    >
      <AddBetweenContext.Provider value={addBetween}>
        <ReactFlow
          ariaLabelConfig={ariaLabels}
          deleteKeyCode={null}
          edges={edges}
          edgesFocusable
          edgesReconnectable={false}
          edgeTypes={edgeTypes}
          elementsSelectable
          fitView
          fitViewOptions={FIT_VIEW_OPTIONS}
          maxZoom={1.5}
          minZoom={0.35}
          nodeTypes={nodeTypes}
          nodes={nodes}
          nodesConnectable
          nodesDraggable
          nodesFocusable
          onConnect={connect}
          onInit={handleInit}
          onNodeClick={handleNodeClick}
          onNodeDragStop={finishNodeDrag}
          onNodesChange={changeNodes}
          proOptions={PRO_OPTIONS}
        >
          <Background gap={24} size={1} />
          {/* A map only helps once the flow no longer fits. */}
          {stepCount > 12 ? <MiniMap pannable zoomable /> : null}
          <Controls showInteractive={false} />
        </ReactFlow>
      </AddBetweenContext.Provider>
    </div>
  );
}
