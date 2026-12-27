import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import {
  expandSavedReply,
  fillSavedReply,
  matchSavedReply,
  orderSavedReplies,
  searchSavedReplies,
} from "../app/conversation/saved-replies.ts";
import {
  cleanVariable,
  createTemplateSender,
  templateLabel,
  templateParts,
  templateRecoveryKey,
} from "../app/conversation/template-send.ts";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";

const reply = (id, name, shortcut, body, extra = {}) => ({
  id,
  name,
  shortcut,
  body,
  language: null,
  team_ids: [],
  active: true,
  version: "1",
  ...extra,
});
const replies = [
  reply("1", "In progress", "progress", "Your request is in progress."),
  reply("2", "Checking", "/check", "Let me check, {customer}."),
  reply(
    "3",
    "طلب التفاصيل",
    "تفاصيل",
    "أهلًا {customer}، معك {agent}. رقم الحالة {case}.",
  ),
  reply("4", "New time", "", "We are free tomorrow."),
];
const values = { customer: "Huda", agent: "Maya", case: "10382" };

test("placeholders are filled once, in English and Arabic, and a missing value never reaches the customer", () => {
  assert.equal(fillSavedReply(replies[1].body, values), "Let me check, Huda.");
  assert.equal(
    fillSavedReply(replies[2].body, {
      customer: "هدى",
      agent: "مها",
      case: "١٠٣٨٢",
    }),
    "أهلًا هدى، معك مها. رقم الحالة ١٠٣٨٢.",
  );
  assert.equal(
    fillSavedReply("Hello {customer}, I am {agent}. {other}", {
      ...values,
      customer: "{agent} $& $1",
      agent: " ",
    }),
    "Hello {agent} $& $1, I am. {other}",
  );
  assert.equal(
    fillSavedReply("{customer}\n{case}", { ...values, customer: "" }),
    "\n10382",
  );
});

test("a shortcut is found at the end of the text only, in English and Arabic", () => {
  assert.deepEqual(
    matchSavedReply("/", replies).items.map(({ id }) => id),
    ["1", "2", "3", "4"],
  );
  assert.equal(matchSavedReply("/", replies).exact, null);
  assert.equal(matchSavedReply("/PROGRESS", replies).exact.id, "1");
  assert.equal(matchSavedReply("/check", replies).exact.id, "2");
  assert.equal(matchSavedReply("/تَفاصيل", replies).exact.id, "3");
  const partial = matchSavedReply("Hello /che", replies);
  assert.equal(partial.exact, null);
  assert.equal(partial.items[0].id, "2");
  assert.equal(
    expandSavedReply("Hello /che", partial, partial.items[0], values),
    "Hello Let me check, Huda.",
  );
  assert.deepEqual(matchSavedReply("/nothing-like-it", replies), {
    start: 0,
    items: [],
    exact: null,
  });
  for (const text of [
    "",
    "and/or",
    "5/10",
    "https://example.test/check",
    "/check now",
    "/check ",
  ])
    assert.equal(matchSavedReply(text, replies), null, text);
});

test("search prefers shortcuts, then names, then text, and accepts Arabic spelling variants", () => {
  assert.deepEqual(
    searchSavedReplies("check", replies).map(({ id }) => id),
    ["2"],
  );
  assert.deepEqual(
    searchSavedReplies("progress", replies).map(({ id }) => id),
    ["1"],
  );
  assert.deepEqual(
    searchSavedReplies("اهلا", replies).map(({ id }) => id),
    ["3"],
  );
  assert.deepEqual(
    searchSavedReplies("tomorrow", replies).map(({ id }) => id),
    ["4"],
  );
  assert.equal(searchSavedReplies("", replies).length, 4);
});

test("the reader's language comes first and inactive replies are left out", () => {
  const rows = [
    reply("e", "Alpha", "", "a", { language: "en" }),
    reply("n", "Beta", "", "b"),
    reply("a", "ألف", "", "c", { language: "ar" }),
    reply("x", "Off", "", "d", { language: "ar", active: false }),
  ];
  assert.deepEqual(
    orderSavedReplies(rows, "en").map(({ id }) => id),
    ["e", "n", "a"],
  );
  assert.deepEqual(
    orderSavedReplies(rows, "ar").map(({ id }) => id),
    ["a", "n", "e"],
  );
});

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
function harness(answers, { ids = [ID, OTHER], stored } = {}) {
  const items = new Map(
    stored ? [[templateRecoveryKey("scope", "7"), stored]] : [],
  );
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
  const calls = [];
  const execute = async (operation, input) => {
    calls.push({
      operation,
      input,
      stored: items.get(templateRecoveryKey("scope", "7")),
    });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const created = createTemplateSender({
    newId: () => ids.shift(),
    recoveryScope: "scope",
    storage: () => storage,
    ticketId: "7",
  });
  const sender = {
    pending: created.pending,
    send: (...input) => created.send(execute, ...input),
    check: (...input) => created.check(execute, ...input),
  };
  return { calls, items, sender };
}
const failure = (status) => Object.assign(new Error("failed"), { status });
const applied = {
  state: "APPLIED",
  ticket_id: "7",
  ticket_number: "10377",
  delivery_state: "QUEUED",
};
const refused = (reason) => ({
  state: "NOT_APPLIED",
  effect: "NONE",
  terminal: true,
  reason,
});

test("a sent template stores its id before the request leaves and clears it after the result", async () => {
  const { calls, items, sender } = harness([applied]);
  assert.deepEqual(await sender.send({ id: "t" }, ["Huda"]), { state: "SENT" });
  assert.deepEqual(calls, [
    {
      operation: "TICKET_TEMPLATE_SEND",
      input: {
        operation_id: ID,
        ticket_id: "7",
        template_id: "t",
        variables: ["Huda"],
      },
      stored: ID,
    },
  ]);
  assert.equal(items.size, 0);
});

test("every final refusal and an existing case are reported and leave nothing behind", async () => {
  for (const reason of [
    "NUMBER_UNAVAILABLE",
    "CONTACT_UNAVAILABLE",
    "CONVERSATION_EXISTS",
    "TEMPLATE_CHANGED",
    "PAYMENT_RESPONSIBILITY_REQUIRED",
    "ACCOUNT_RETIRED",
    "WINDOW_NOT_CLOSED",
    "REFUSED",
    "UNAVAILABLE",
    "NOT_ADMITTED",
    "CANCELLED",
  ]) {
    const { items, sender } = harness([refused(reason)]);
    assert.deepEqual(await sender.send({ id: "t" }, []), {
      state: "NOT_SENT",
      reason,
    });
    assert.equal(items.size, 0);
  }
  const { items, sender } = harness([
    { state: "EXISTING", ticket_id: "9", ticket_number: "10390" },
  ]);
  assert.deepEqual(await sender.send({ id: "t" }, []), {
    state: "EXISTING",
    number: "10390",
  });
  assert.equal(items.size, 0);
});

test("an unknown result keeps the id: a new send is refused and only the receipt ends it", async () => {
  for (const first of [
    { state: "UNKNOWN" },
    failure(undefined),
    failure(503),
    failure(403),
    failure(409),
    { state: "NOT_APPLIED", terminal: false },
    { state: "SOMETHING_NEW" },
  ]) {
    const { calls, items, sender } = harness([
      first,
      { state: "UNKNOWN" },
      failure(502),
      applied,
    ]);
    assert.deepEqual(await sender.send({ id: "t" }, []), { state: "UNKNOWN" });
    assert.deepEqual(await sender.send({ id: "t" }, []), { state: "UNKNOWN" });
    assert.equal(calls.length, 1, "the second send never leaves");
    assert.deepEqual([...items.values()], [ID]);
    assert.deepEqual(await sender.check(), { state: "UNKNOWN" });
    assert.deepEqual(await sender.check(), { state: "UNKNOWN" });
    assert.deepEqual([...items.values()], [ID]);
    assert.deepEqual(await sender.check(), { state: "SENT" });
    assert.equal(items.size, 0);
    for (const call of calls.slice(1))
      assert.deepEqual(
        [call.operation, call.input],
        [
          "TICKET_TEMPLATE_RECEIPT",
          { operation_id: ID, ticket_id: "7", action: "LOOKUP" },
        ],
      );
  }
});

test("a reload finds the stored id, and cancelling asks the server to close it", async () => {
  const { calls, items, sender } = harness([refused("CANCELLED")], {
    stored: OTHER,
  });
  assert.equal(sender.pending(), OTHER);
  assert.deepEqual(await sender.check("CANCEL_IF_UNADMITTED"), {
    state: "NOT_SENT",
    reason: "CANCELLED",
  });
  assert.deepEqual(calls[0].input, {
    operation_id: OTHER,
    ticket_id: "7",
    action: "CANCEL_IF_UNADMITTED",
  });
  assert.equal(items.size, 0);
});

test("a rejected request counts as not sent only after its receipt proves it", async () => {
  const proven = harness([failure(400), refused("CANCELLED")]);
  assert.deepEqual(await proven.sender.send({ id: "t" }, []), {
    state: "NOT_SENT",
    reason: "REFUSED",
  });
  assert.equal(proven.calls[1].input.action, "CANCEL_IF_UNADMITTED");
  assert.equal(proven.items.size, 0);
  const sent = harness([failure(400), applied]);
  assert.deepEqual(await sent.sender.send({ id: "t" }, []), { state: "SENT" });
  const open = harness([failure(404), failure(404)]);
  assert.deepEqual(await open.sender.send({ id: "t" }, []), {
    state: "UNKNOWN",
  });
  assert.deepEqual([...open.items.values()], [ID]);
});

test("two clicks send once, and blocked or damaged storage sends nothing", async () => {
  const double = harness([applied]);
  assert.deepEqual(
    await Promise.all([
      double.sender.send({ id: "t" }, []),
      double.sender.send({ id: "t" }, []),
    ]),
    [{ state: "SENT" }, { state: "BUSY" }],
  );
  assert.equal(double.calls.length, 1);
  const damaged = harness([applied], { stored: "{" });
  assert.throws(() => damaged.sender.pending());
  assert.deepEqual(await damaged.sender.send({ id: "t" }, []), {
    state: "STORAGE",
  });
  assert.equal(damaged.calls.length, 0);
  const blocked = createTemplateSender({
    recoveryScope: "scope",
    storage: () => {
      throw new Error("blocked");
    },
    ticketId: "7",
  });
  assert.deepEqual(
    await blocked.send(
      () => assert.fail("nothing may be sent"),
      { id: "t" },
      [],
    ),
    { state: "STORAGE" },
  );
});

test("template text, values and names are prepared for the preview and the server limits", () => {
  assert.deepEqual(templateParts("أهلًا {{1}}، موعدك {{2}}."), [
    { text: "أهلًا " },
    { variable: 1 },
    { text: "، موعدك " },
    { variable: 2 },
    { text: "." },
  ]);
  assert.deepEqual(templateParts("Hello"), [{ text: "Hello" }]);
  assert.equal(cleanVariable("  10\n AM\u200f\u0007 "), "10 AM");
  assert.equal(cleanVariable(" \u200f "), "");
  assert.equal(templateLabel("appointment_reminder"), "Appointment reminder");
});

test("a read-only person sees only why, in English and Arabic", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  t.after(() => server.close());
  const [{ TemplateReply }, { I18nProvider }] = await Promise.all(
    ["/app/conversation/TemplateReply.tsx", "/app/I18nProvider.tsx"].map(
      (path) => server.ssrLoadModule(path),
    ),
  );
  const markup = (locale, messages, canWrite) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale, messages, renderedAt: 0 },
        createElement(TemplateReply, {
          canWrite,
          execute: () => assert.fail("rendering asks nothing"),
          onSent: () => assert.fail("nothing was sent"),
          recoveryScope: "scope",
          ticketId: "7",
        }),
      ),
    );
  for (const [locale, messages] of [
    ["en", englishMessages],
    ["ar", arabicMessages],
  ]) {
    const readOnly = markup(locale, messages, false);
    assert.ok(readOnly.includes(messages["quickReplies.template.reason"]));
    assert.ok(!readOnly.includes(messages["quickReplies.template.title"]));
    assert.doesNotMatch(readOnly, /<(?:button|input|form|h3)/u);
    const writer = markup(locale, messages, true);
    assert.ok(writer.includes(messages["quickReplies.template.title"]));
    assert.ok(writer.includes(messages["quickReplies.template.loading"]));
  }
});
