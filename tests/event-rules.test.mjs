import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTranslator } from "../lib/i18n/translate.ts";
import { englishEventRulesMessages } from "../lib/i18n/messages/en/event-rules.ts";
import { arabicEventRulesMessages } from "../lib/i18n/messages/ar/event-rules.ts";

// The shared core names its modules with .js; here they are read from source.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      const source = new URL(
        specifier.replace(/\.js$/u, ".ts"),
        context.parentURL,
      );
      if (existsSync(fileURLToPath(source))) return next(source.href, context);
    }
    return next(specifier, context);
  },
});
const { parseTicketEventFlow, planTicketEvent, ticketEvents } =
  await import("../packages/core/src/ticket-event-flow.ts");
const {
  addableActions,
  newNode,
  nextStepId,
  ruleProblem,
  simpleRule,
  ticketEventStarter,
  withSimpleRule,
} = await import("../app/event-rules/rule-shape.ts");
const t = createTranslator(englishEventRulesMessages);

test("every starter is valid, simple and written in both languages", () => {
  for (const messages of [englishEventRulesMessages, arabicEventRulesMessages])
    for (const event of ticketEvents) {
      const definition = ticketEventStarter(event, createTranslator(messages));
      assert.deepEqual(parseTicketEventFlow(definition), definition);
      const rule = simpleRule(definition);
      assert.ok(rule, event);
      assert.deepEqual(
        parseTicketEventFlow(withSimpleRule(definition, rule)),
        definition,
      );
    }
});

test("the simple view keeps what an older rule does", () => {
  // Stored rules may leave on a match and use separate end steps.
  const stored = parseTicketEventFlow({
    ...ticketEventStarter("before_agent_reply", t),
    start: "files",
    nodes: [
      {
        id: "files",
        type: "condition",
        variable: "reply.has_attachments",
        operator: "eq",
        value: true,
        onTrue: "skipped",
        onFalse: "open",
      },
      {
        id: "open",
        type: "condition",
        variable: "case.state",
        operator: "ne",
        value: "RESOLVED",
        onTrue: "format",
        onFalse: "skipped",
      },
      {
        id: "format",
        type: "format_reply",
        text: "{{reply.text}}",
        quote: "NONE",
        next: "done",
      },
      { id: "done", type: "end" },
      { id: "skipped", type: "end" },
    ],
  });
  const rule = simpleRule(stored);
  assert.deepEqual(
    rule.checks.map(({ operator, value }) => [operator, value]),
    [
      ["eq", false],
      ["ne", "RESOLVED"],
    ],
  );
  const rewritten = parseTicketEventFlow(withSimpleRule(stored, rule));
  for (const files of [true, false])
    for (const state of ["OPEN", "RESOLVED"]) {
      const input = {
        provider: "WAHA",
        reactions: true,
        variables: {
          "event.kind": "before_agent_reply",
          "provider.kind": "WAHA",
          "reply.text": "Hello",
          "reply.has_attachments": files,
          "case.state": state,
        },
        quotes: {},
      };
      assert.deepEqual(
        planTicketEvent(rewritten, input).effects,
        planTicketEvent(stored, input).effects,
      );
    }
});

test("a rule that branches or checks after an action keeps its step list", () => {
  const base = ticketEventStarter("ticket_closed", t);
  const message = newNode("send_text", "message", "finish", base.event, t);
  const other = newNode("send_text", "other", "finish", base.event, t);
  const check = newNode("condition", "check", "message", base.event, t);
  const finish = { id: "finish", type: "end" };
  for (const definition of [
    {
      ...base,
      start: "check",
      nodes: [{ ...check, onFalse: "other" }, message, other, finish],
    },
    {
      ...base,
      start: "message",
      nodes: [
        { ...message, next: "check" },
        { ...check, onTrue: "other", onFalse: "finish" },
        other,
        finish,
      ],
    },
  ]) {
    assert.doesNotThrow(() => parseTicketEventFlow(definition));
    assert.equal(simpleRule(definition), null);
  }
  // An unlinked step is never dropped by going back to the simple view.
  assert.equal(
    simpleRule({
      ...base,
      nodes: [...base.nodes, { id: "step_1", type: "end" }],
    }),
    null,
  );
  assert.equal(
    simpleRule({ ...base, nodes: [{ ...message, next: "message" }, finish] }),
    null,
  );
});

test("adding actions stays inside the step, message and one-per-rule limits", () => {
  let definition = ticketEventStarter("quoted_command", t);
  assert.deepEqual(addableActions("quoted_command", simpleRule(definition)), [
    "send_text",
    "reaction",
  ]);
  assert.deepEqual(
    addableActions(
      "before_agent_reply",
      simpleRule(ticketEventStarter("before_agent_reply", t)),
    ),
    [],
  );
  const add = (type) => {
    const rule = simpleRule(definition);
    const node = newNode(
      type,
      nextStepId(definition.nodes),
      rule.endId,
      definition.event,
      t,
    );
    const part =
      type === "condition"
        ? { checks: [...rule.checks, node] }
        : { actions: [...rule.actions, node] };
    definition = withSimpleRule(definition, { ...rule, ...part });
    assert.doesNotThrow(() => parseTicketEventFlow(definition));
  };
  for (let count = 0; count < 11; count += 1)
    add(count % 2 ? "reaction" : "send_text");
  assert.deepEqual(
    addableActions("quoted_command", simpleRule(definition)),
    [],
  );
  for (let count = 0; count < 8; count += 1) add("condition");
  assert.equal(definition.nodes.length, 21);
  assert.equal(definition.maxSteps, 21);
});

test("saving names the first thing to fix", () => {
  const closed = ticketEventStarter("ticket_closed", t);
  const command = ticketEventStarter("quoted_command", t);
  const reply = ticketEventStarter("before_agent_reply", t);
  const [message, end] = closed.nodes;
  const member = "10100000-0000-4000-8000-000000000001";
  const specific = (memberIds) => ({
    ...command,
    permission: { mode: "SPECIFIC", memberIds },
  });
  const cases = [
    [closed, null],
    [{ ...closed, name: "" }, "name"],
    [{ ...closed, nodes: [{ ...message, text: "" }, end] }, "text"],
    [
      { ...closed, nodes: [{ ...message, text: "{{reply.text}}" }, end] },
      "text",
    ],
    [
      {
        ...closed,
        nodes: [
          {
            ...newNode("reaction", "message", "finish", "ticket_closed", t),
            emoji: "ok",
          },
          end,
        ],
      },
      "emoji",
    ],
    [{ ...closed, maxSteps: 1 }, "paths"],
    [
      { ...closed, nodes: [...closed.nodes, { id: "loose", type: "end" }] },
      "paths",
    ],
    [
      {
        ...reply,
        nodes: reply.nodes.map((node) =>
          node.type === "format_reply"
            ? { ...node, text: "Case {{case.number}}" }
            : node,
        ),
      },
      "replyText",
    ],
    [
      {
        ...reply,
        nodes: reply.nodes.map((node) =>
          node.type === "condition"
            ? { ...node, variable: "agent.name", value: undefined }
            : node,
        ),
      },
      "check",
    ],
    [{ ...command, command: "close" }, "command"],
    [specific([]), "members"],
    [specific([member]), null],
    [specific([member.replace("101", "202")]), "membersUnavailable"],
  ];
  for (const [definition, expected] of cases) {
    assert.equal(ruleProblem(definition, [member]), expected);
    if (expected)
      for (const messages of [
        englishEventRulesMessages,
        arabicEventRulesMessages,
      ])
        assert.ok(messages[`eventRules.problem.${expected}`]);
  }
});

test("both languages have the same event rule messages and placeholders", () => {
  assert.deepEqual(
    Object.keys(arabicEventRulesMessages),
    Object.keys(englishEventRulesMessages),
  );
  const names = (text) =>
    [...text.matchAll(/\{+[a-zA-Z.]+\}+/gu)].map(String).sort();
  for (const [key, text] of Object.entries(arabicEventRulesMessages)) {
    assert.deepEqual(names(text), names(englishEventRulesMessages[key]), key);
    if (key !== "eventRules.step") assert.match(text, /[\u0600-\u06ff]/u, key);
  }
});
