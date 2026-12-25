import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { createConversationSaver } from "../app/conversation/conversation-save.ts";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";

const OPERATION = "11111111-1111-4111-8111-111111111111";
const failure = (status, code) =>
  Object.assign(new Error("failed"), { status, code });
const memory = (initial = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
};
function harness(kind, { storage = memory() } = {}) {
  const calls = [];
  const answers = [];
  let saved = 0;
  const saver = createConversationSaver({
    operation: `CONVERSATION_${kind}_SAVE`,
    ticketId: "42",
    storage,
    storageKey: "pending",
    merge:
      kind === "TAGS"
        ? (_, later) => later
        : (earlier, later) => ({
            values: { ...earlier?.values, ...later.values },
          }),
  });
  const context = {
    execute: (operation, input) => {
      calls.push({ operation, input });
      return new Promise((resolve, reject) =>
        answers.push({ resolve, reject }),
      );
    },
    onSaved: () => saved++,
  };
  return { answers, calls, context, saver, storage, saved: () => saved };
}

test("a tag save shows at once, sends every tag and keeps the server's answer", async () => {
  const { answers, calls, context, saver, storage, saved } = harness("TAGS");
  const save = saver.save(context, { tags: ["VIP", "Refund"] });
  assert.deepEqual(saver.read().pending, { tags: ["VIP", "Refund"] });
  assert.equal(calls[0].operation, "CONVERSATION_TAGS_SAVE");
  assert.deepEqual(calls[0].input.tags, ["VIP", "Refund"]);
  assert.equal(calls[0].input.ticket_id, "42");
  assert.equal(storage.values.get("pending"), calls[0].input.operation_id);
  const result = { state: "APPLIED", tags: ["Refund", "VIP"], updated_at: "b" };
  answers[0].resolve(result);
  await save;
  assert.equal(saver.read().status, "idle");
  assert.equal(saver.read().pending, null);
  assert.equal(saver.read().confirmed.result, result);
  assert.equal(storage.values.size, 0);
  assert.equal(saved(), 1);
});

test("changes made during a save follow it as one request with a new operation", async () => {
  const { answers, calls, context, saver } = harness("TAGS");
  const save = saver.save(context, { tags: ["A"] });
  await saver.save(context, { tags: ["A", "B"] });
  await saver.save(context, { tags: ["B"] });
  assert.equal(calls.length, 1);
  assert.deepEqual(saver.read().pending, { tags: ["B"] });
  answers[0].resolve({ state: "APPLIED", tags: ["A"], updated_at: "b" });
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input.tags, ["B"]);
  assert.notEqual(calls[1].input.operation_id, calls[0].input.operation_id);
  assert.deepEqual(saver.read().pending, { tags: ["B"] });
  answers[1].resolve({ state: "APPLIED", tags: ["B"], updated_at: "c" });
  await save;
  assert.equal(saver.read().status, "idle");
});

test("a refused tag save rolls back and forgets the operation", async () => {
  const { answers, context, saver, storage, saved } = harness("TAGS");
  const save = saver.save(context, { tags: ["Gone"] });
  answers[0].reject(failure(400));
  await save;
  assert.equal(saver.read().status, "failed");
  assert.equal(saver.read().pending, null);
  assert.equal(storage.values.size, 0);
  assert.equal(saved(), 0);
});

test("a refused field save keeps the typed answers for another try", async () => {
  const { answers, calls, context, saver } = harness("FIELDS");
  const save = saver.save(context, { values: { 1: "one" } });
  await saver.save(context, { values: { 2: "two" } });
  answers[0].reject(failure(409));
  await save;
  assert.equal(calls.length, 1);
  assert.deepEqual(saver.read().failed, { values: { 1: "one", 2: "two" } });
  const retry = saver.save(context, saver.read().failed);
  answers[1].resolve({ state: "APPLIED" });
  await retry;
  assert.deepEqual(calls[1].input.values, { 1: "one", 2: "two" });
  assert.deepEqual(saver.read().confirmed.input, {
    values: { 1: "one", 2: "two" },
  });
  assert.equal(saver.read().failed, null);
});

for (const [name, cause] of [
  ["network loss", new TypeError("fetch failed")],
  ["a server failure", failure(503, "WORKSPACE_OUTCOME_UNKNOWN")],
])
  test(`${name} blocks another save until the receipt answers`, async () => {
    const { answers, calls, context, saver, storage, saved } = harness("TAGS");
    const save = saver.save(context, { tags: ["A"] });
    answers[0].reject(cause);
    await save;
    const id = calls[0].input.operation_id;
    assert.equal(saver.read().status, "unknown");
    assert.equal(storage.values.get("pending"), id);
    await saver.save(context, { tags: ["B"] });
    assert.equal(calls.length, 1);

    const failed = saver.check(context, true);
    answers[1].reject(new TypeError("fetch failed"));
    await failed;
    assert.equal(saver.read().status, "unknown");

    const check = saver.check(context, true);
    assert.deepEqual(calls[2], {
      operation: "RECEIPT",
      input: {
        ticket_id: "42",
        operation_id: id,
        action: "CANCEL_IF_UNADMITTED",
      },
    });
    answers[2].resolve({ state: "APPLIED" });
    await check;
    assert.equal(saver.read().status, "idle");
    assert.equal(storage.values.size, 0);
    assert.equal(saved(), 1);
  });

test("after a reload the stored operation is checked, and a cancelled one was not saved", async () => {
  const storage = memory({ pending: OPERATION });
  const { answers, calls, context, saver, saved } = harness("FIELDS", {
    storage,
  });
  assert.equal(saver.read().status, "unknown");
  const check = saver.check(context, true);
  assert.equal(calls[0].input.operation_id, OPERATION);
  answers[0].resolve({ state: "NOT_APPLIED", terminal: true });
  await check;
  assert.equal(saver.read().status, "failed");
  assert.equal(storage.values.size, 0);
  assert.equal(saved(), 0);
});

test("without write access a check only looks and a missing receipt stays unknown", async () => {
  const { answers, calls, context, saver } = harness("TAGS", {
    storage: memory({ pending: OPERATION }),
  });
  const check = saver.check(context, false);
  assert.equal(calls[0].input.action, "LOOKUP");
  answers[0].resolve({ state: "UNKNOWN" });
  await check;
  assert.equal(saver.read().status, "unknown");
});

const detail = {
  id: "42",
  number: "10382",
  title: "Request status",
  customer: "Huda Nasser",
  customer_phone: "+15550100142",
  customer_email: null,
  updated_at: "2026-10-18T00:00:00.000000Z",
  state: "open",
  closed: false,
  team: "Support",
  team_id: "2",
  owner_team_id: "2",
  owner: "Maya Example",
  owner_id: "12",
  channel: "whatsapp",
  connection_name: "Main line",
  tags: ["VIP"],
  window_expires_at: "2026-10-18T02:00:00.000000Z",
  can_update: true,
  can_reply: true,
  teams: [{ id: "2", name: "Support" }],
  owners: [
    { id: "13", name: "Omar Example", available: false },
    { id: "14", name: "Sara Example", available: true },
  ],
  states: [
    { id: "2", name: "open", closed: false },
    { id: "4", name: "closed", closed: true },
  ],
};
let server, render;
before(async () => {
  server = await createServer({
    appType: "custom",
    cacheDir: "node_modules/.vite-details-test",
    configFile: false,
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, ws: false },
  });
  const [{ I18nProvider }, { ConversationDetails }] = await Promise.all([
    server.ssrLoadModule("/app/I18nProvider.tsx"),
    server.ssrLoadModule("/app/conversation/ConversationDetails.tsx"),
  ]);
  const nothing = () => {};
  render = (locale, props = {}, at = "2026-10-18T00:30:00Z") =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        {
          locale,
          messages: locale === "ar" ? arabicMessages : englishMessages,
          renderedAt: Date.parse(at),
        },
        React.createElement(ConversationDetails, {
          busy: false,
          canWrite: true,
          detail,
          execute: () => new Promise(nothing),
          onChanged: nothing,
          onClose: nothing,
          onOwnerChange: nothing,
          onStateChange: nothing,
          onTeamChange: nothing,
          ...props,
        }),
      ),
    );
});
after(() => server?.close());

test("owners who are away say so and an owner outside the team stays selected", () => {
  const english = render("en");
  assert.match(english, /<option value="13">Omar Example · Away<\/option>/u);
  assert.match(english, /<option value="14">Sara Example<\/option>/u);
  assert.match(
    english,
    /<option value="12" selected="">Maya Example<\/option>/u,
  );
  assert.match(english, /<option value="1">Nobody yet<\/option>/u);
  assert.match(
    render("ar"),
    /<option value="13">Omar Example · غير متاح<\/option>/u,
  );
  assert.match(
    render("en", { currentOwnerId: "14" }),
    /<option value="14">You<\/option>/u,
  );
});

test("a conversation without an owner reads Nobody yet", () => {
  const html = render("en", {
    detail: { ...detail, owner: null, owner_id: "1" },
  });
  assert.match(html, /<option value="1" selected="">Nobody yet<\/option>/u);
  assert.doesNotMatch(html, /Another person/u);
});

for (const [name, props] of [
  ["a read-only role", { canWrite: false }],
  ["a read-only case", { detail: { ...detail, can_update: false } }],
])
  test(`${name} sees plain text and no way to change it`, () => {
    for (const locale of ["en", "ar"]) {
      const messages = locale === "ar" ? arabicMessages : englishMessages;
      const html = render(locale, props);
      assert.doesNotMatch(html, /<(?:select|input)\b/u);
      for (const key of ["editTags", "closeCase", "reopen"])
        assert.ok(!html.includes(messages[`details.${key}`]), key);
      for (const text of ["Maya Example", "Support", "Main line", "VIP"])
        assert.ok(html.includes(text), text);
    }
  });

test("the reply window appears only when it closes soon", () => {
  const phrase = /Reply before/u;
  assert.match(render("en"), phrase);
  assert.doesNotMatch(render("en", {}, "2026-10-17T20:00:00Z"), phrase);
  assert.doesNotMatch(render("en", {}, "2026-10-18T02:00:01Z"), phrase);
  assert.doesNotMatch(
    render("en", { detail: { ...detail, window_expires_at: null } }),
    phrase,
  );
});

test("the case offers Close case while open and Reopen once closed", () => {
  assert.match(render("en"), />Close case</u);
  const closed = render("en", {
    detail: { ...detail, state: "closed", closed: true },
  });
  assert.match(closed, />Reopen</u);
  assert.doesNotMatch(closed, />Close case</u);
});
