import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkConversationStart,
  customerPhone,
  plainText,
  readPending,
  sendConversationStart,
  startStorageKey,
  templateParts,
} from "../lib/start-conversation.ts";
import { arabicNewConversationMessages } from "../lib/i18n/messages/ar/new-conversation.ts";
import { englishNewConversationMessages } from "../lib/i18n/messages/en/new-conversation.ts";

const key = startStorageKey("synthetic");
const input = {
  operation_id: "11111111-1111-4111-8111-111111111111",
  connection_id: "22222222-2222-4222-8222-222222222222",
  to: "+966550100142",
  template_id: "1.a",
  variables: ["Synthetic"],
  team_id: "2",
};
const memory = () => {
  const values = new Map<string, string>();
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => void values.set(name, value),
    removeItem: (name: string) => void values.delete(name),
  };
};
type Answer = unknown | (() => unknown);
const server = (...answers: Answer[]) => {
  const calls: { operation: string; input: Record<string, unknown> }[] = [];
  const execute = async <T>(
    operation: string,
    body: Record<string, unknown>,
  ): Promise<T> => {
    calls.push({ operation, input: body });
    const answer = answers[calls.length - 1];
    return (typeof answer === "function" ? answer() : answer) as T;
  };
  return { calls, execute };
};
const fail = (status?: number) => () => {
  throw Object.assign(new Error("Synthetic"), { status });
};
const refusal = (reason: string) => ({
  state: "NOT_APPLIED",
  effect: "NONE",
  terminal: true,
  reason,
});

test("a final answer removes the kept reference", async () => {
  for (const answer of [
    { state: "APPLIED", ticket_id: "1", ticket_number: "1042" },
    { state: "EXISTING", ticket_id: "1", ticket_number: "1042" },
    refusal("TEMPLATE_CHANGED"),
  ]) {
    const store = memory(),
      { calls, execute } = server(answer);
    assert.deepEqual(
      await sendConversationStart({ execute, input, key, store: () => store }),
      answer,
    );
    assert.deepEqual(calls, [{ operation: "CONVERSATION_START", input }]);
    assert.equal(store.getItem(key), null);
  }
});

test("an unconfirmed send keeps only its reference and never sends again", async () => {
  for (const answer of [
    fail(),
    fail(403),
    fail(409),
    fail(503),
    { state: "UNKNOWN" },
    { state: "APPLIED" },
    { state: "NOT_APPLIED", reason: "REFUSED" },
    null,
  ]) {
    const store = memory(),
      { calls, execute } = server(answer);
    const send = (operation_id: string) =>
      sendConversationStart({
        execute,
        input: { ...input, operation_id },
        key,
        store: () => store,
      });
    assert.deepEqual(await send(input.operation_id), { state: "UNKNOWN" });
    assert.equal(
      store.getItem(key),
      JSON.stringify({ operation_id: input.operation_id }),
      "no phone number, name or text is stored",
    );
    assert.deepEqual(await send("33333333-3333-4333-8333-333333333333"), {
      state: "UNKNOWN",
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(
      readPending(() => store, key),
      { operation_id: input.operation_id },
    );
  }
});

test("nothing is sent when the reference cannot be kept or read", async () => {
  const { calls, execute } = server();
  const full = {
    ...memory(),
    setItem: () => {
      throw new Error("Quota");
    },
  };
  assert.deepEqual(
    await sendConversationStart({ execute, input, key, store: () => full }),
    { state: "NO_STORAGE" },
  );
  const damaged = memory();
  damaged.setItem(key, "{");
  assert.equal(
    readPending(() => damaged, key),
    "UNREADABLE",
  );
  assert.deepEqual(
    await sendConversationStart({ execute, input, key, store: () => damaged }),
    { state: "UNKNOWN" },
  );
  assert.equal(calls.length, 0);
});

test("a request the server refused as invalid was not sent", async () => {
  const store = memory(),
    { execute } = server(fail(400));
  assert.deepEqual(
    await sendConversationStart({ execute, input, key, store: () => store }),
    { state: "INVALID" },
  );
  assert.equal(store.getItem(key), null);
});

test("an answer after the person or workspace changed keeps the reference", async () => {
  const store = memory(),
    { execute } = server({ state: "APPLIED", ticket_number: "1042" });
  assert.deepEqual(
    await sendConversationStart({
      execute,
      input,
      key,
      store: () => store,
      current: () => false,
    }),
    { state: "UNKNOWN" },
  );
  assert.notEqual(store.getItem(key), null);
});

test("checking asks only for the receipt of the same operation", async () => {
  const store = memory();
  store.setItem(key, JSON.stringify({ operation_id: input.operation_id }));
  const { calls, execute } = server(
    fail(503),
    { state: "UNKNOWN" },
    refusal("CANCELLED"),
  );
  const check = (action: "LOOKUP" | "CANCEL_IF_UNADMITTED") =>
    checkConversationStart({
      action,
      execute,
      key,
      pending: { operation_id: input.operation_id },
      store: () => store,
    });
  assert.deepEqual(await check("LOOKUP"), { state: "UNKNOWN" });
  assert.deepEqual(await check("LOOKUP"), { state: "UNKNOWN" });
  assert.notEqual(store.getItem(key), null);
  assert.deepEqual(await check("CANCEL_IF_UNADMITTED"), refusal("CANCELLED"));
  assert.equal(store.getItem(key), null);
  assert.deepEqual(
    calls.map((call) => [call.operation, call.input]),
    ["LOOKUP", "LOOKUP", "CANCEL_IF_UNADMITTED"].map((action) => [
      "CONVERSATION_START_RECEIPT",
      { operation_id: input.operation_id, action },
    ]),
  );
});

test("phone numbers and template values follow the server rules", () => {
  for (const value of [
    "+966 55 010 0142",
    "00966-55-010-0142",
    "\u202a+966 (55) 010 0142\u202c",
    "+٩٦٦ ٥٥ ٠١٠ ٠١٤٢",
  ])
    assert.equal(customerPhone(value), "+966550100142", value);
  for (const value of [
    "",
    "0550100142",
    "966550100142",
    "+0123456789",
    "+1234",
  ])
    assert.equal(customerPhone(value), null, value);
  assert.equal(plainText("  Two\nlines\u200f "), "Two lines");
  assert.deepEqual(templateParts("Hello {{1}}, {{2}}."), [
    { text: "Hello " },
    { variable: 0 },
    { text: ", " },
    { variable: 1 },
    { text: "." },
  ]);
});

test("every refusal has its own plain sentence in both languages", () => {
  const reasons = [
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
  ];
  for (const messages of [
    englishNewConversationMessages,
    arabicNewConversationMessages,
  ] as Record<string, string>[]) {
    const texts = reasons.map(
      (reason) => messages[`newConversation.refused.${reason}`],
    );
    assert.ok(texts.every(Boolean));
    assert.equal(new Set(texts).size, reasons.length);
  }
});
