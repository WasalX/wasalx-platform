import assert from "node:assert/strict";
import test from "node:test";
import { parseConversationPage } from "../lib/conversations-contract.ts";

const conversation = {
  kind: "private",
  id: "42",
  ticket_number: "10042",
  title: "Synthetic question",
  name: "Synthetic customer",
  preview: "هل يمكن المساعدة؟",
  last_sender: "customer",
  last_at: "2026-12-01T10:00:00.000001Z",
  waiting_since: "2026-12-01T09:59:00.000000Z",
  unread: 2,
  state: "open",
  closed: false,
  team: "Support",
  team_id: "3",
  owner: null,
  owner_id: null,
  mine: false,
  bot: false,
  tags: ["VIP"],
  connection_id: "12000000-0000-4000-8000-000000000001",
  connection_name: "Main line",
  delivery_failed: false,
};
const group = {
  ...conversation,
  kind: "group",
  id: "13000000-0000-4000-8000-000000000001",
  ticket_number: null,
  state: null,
};
const page = {
  items: [conversation, group],
  next_cursor: "synthetic-cursor",
  counts: { waiting: 2, mine: 0, all: 2 },
};

test("a conversation page keeps cases and group chats in one list", () => {
  assert.deepEqual(parseConversationPage(page), page);
  assert.deepEqual(
    parseConversationPage({ ...page, items: [], next_cursor: null }).items,
    [],
  );
});

test("malformed conversations fail closed instead of reaching the inbox", () => {
  for (const change of [
    { kind: "sms" },
    { id: "13000000-0000-4000-8000-000000000001" },
    { id: 42 },
    { last_at: "yesterday" },
    { waiting_since: "" },
    { unread: -1 },
    { unread: "2" },
    { closed: null },
    { last_sender: "admin" },
    { tags: [1] },
    { preview: undefined },
  ])
    assert.throws(
      () =>
        parseConversationPage({
          ...page,
          items: [{ ...conversation, ...change }],
        }),
      /Invalid conversation list/u,
      JSON.stringify(change),
    );
  assert.throws(() =>
    parseConversationPage({ ...page, items: [{ ...group, id: "42" }] }),
  );
  assert.throws(() =>
    parseConversationPage({ ...page, items: [conversation, conversation] }),
  );
  for (const change of [
    { items: null },
    { next_cursor: 7 },
    { next_cursor: undefined },
    { counts: { waiting: 1, mine: 0 } },
  ])
    assert.throws(() => parseConversationPage({ ...page, ...change }));
  for (const value of [null, [], "page"])
    assert.throws(() => parseConversationPage(value));
});
