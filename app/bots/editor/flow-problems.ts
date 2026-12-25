import {
  botFlowEntryRoots,
  parseBotFlow,
  type BotFlowDefinition,
  type BotFlowNode,
} from "../../../packages/core/src/bot-flow.ts";
import {
  reconnectWorkflowNode,
  workflowTransitions,
} from "../../../lib/workflow-graph.ts";

export type StepProblem = {
  nodeId: string;
  key:
    | "bots.problem.message"
    | "bots.problem.file"
    | "bots.problem.choices"
    | "bots.problem.team"
    | "bots.problem.fields"
    | "bots.problem.unreachable";
};

const problemKeys: Partial<Record<BotFlowNode["type"], StepProblem["key"]>> = {
  send_text: "bots.problem.message",
  send_media: "bots.problem.file",
  choice: "bots.problem.choices",
  request_location: "bots.problem.message",
};

/** The flow parser is the only judge of a step: each one is checked alone, with its paths leading to an end. */
function stepIsValid(node: BotFlowNode) {
  const end = node.id === "end" ? "last" : "end";
  const transitions = workflowTransitions(node);
  const alone = transitions.reduce<BotFlowNode>(
    (current, { handle }) => reconnectWorkflowNode(current, handle, end),
    node,
  );
  try {
    parseBotFlow({
      schemaVersion: 1,
      name: "step",
      start: node.id,
      maxSteps: 1,
      nodes: transitions.length ? [alone, { id: end, type: "end" }] : [alone],
      keepOpenPolicy: {
        humanReplyPauseMinutes: null,
        mainMenu: true,
        customerResolution: false,
      },
    });
    return true;
  } catch {
    return false;
  }
}

/** The steps that keep a draft from being saved, in the order of the flow. */
export function stepProblems(definition: BotFlowDefinition): StepProblem[] {
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  const reached = new Set<string>();
  const pending = botFlowEntryRoots(definition);
  while (pending.length) {
    const node = nodes.get(pending.pop()!);
    if (!node || reached.has(node.id)) continue;
    reached.add(node.id);
    pending.push(...workflowTransitions(node).map(({ target }) => target));
  }
  return definition.nodes.flatMap((node): StepProblem[] => {
    const problems: StepProblem[] = [];
    if (!stepIsValid(node))
      problems.push({
        nodeId: node.id,
        key:
          node.type === "handoff" &&
          node.target === "FIXED" &&
          !node.zammadGroupId
            ? "bots.problem.team"
            : (problemKeys[node.type] ?? "bots.problem.fields"),
      });
    if (!reached.has(node.id))
      problems.push({ nodeId: node.id, key: "bots.problem.unreachable" });
    return problems;
  });
}
