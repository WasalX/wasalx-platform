import assert from "node:assert/strict";
import test from "node:test";
import { stepProblems } from "../app/bots/editor/flow-problems.ts";
import {
  insertWorkflowStep,
  removeWorkflowStep,
  workflowOutline,
} from "../lib/workflow-graph.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import {
  parseBotFlow,
  type BotFlowDefinition,
} from "../packages/core/src/bot-flow.ts";

const flow: BotFlowDefinition = {
  schemaVersion: 1,
  name: "Support",
  start: "menu",
  maxSteps: 10,
  nodes: [
    {
      id: "menu",
      type: "choice",
      prompt: "How can we help?",
      options: [
        { id: "person", label: "Talk to a person", next: "team" },
        { id: "place", label: "Share my location", next: "where" },
      ],
    },
    { id: "where", type: "request_location", prompt: "Where?", next: "team" },
    {
      id: "team",
      type: "handoff",
      target: "CLIENT_PRIMARY",
      priority: "2 normal",
    },
  ],
};

test("a step added on a path joins both ends of it and the flow stays valid", () => {
  const step = {
    id: "note",
    type: "send_text" as const,
    text: "One moment",
    next: "team",
  };
  const between = insertWorkflowStep(flow, "menu", "choice:person", step);
  const menu = between.nodes[0]!;
  assert.equal(menu.type === "choice" && menu.options[0]!.next, "note");
  assert.equal(
    menu.type === "choice" && menu.options[1]!.next,
    "where",
    "other paths stay",
  );
  assert.doesNotThrow(() => parseBotFlow(between));

  const first = insertWorkflowStep(flow, null, "start", {
    ...step,
    next: "menu",
  });
  assert.equal(first.start, "note");
  assert.doesNotThrow(() => parseBotFlow(first));
});

test("removing a step joins the steps around it and never breaks a path", () => {
  const removed = removeWorkflowStep(flow, "where");
  assert.ok(removed);
  assert.doesNotThrow(() => parseBotFlow(removed));
  const menu = removed.nodes[0]!;
  assert.deepEqual(
    menu.type === "choice" && menu.options.map(({ next }) => next),
    ["team", "team"],
  );
  assert.equal(removeWorkflowStep(flow, "menu"), null, "the first step stays");
  assert.equal(
    removeWorkflowStep(flow, "team"),
    null,
    "the only end of a path stays",
  );
  assert.equal(
    removeWorkflowStep(
      {
        ...flow,
        entryCommands: [
          { id: "e", aliases: ["map"], target: "where", enabled: false },
        ],
      },
      "where",
    ),
    null,
    "the target of an entry command stays, even while it is off",
  );
});

test("the list shows every step once, names its path and links back to shared steps", () => {
  const rows = workflowOutline(flow).map((entry) => [
    entry.kind,
    entry.kind === "step" ? entry.nodeId : entry.target,
    entry.indent,
    entry.via?.transition.label ?? entry.via?.transition.kind ?? null,
  ]);
  assert.deepEqual(rows, [
    ["step", "menu", 0, null],
    ["step", "team", 1, "Talk to a person"],
    ["step", "where", 1, "Share my location"],
    ["link", "team", 1, "next"],
  ]);
  // A step nothing leads to is still listed, or it could not be fixed.
  const loose = {
    ...flow,
    nodes: [...flow.nodes, { id: "lost", type: "end" as const }],
  };
  assert.ok(
    workflowOutline(loose).some(
      (entry) => entry.kind === "step" && entry.nodeId === "lost",
    ),
  );
});

test("problems name the step to fix, and agree with the flow parser", () => {
  assert.deepEqual(stepProblems(flow), []);
  const broken: BotFlowDefinition = {
    ...flow,
    nodes: [
      flow.nodes[0]!,
      { id: "where", type: "request_location", prompt: "", next: "team" },
      {
        id: "team",
        type: "handoff",
        target: "FIXED",
        zammadGroupId: "",
        priority: "2 normal",
      },
      { id: "lost", type: "send_media", assetId: "", next: "team" },
    ],
  };
  const problems = stepProblems(broken);
  assert.deepEqual(problems, [
    { nodeId: "where", key: "bots.problem.message" },
    { nodeId: "team", key: "bots.problem.team" },
    { nodeId: "lost", key: "bots.problem.file" },
    { nodeId: "lost", key: "bots.problem.unreachable" },
  ]);
  assert.throws(() => parseBotFlow(broken));
  for (const { key } of problems) {
    assert.ok(englishMessages[key]);
    assert.match(arabicMessages[key], /\p{Script=Arabic}/u);
  }
});
