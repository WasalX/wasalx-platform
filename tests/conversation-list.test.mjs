import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_QUERY_LENGTH,
  DEFAULT_CONVERSATION_FILTERS,
  activeFilterCount,
  conversationFromTicket,
  conversationKey,
  conversationListInput,
  conversationListUnsupported,
  fetchConversationPage,
  filterConversationsByChannel,
  formatConversationFilters,
  openConversationRow,
  parseConversationFilters,
  reconcileConversations,
  waitFor,
} from "../lib/conversation-list.ts";
import {
  parseConversation,
  parseConversationPage,
} from "../lib/conversations-contract.ts";
import { arabicInboxListMessages } from "../lib/i18n/messages/ar/inbox-list.ts";
import { englishInboxListMessages } from "../lib/i18n/messages/en/inbox-list.ts";

const connection = "41000000-0000-4000-8000-000000000001";
const ticket = {
  id: "42",
  number: "1042",
  title: "Synthetic request",
  updated_at: "2026-12-01T09:00:00.000Z",
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};
const filters = (value) => ({ ...DEFAULT_CONVERSATION_FILTERS, ...value });

test("filters round-trip through one address value and keep the old closed link", () => {
  for (const value of [
    {},
    { view: "waiting" },
    { closed: true },
    { view: "mine", kind: "group", closed: true, unassigned: true },
    { team: "2", number: connection, tag: "VIP. tag-طلب" },
    { tag: "closed.mine" },
  ]) {
    const wanted = filters(value);
    const text = formatConversationFilters(wanted);
    const url = new URL("https://portal.example.test/app?view=inbox");
    if (text) url.searchParams.set("filter", text);
    assert.deepEqual(
      parseConversationFilters(new URL(url.href).searchParams.get("filter")),
      wanted,
    );
  }
  assert.equal(formatConversationFilters(filters({})), null);
  assert.equal(formatConversationFilters(filters({ closed: true })), "closed");
  assert.deepEqual(
    parseConversationFilters("closed"),
    filters({ closed: true }),
  );
});

test("unknown and unsafe filter values are dropped, never sent", () => {
  for (const value of [
    null,
    "",
    "open",
    "all",
    "nonsense",
    "team-0",
    "team-1 OR 1",
    "number-1",
    "tag-",
    "tag-\u0000",
    `tag-${"x".repeat(161)}`,
  ])
    assert.deepEqual(parseConversationFilters(value), filters({}), `${value}`);
  assert.deepEqual(
    parseConversationFilters("mine.nonsense.team-x.closed"),
    filters({ view: "mine", closed: true }),
  );
});

test("the request carries only the filters that are on", () => {
  assert.deepEqual(conversationListInput(filters({}), "  ", 50), {
    view: "all",
    limit: 50,
  });
  assert.deepEqual(
    conversationListInput(
      filters({
        view: "mine",
        kind: "email",
        closed: true,
        unassigned: true,
        team: "2",
        number: connection,
        tag: "VIP",
      }),
      " refund ",
      100,
      "next",
    ),
    {
      view: "mine",
      limit: 100,
      kind: "email",
      closed: true,
      unassigned: true,
      team_id: "2",
      connection_id: connection,
      tag: "VIP",
      query: "refund",
      cursor: "next",
    },
  );
  assert.equal(CONVERSATION_QUERY_LENGTH, 160);
  assert.equal(activeFilterCount(filters({ view: "mine" })), 0);
  assert.equal(activeFilterCount(filters({ kind: "group", tag: "VIP" })), 2);
});

test("a concrete channel intersects kind and survives pagination, but clearing drops it", () => {
  const selected = parseConversationFilters(
    "mine.group.channel-whatsapp.team-2",
  );
  assert.deepEqual(conversationListInput(selected, "  help  ", 50, "next"), {
    view: "mine",
    limit: 50,
    kind: "group",
    channel: "WHATSAPP",
    team_id: "2",
    query: "help",
    cursor: "next",
  });
  assert.deepEqual(
    conversationListInput(filters({ channel: "EMAIL" }), "", 50),
    {
      view: "all",
      limit: 50,
      channel: "EMAIL",
    },
  );
  assert.deepEqual(conversationListInput(filters({ channel: null }), "", 50), {
    view: "all",
    limit: 50,
  });
  for (const channel of [
    "OTHER",
    "not listed",
    "NEW_CHANNEL",
    "email",
    "X".repeat(65),
  ])
    assert.deepEqual(conversationListInput(filters({ channel }), "", 50), {
      view: "all",
      limit: 50,
    });
});

const emailFilter = filters({ channel: "EMAIL" });
const otherEmail = {
  ...conversationFromTicket(ticket),
  kind: "other",
  channel: "EMAIL",
};
const sharedPage = {
  items: [otherEmail],
  next_cursor: "next",
  counts: { waiting: 1, mine: 3, all: 5 },
};

test("server totals are shown only for scoped channel pages", async () => {
  const calls = [];
  const execute = async (operation, input) => {
    calls.push([operation, input]);
    return sharedPage;
  };
  const page = await fetchConversationPage(
    execute,
    emailFilter,
    "",
    50,
    null,
    "current",
  );
  assert.deepEqual(page, { ...sharedPage, mode: "current" });
  await fetchConversationPage(
    execute,
    emailFilter,
    "",
    50,
    page.next_cursor,
    page.mode,
  );
  assert.deepEqual(calls, [
    ["CONVERSATION_LIST", { view: "all", limit: 50, channel: "EMAIL" }],
    [
      "CONVERSATION_LIST",
      { view: "all", limit: 50, channel: "EMAIL", cursor: "next" },
    ],
  ]);
  for (const channel of ["OTHER", "WHATSAPP"]) {
    const ignored = await fetchConversationPage(
      execute,
      filters({ channel }),
      "",
      50,
      null,
      "current",
    );
    assert.equal(ignored.counts, null);
    assert.deepEqual(filterConversationsByChannel(ignored.items, channel), []);
  }
});

test("a rejected channel preserves the shared list, legacy email optimization and cursor", async () => {
  for (const [channel, kind, expected] of [
    ["EMAIL", null, { kind: "email" }],
    ["EMAIL", "group", { kind: "group" }],
    ["WHATSAPP", null, {}],
    ["TELEGRAM", null, {}],
  ]) {
    const calls = [];
    const execute = async (operation, input) => {
      calls.push([operation, input]);
      if (input.channel) throw { status: 400 };
      return sharedPage;
    };
    const selected = filters({ channel, kind, team: "2" });
    const first = await fetchConversationPage(
      execute,
      selected,
      " refund ",
      50,
      null,
      "current",
    );
    assert.equal(first.mode, "legacy");
    assert.equal(first.counts, null);
    const next = await fetchConversationPage(
      execute,
      selected,
      " refund ",
      50,
      first.next_cursor,
      first.mode,
    );
    assert.equal(next.counts, null);
    const common = { view: "all", limit: 50, team_id: "2", query: "refund" };
    assert.deepEqual(calls, [
      ["CONVERSATION_LIST", { ...common, channel, ...(kind ? { kind } : {}) }],
      ["CONVERSATION_LIST", { ...common, ...expected }],
      ["CONVERSATION_LIST", { ...common, ...expected, cursor: "next" }],
    ]);
  }
});

test("a case-only server keeps its own cursors and never invents a requested channel", async () => {
  const calls = [];
  const execute = async (operation, input) => {
    calls.push([operation, input]);
    if (operation === "CONVERSATION_LIST")
      throw { status: input.channel ? 422 : 404 };
    return { items: [ticket], next_cursor: "42" };
  };
  const page = await fetchConversationPage(
    execute,
    emailFilter,
    "",
    50,
    null,
    "current",
  );
  assert.equal(page.mode, "basic");
  assert.equal(page.counts, null);
  assert.deepEqual(filterConversationsByChannel(page.items, "EMAIL"), []);
  await fetchConversationPage(
    execute,
    emailFilter,
    "",
    50,
    page.next_cursor,
    page.mode,
  );
  assert.deepEqual(calls, [
    ["CONVERSATION_LIST", { view: "all", limit: 50, channel: "EMAIL" }],
    ["CONVERSATION_LIST", { view: "all", limit: 50, kind: "email" }],
    ["LIST", { state: "open", limit: 50 }],
    ["LIST", { state: "open", limit: 50, before: "42" }],
  ]);
});

test("malformed fallback case rows and cursors fail closed", async () => {
  for (const page of [
    { items: [{ ...ticket, id: "invalid" }], next_cursor: null },
    { items: [ticket], next_cursor: 42 },
  ])
    await assert.rejects(
      fetchConversationPage(
        async () => page,
        emailFilter,
        "",
        50,
        null,
        "basic",
      ),
      /Invalid (conversation list|case cursor)/u,
    );
});

test("invalid responses, access errors and failed continuations never broaden a channel request", async () => {
  for (const [status, cursor] of [
    [401],
    [403],
    [429],
    [503],
    [400, "next"],
    [422, "next"],
    [404, "next"],
    [undefined],
  ]) {
    let calls = 0;
    const execute = async () => {
      calls++;
      if (status) throw { status };
      return { ...sharedPage, items: [{ ...otherEmail, channel: "bad key" }] };
    };
    await assert.rejects(
      fetchConversationPage(
        execute,
        emailFilter,
        "",
        50,
        cursor ?? null,
        "current",
      ),
      status ? { status } : /Invalid conversation list/u,
    );
    assert.equal(calls, 1);
  }
});

test("a case from an older server becomes a valid row without invented facts", () => {
  const row = parseConversation(conversationFromTicket(ticket));
  assert.equal(row.kind, "private");
  assert.equal(row.name, ticket.customer);
  assert.equal(row.ticket_number, "1042");
  assert.deepEqual(
    [row.preview, row.waiting_since, row.unread, row.mine, row.owner_id],
    [null, null, 0, false, null],
  );
  const email = conversationFromTicket({
    ...ticket,
    channel: "email",
    customer: null,
    owner: "Synthetic agent",
    owner_id: "9",
  });
  assert.deepEqual(
    [email.kind, email.name, email.owner, email.owner_id],
    ["email", ticket.title, "Synthetic agent", "9"],
  );
});

test("only an unknown operation falls back; lost access and outages do not", () => {
  for (const status of [400, 404, 422, 501])
    assert.equal(conversationListUnsupported(status), true, `${status}`);
  for (const status of [401, 403, 429, 500, 502, 503, undefined])
    assert.equal(conversationListUnsupported(status), false, `${status}`);
});

test("the open case stays with its current state and without old waiting marks", () => {
  const before = {
    ...conversationFromTicket(ticket),
    preview: "Can it be ready today?",
    waiting_since: "2026-12-01T08:00:00.000Z",
    unread: 2,
    bot: true,
    tags: ["VIP"],
  };
  const after = openConversationRow(
    { ...ticket, closed: true, state: "closed" },
    before,
  );
  assert.deepEqual(
    [after.closed, after.waiting_since, after.unread, after.bot],
    [true, null, 0, false],
  );
  assert.deepEqual([after.preview, after.tags], [before.preview, ["VIP"]]);
  assert.deepEqual(
    openConversationRow(ticket, undefined),
    conversationFromTicket(ticket),
  );
});

test("a refresh keeps the identity of unchanged rows and drops repeats", () => {
  const group = {
    ...conversationFromTicket(ticket),
    kind: "group",
    id: connection,
    ticket_number: null,
  };
  const first = conversationFromTicket(ticket);
  const next = reconcileConversations(
    [first, group],
    [{ ...group, unread: 1 }, { ...first }, { ...first }],
  );
  assert.equal(next.length, 2);
  assert.equal(next[1], first);
  assert.notEqual(next[0], group);
  assert.notEqual(conversationKey(group), conversationKey(first));
  assert.equal(
    parseConversationPage({
      items: next,
      next_cursor: null,
      counts: { all: 2, waiting: 1, mine: 0 },
    }).items.length,
    2,
  );
});

test("rows keep the server order, and a conversation that moved keeps only its last place", () => {
  const row = (id, waiting_since, last_at) => ({
    ...conversationFromTicket({ ...ticket, id, number: `10${id}` }),
    waiting_since,
    last_at,
  });
  const at = (minute) => `2026-12-01T08:${minute}:00.000000Z`;
  const oldest = row("1", at("01"), at("50"));
  const second = row("2", at("05"), at("06"));
  const third = row("3", at("10"), at("40"));
  // The oldest one was answered and wrote again before the next page was read.
  const again = { ...oldest, waiting_since: at("55"), last_at: at("55") };
  assert.deepEqual(
    reconcileConversations([oldest, second], [oldest, second, third]),
    [oldest, second, third],
  );
  assert.deepEqual(
    reconcileConversations([oldest, second], [oldest, second, third, again]),
    [second, third, again],
  );
});

test("waiting time grows from minutes to days and marks a long wait", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const wait = (minutes) =>
    waitFor(new Date(now - minutes * 60_000).toISOString(), now);
  // A clock that runs ahead never shows a negative wait.
  assert.deepEqual(wait(-5), { value: 1, unit: "minute", long: false });
  assert.deepEqual(wait(9), { value: 9, unit: "minute", long: false });
  assert.deepEqual(wait(22), { value: 22, unit: "minute", long: true });
  assert.deepEqual(wait(125), { value: 2, unit: "hour", long: true });
  assert.deepEqual(wait(3_000), { value: 2, unit: "day", long: true });
});

test("the list has the same messages in English and Arabic", () => {
  assert.deepEqual(
    Object.keys(arabicInboxListMessages).sort(),
    Object.keys(englishInboxListMessages).sort(),
  );
});
