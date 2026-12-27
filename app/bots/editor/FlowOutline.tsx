"use client";

import {
  workflowOutline,
  type WorkflowExecutionState,
} from "../../../lib/workflow-graph";
import type {
  BotFlowDefinition,
  BotFlowNode,
} from "../../../packages/core/src/bot-flow";
import { IconTile } from "../../design-system/kit";
import { useI18n } from "../../I18nProvider";
import { MarketingIcon } from "../../MarketingIcon";
import styles from "./editor.module.css";
import { STEP_LOOK, overlayLabel, overlayTone } from "./flow-model";

/** The flow on a phone: one row per step, branches one level in. */
export function FlowOutline({
  addBetween,
  definition,
  describeNode,
  executionOverlays,
  focusNode,
  openTrigger,
  problems,
  stepLabel,
}: {
  addBetween: (source: string | null, handle: string) => void;
  definition: BotFlowDefinition;
  describeNode: (node: BotFlowNode) => string;
  executionOverlays: Record<string, WorkflowExecutionState>;
  focusNode: (nodeId: string) => void;
  openTrigger: () => void;
  problems: Record<string, string>;
  stepLabel: (nodeId: string) => string;
}) {
  const { t } = useI18n();
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  const addButton = (label: string, source: string | null, handle: string) => (
    <button
      aria-label={label}
      className={styles.outlineAdd}
      onClick={() => addBetween(source, handle)}
      type="button"
    >
      <MarketingIcon name="plus" />
    </button>
  );
  return (
    <ol aria-label={t("bot.editor.steps")} className={styles.outline}>
      <li>
        <button
          className={styles.outlineCard}
          onClick={openTrigger}
          type="button"
        >
          <IconTile hue="coral" icon="chat" />
          <span className={styles.cardText}>
            <b>{t("bots.trigger.title")}</b>
            <small>{t("bots.trigger.detail")}</small>
          </span>
          <MarketingIcon name="chevronend" />
        </button>
      </li>
      {workflowOutline(definition).map((entry) => {
        const transition = entry.via?.transition;
        const target = entry.kind === "step" ? entry.nodeId : entry.target;
        const node = nodes.get(target);
        const overlay = executionOverlays[target];
        const isStart = entry.kind === "step" && target === definition.start;
        const branch =
          transition && transition.kind !== "next"
            ? (transition.label ?? t(`bot.canvas.${transition.kind}`))
            : null;
        return (
          <li
            data-indent={Math.min(entry.indent, 3)}
            key={
              entry.via
                ? `${entry.via.source}:${entry.via.transition.handle}`
                : `root:${target}`
            }
          >
            {entry.via || isStart ? (
              <div className={styles.outlinePath}>
                {branch ? <bdi>{branch}</bdi> : <span />}
                {entry.kind === "link" ? (
                  <button
                    className={styles.outlineLink}
                    onClick={() => focusNode(target)}
                    type="button"
                  >
                    {t("bots.outline.then", { step: stepLabel(target) })}
                  </button>
                ) : null}
                {entry.via
                  ? addButton(
                      t("bots.add.between", {
                        from: stepLabel(entry.via.source),
                        to: stepLabel(target),
                      }),
                      entry.via.source,
                      entry.via.transition.handle,
                    )
                  : addButton(t("bots.add.first"), null, "start")}
              </div>
            ) : null}
            {entry.kind === "step" && node ? (
              <button
                className={styles.outlineCard}
                data-problem={problems[target] ? "true" : undefined}
                data-step={target}
                onClick={() => focusNode(target)}
                type="button"
              >
                <IconTile {...STEP_LOOK[node.type]} />
                <span className={styles.cardText}>
                  <b>{stepLabel(target)}</b>
                  <small>
                    <bdi>{problems[target] ?? describeNode(node)}</bdi>
                  </small>
                  {overlay ? (
                    <small
                      className={`workflow-node-overlay status status-${overlayTone(overlay)}`}
                    >
                      <i aria-hidden="true" />
                      {overlayLabel(overlay, t)}
                    </small>
                  ) : null}
                </span>
                <MarketingIcon name="chevronend" />
              </button>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
