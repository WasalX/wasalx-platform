import assert from "node:assert/strict";
import test from "node:test";
import { botDiagram } from "../app/bots/bot-diagram.ts";
import { markMatches, parseSearchResults } from "../lib/search-contract.ts";

const more = { conversations: false, cases: true, files: false };
const chat = {
  kind: "private",
  id: "42",
  ticket_number: "10042",
  message_id: null,
  name: "Synthetic customer",
  text: null,
  at: "2026-12-01T10:00:00.000001Z",
};
const group = {
  ...chat,
  kind: "group",
  id: "30000000-0000-4000-8000-000000000001",
  ticket_number: null,
  message_id: "40000000-0000-4000-8000-000000000001",
};
const answer = (changes = {}) => ({
  conversations: [chat, group],
  cases: [
    {
      ticket_number: "10042",
      title: "Question",
      team: "Support",
      state: "open",
      closed: false,
    },
  ],
  files: [
    {
      kind: "case",
      id: "42",
      ticket_number: "10042",
      message_id: null,
      filename: "invoice.pdf",
      name: "Synthetic customer",
      at: chat.at,
    },
  ],
  more,
  ...changes,
});

test("search results open only a chat or a case the answer names in full", () => {
  assert.deepEqual(parseSearchResults(answer()), answer());
  for (const broken of [
    null,
    {},
    answer({ more: { conversations: false } }),
    answer({ conversations: [{ ...chat, ticket_number: null }] }),
    answer({ conversations: [{ ...chat, ticket_number: "../42" }] }),
    answer({ conversations: [{ ...group, ticket_number: "10042" }] }),
    answer({ conversations: [{ ...chat, kind: "people" }] }),
    answer({ conversations: [{ ...chat, at: "yesterday" }] }),
    answer({ cases: [{ ticket_number: "10042", title: "Question" }] }),
    answer({ files: [{ ...chat, kind: "email", filename: "invoice.pdf" }] }),
  ])
    assert.throws(() => parseSearchResults(broken), /Invalid search results/u);
});

test("matches are marked in any letter case and never read as a pattern", () => {
  const joined = (value, query) =>
    markMatches(value, query)
      .map((part) => (part.match ? `[${part.text}]` : part.text))
      .join("");
  assert.equal(
    joined("Invoice for the INVOICE desk", "invoice"),
    "[Invoice] for the [INVOICE] desk",
  );
  assert.equal(joined("a.c abc", "a.c"), "[a.c] abc");
  assert.equal(joined("فاتورة نوفمبر", "نوفمبر"), "فاتورة [نوفمبر]");
  assert.equal(joined("Nothing here", "invoice"), "Nothing here");
});

const shape = (definition) => {
  const { cards, columns, rows } = botDiagram(definition);
  return {
    columns,
    rows,
    cards: cards.map((card) => [
      definition.nodes[card.target].id,
      card.index === null ? "points" : "step",
      card.parent ? definition.nodes[card.parent.target].id : null,
      card.row,
    ]),
  };
};

test("the bot diagram draws every step once and points back where paths meet", () => {
  const drawn = shape({
    start: "menu",
    nodes: [
      {
        id: "menu",
        type: "choice",
        options: [
          { label: "Status", next: "lookup" },
          { label: "Person", next: "handoff" },
        ],
      },
      { id: "lookup", type: "action", onSuccess: "sent", onFailure: "handoff" },
      { id: "sent", type: "message", next: "menu" },
      { id: "handoff", type: "handoff" },
      { id: "word", type: "message", next: "done" },
      { id: "done", type: "end" },
    ],
  });
  assert.deepEqual(drawn, {
    // Three ends under the menu, and the steps only a word starts beside them.
    columns: 4,
    rows: 4,
    cards: [
      ["menu", "step", null, 0],
      ["lookup", "step", "menu", 1],
      ["sent", "step", "lookup", 2],
      ["menu", "points", "sent", 3],
      ["handoff", "points", "lookup", 2],
      ["handoff", "step", "menu", 1],
      ["word", "step", null, 0],
      ["done", "step", "word", 1],
    ],
  });
});

test("the bot diagram survives a circle and a step that leads nowhere", () => {
  assert.deepEqual(
    shape({
      start: "one",
      nodes: [
        { id: "one", type: "message", next: "two" },
        { id: "two", type: "message", next: "one" },
        { id: "loose", type: "message", next: "gone" },
      ],
    }).cards,
    [
      ["one", "step", null, 0],
      ["two", "step", "one", 1],
      ["one", "points", "two", 2],
      ["loose", "step", null, 0],
    ],
  );
});
