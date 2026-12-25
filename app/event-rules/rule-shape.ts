import {
  parseTicketEventFlow,
  ticketEventVariables,
  type TicketEvent,
  type TicketEventDefinition,
  type TicketEventNode,
} from "../../packages/core/src/ticket-event-flow.ts";

export type NodeType = TicketEventNode["type"];
export type Condition = Extract<TicketEventNode, { type: "condition" }>;
export type Action = Exclude<TicketEventNode, { type: "condition" | "end" }>;
export type MemberOption = { id: string; label: string };
export type VariableSpec = (typeof ticketEventVariables)[TicketEvent][string];
export type Translate = (
  key: string,
  values?: Record<string, string | number>,
) => string;

export const MAX_RULE_STEPS = 32;
/** The outbox takes at most this many messages and reactions for one event. */
const MAX_FEEDBACK = 11;

export const variableDefault = (
  spec: VariableSpec,
): string | boolean | number =>
  typeof spec !== "string"
    ? (spec[0] ?? "")
    : spec === "boolean"
      ? false
      : spec === "number"
        ? 0
        : "";

export const targets = (node: TicketEventNode): string[] =>
  node.type === "condition"
    ? [node.onTrue, node.onFalse]
    : node.type === "end"
      ? []
      : [node.next];

export const nodeTypes = (event: TicketEvent): NodeType[] =>
  event === "before_agent_reply"
    ? ["condition", "format_reply", "end"]
    : [
        "condition",
        "send_text",
        "reaction",
        ...(event === "quoted_command" ? (["close_ticket"] as const) : []),
        "end",
      ];

export function newNode(
  type: NodeType,
  id: string,
  next: string,
  event: TicketEvent,
  t: Translate,
): TicketEventNode {
  if (type === "end") return { id, type };
  if (type === "condition")
    return {
      id,
      type,
      variable: "case.state",
      operator: "eq",
      value: "OPEN",
      onTrue: next,
      onFalse: next,
    };
  if (type === "reaction")
    return { id, type, emoji: "✅", quote: "ORIGINAL", next };
  if (type === "close_ticket") return { id, type, next };
  if (type === "format_reply")
    return {
      id,
      type,
      text: t("eventRules.template.reply"),
      quote: "ORIGINAL",
      next,
    };
  return {
    id,
    type,
    text: t(
      event === "ticket_closed"
        ? "eventRules.template.closed"
        : "eventRules.template.reference",
    ),
    quote: "ORIGINAL",
    missingVariable: "ERROR",
    next,
  };
}

export function nextStepId(nodes: readonly TicketEventNode[]) {
  let number = 1;
  while (nodes.some((node) => node.id === `step_${number}`)) number += 1;
  return `step_${number}`;
}

/** Pure starters; applying one replaces only the controlled, unsaved definition. */
export function ticketEventStarter(
  event: TicketEvent,
  t: Translate,
): TicketEventDefinition {
  const finish: TicketEventNode = { id: "finish", type: "end" };
  const base = {
    schemaVersion: 1 as const,
    kind: "TICKET_EVENT" as const,
    name: t(`eventRules.event.${event}`),
    event,
    maxSteps: 16,
  };
  if (event === "before_agent_reply")
    return {
      ...base,
      start: "attachments",
      nodes: [
        {
          id: "attachments",
          type: "condition",
          variable: "reply.has_attachments",
          operator: "eq",
          value: false,
          onTrue: "format",
          onFalse: "finish",
        },
        newNode("format_reply", "format", "finish", event, t),
        finish,
      ],
    };
  if (event === "quoted_command")
    return {
      ...base,
      command: "/close",
      permission: { mode: "AGENTS" },
      start: "close",
      nodes: [{ id: "close", type: "close_ticket", next: "finish" }, finish],
    };
  return {
    ...base,
    start: "message",
    nodes: [newNode("send_text", "message", "finish", event, t), finish],
  };
}

export type SimpleRule = {
  checks: Condition[];
  actions: Action[];
  endId: string;
};

const opposite = {
  eq: "ne",
  ne: "eq",
  gt: "lte",
  gte: "lt",
  lt: "gte",
  lte: "gt",
} as const;

/** The same check read the other way round, so that a match continues the rule. */
function flipped(check: Condition): Condition | null {
  if (check.operator === "exists") return null;
  const turned = { ...check, onTrue: check.onFalse, onFalse: check.onTrue };
  return typeof check.value === "boolean"
    ? { ...turned, value: !check.value }
    : { ...turned, operator: opposite[check.operator] };
}

/**
 * Reads a rule as "only if every check matches, then these actions, in order".
 * Returns null when it branches in any other way; such a rule keeps its step list.
 */
export function simpleRule(
  definition: TicketEventDefinition,
): SimpleRule | null {
  const byId = new Map(definition.nodes.map((node) => [node.id, node]));
  const isEnd = (id: string) => byId.get(id)?.type === "end";
  const seen = new Set<string>();
  const checks: Condition[] = [];
  const actions: Action[] = [];
  let id = definition.start;
  for (;;) {
    const node = byId.get(id);
    if (!node) return null;
    if (node.type === "end") {
      // A skipped rule and a finished rule may share one end step.
      seen.add(id);
      break;
    }
    if (seen.has(id)) return null;
    seen.add(id);
    if (node.type !== "condition") {
      actions.push(node);
      id = node.next;
      continue;
    }
    if (actions.length) return null;
    const check = isEnd(node.onFalse)
      ? node
      : isEnd(node.onTrue)
        ? flipped(node)
        : null;
    if (!check) return null;
    checks.push(check);
    seen.add(check.onFalse);
    id = check.onTrue;
  }
  return byId.size === definition.nodes.length &&
    seen.size === definition.nodes.length
    ? { checks, actions, endId: id }
    : null;
}

/** Writes a simple rule back as steps. A failed check and the last action both reach the end step. */
export function withSimpleRule(
  definition: TicketEventDefinition,
  { checks, actions, endId }: SimpleRule,
): TicketEventDefinition {
  const steps = [...checks, ...actions];
  const nodes: TicketEventNode[] = steps.map((step, index) => {
    const next = steps[index + 1]?.id ?? endId;
    return step.type === "condition"
      ? { ...step, onTrue: next, onFalse: endId }
      : { ...step, next };
  });
  nodes.push({ id: endId, type: "end" });
  return {
    ...definition,
    start: nodes[0]!.id,
    nodes,
    maxSteps: Number.isFinite(definition.maxSteps)
      ? Math.max(definition.maxSteps, Math.min(nodes.length, MAX_RULE_STEPS))
      : definition.maxSteps,
  };
}

/** Actions that can still be added without breaking a limit of the rule. */
export function addableActions(
  event: TicketEvent,
  { checks, actions }: SimpleRule,
): Action["type"][] {
  if (checks.length + actions.length + 1 >= MAX_RULE_STEPS) return [];
  const feedback = actions.filter(
    (action) => action.type === "send_text" || action.type === "reaction",
  ).length;
  return nodeTypes(event).filter(
    (type): type is Action["type"] =>
      type !== "condition" &&
      type !== "end" &&
      (type === "send_text" || type === "reaction"
        ? feedback < MAX_FEEDBACK
        : !actions.some((action) => action.type === type)),
  );
}

export type RuleProblem =
  | "name"
  | "command"
  | "members"
  | "membersUnavailable"
  | "text"
  | "replyText"
  | "emoji"
  | "check"
  | "paths";

/** Names the first thing to fix. The shared parser stays the only judge of a valid rule. */
export function ruleProblem(
  definition: TicketEventDefinition,
  memberIds: readonly string[],
): RuleProblem | null {
  const { event, permission } = definition;
  if (
    event === "quoted_command" &&
    permission?.mode === "SPECIFIC" &&
    permission.memberIds.length &&
    permission.memberIds.some((id) => !memberIds.includes(id))
  )
    return "membersUnavailable";
  try {
    parseTicketEventFlow(definition);
    return null;
  } catch {
    /* Find the part that fails on its own. */
  }
  const end: TicketEventNode = { id: "done", type: "end" };
  const fails = (part: Partial<TicketEventDefinition>) => {
    try {
      parseTicketEventFlow({
        schemaVersion: 1,
        kind: "TICKET_EVENT",
        name: "Rule",
        event,
        start: "done",
        maxSteps: 2,
        nodes: [end],
        ...(event === "quoted_command"
          ? { command: "/close", permission: { mode: "AGENTS" } }
          : {}),
        ...part,
      });
      return false;
    } catch {
      return true;
    }
  };
  if (fails({ name: definition.name })) return "name";
  if (event === "quoted_command") {
    if (fails({ command: definition.command })) return "command";
    if (fails({ permission })) return "members";
  }
  for (const node of definition.nodes) {
    if (node.type === "end" || node.type === "close_ticket") continue;
    const alone: TicketEventNode =
      node.type === "condition"
        ? { ...node, id: "only", onTrue: "done", onFalse: "done" }
        : { ...node, id: "only", next: "done" };
    if (!fails({ start: "only", nodes: [alone, end] })) continue;
    if (node.type === "condition") return "check";
    if (node.type === "reaction") return "emoji";
    return node.type === "format_reply" && node.text ? "replyText" : "text";
  }
  return "paths";
}

export const sampleMember = "00000000-0000-4000-8000-000000000001";

/** Made-up values for the example and the test run. Nothing here comes from a real case. */
export function sampleValue(
  key: string,
  definition: Pick<TicketEventDefinition, "event" | "command">,
  provider: "WAHA" | "META",
  t: Translate,
): string | number | boolean {
  switch (key) {
    case "event.kind":
      return definition.event;
    case "provider.kind":
      return provider;
    case "command.text":
      return definition.command ?? "";
    case "case.number":
      return "50001";
    case "case.reference":
      return "REF-50001";
    case "case.closed_at":
      return "2026-10-05T12:00:00Z";
    case "reply.text":
    case "message.text":
      return t("eventRules.sample.text");
    case "group.name":
      return t("eventRules.sample.group");
    case "agent.name":
      return t("eventRules.sample.agent");
    default:
      return variableDefault(
        ticketEventVariables[definition.event][key] ?? "string",
      );
  }
}
