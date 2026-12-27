import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { caseHistory } from "../app/cases/case-history.ts";
import {
  assignConversation,
  assignmentStorageKey,
  readPendingAssignment,
  settleAssignment,
} from "../lib/conversation-assignment.ts";

const OPERATION = "11111111-1111-4111-8111-111111111111";
const VERSION = "2026-12-24T10:00:00.000000Z";
const key = assignmentStorageKey("workspace:person");
const detail = { id: "42", updated_at: VERSION };
const pending = { ticket_id: "42", operation_id: OPERATION };
const failure = (status) =>
  Object.assign(new Error("failed"), status ? { status } : {});

function memory() {
  const values = new Map();
  return {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, value),
    removeItem: (name) => values.delete(name),
  };
}

/** Answers each operation in turn; an Error answer rejects. */
function server(answers) {
  const calls = [];
  return {
    calls,
    execute: async (operation, input) => {
      calls.push([operation, input]);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer() : answer;
    },
  };
}
const assign = (execute, storage, target = { owner_id: "7" }) =>
  assignConversation({
    detail,
    execute,
    key,
    operationId: OPERATION,
    storage,
    target,
  });

test("an assignment keeps its operation id before sending and names the version it was based on", async () => {
  const storage = memory();
  const { calls, execute } = server([
    () => {
      assert.deepEqual(readPendingAssignment(storage, key), pending);
      return { state: "APPLIED" };
    },
  ]);
  assert.equal(await assign(execute, storage), "APPLIED");
  assert.deepEqual(calls, [
    ["UPDATE", { ...pending, expected_updated_at: VERSION, owner_id: "7" }],
  ]);
  assert.equal(readPendingAssignment(storage, key), null);
});

test("a team choice sends the team only", async () => {
  const { calls, execute } = server([{ state: "APPLIED" }]);
  assert.equal(await assign(execute, memory(), { group_id: "4" }), "APPLIED");
  assert.deepEqual(calls[0][1], {
    ...pending,
    expected_updated_at: VERSION,
    group_id: "4",
  });
});

test("a conflict is reported only after the server confirms that nothing was assigned", async () => {
  const storage = memory();
  const { calls, execute } = server([
    failure(409),
    { state: "NOT_APPLIED", terminal: true },
  ]);
  assert.equal(await assign(execute, storage), "CONFLICT");
  assert.deepEqual(calls[1], [
    "RECEIPT",
    { ...pending, action: "CANCEL_IF_UNADMITTED" },
  ]);
  assert.equal(readPendingAssignment(storage, key), null);
});

test("a conflict whose receipt says it was applied is not offered again", async () => {
  const storage = memory();
  const { execute } = server([failure(409), { state: "APPLIED" }]);
  assert.equal(await assign(execute, storage), "APPLIED");
  assert.equal(readPendingAssignment(storage, key), null);
});

test("a refused choice is separate from a conflict", async () => {
  const { execute } = server([
    failure(400),
    { state: "NOT_APPLIED", terminal: true },
  ]);
  assert.equal(await assign(execute, memory()), "REFUSED");
});

test("an unknown result keeps the operation id and never repeats the write", async () => {
  const cases = [
    [failure()],
    [failure(500)],
    [failure(503)],
    [{ state: "UNKNOWN" }],
    [failure(409), failure(503)],
    [failure(409), { state: "NOT_APPLIED" }],
  ];
  for (const answers of cases) {
    const storage = memory();
    const { calls, execute } = server(answers);
    assert.equal(await assign(execute, storage), "UNKNOWN");
    assert.equal(calls.filter(([name]) => name === "UPDATE").length, 1);
    assert.deepEqual(readPendingAssignment(storage, key), pending);
  }
});

test("lost access is reported as denied and stays recoverable", async () => {
  for (const status of [401, 403]) {
    const storage = memory();
    const { calls, execute } = server([failure(status)]);
    assert.equal(await assign(execute, storage), "DENIED");
    assert.equal(calls.length, 1);
    assert.deepEqual(readPendingAssignment(storage, key), pending);
  }
});

test("checking an unconfirmed assignment settles it only on a final receipt", async () => {
  for (const [receipt, outcome, kept] of [
    [{ state: "APPLIED" }, "APPLIED", false],
    [{ state: "NOT_APPLIED", terminal: true }, "NOT_APPLIED", false],
    [{ state: "NOT_APPLIED" }, "UNKNOWN", true],
    [{ state: "UNKNOWN" }, "UNKNOWN", true],
    [failure(503), "UNKNOWN", true],
    [failure(403), "DENIED", true],
  ]) {
    const storage = memory();
    storage.setItem(key, JSON.stringify({ ...pending, kind: "UPDATE" }));
    const { calls, execute } = server([receipt]);
    assert.equal(
      await settleAssignment({ execute, key, storage }, pending, "LOOKUP"),
      outcome,
    );
    assert.deepEqual(calls, [["RECEIPT", { ...pending, action: "LOOKUP" }]]);
    assert.equal(readPendingAssignment(storage, key) !== null, kept);
  }
});

test("nothing is sent when recovery ids cannot be kept, and damaged ids block the list", async () => {
  const { calls, execute } = server([]);
  const storage = {
    ...memory(),
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(await assign(execute, storage), "STORAGE_UNAVAILABLE");
  assert.deepEqual(calls, []);
  assert.throws(() =>
    readPendingAssignment({ ...memory(), getItem: () => "{}" }, key),
  );
  assert.notEqual(assignmentStorageKey("a"), assignmentStorageKey("b"));
});

test("the work list needs the role, the operations and a recovery scope, and blocks while a result is open", async () => {
  const read = (path) =>
    readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const [cases, list, dialog] = await Promise.all(
    [
      "app/CaseLifecycle.tsx",
      "app/cases/AssignList.tsx",
      "app/cases/AssignDialog.tsx",
    ].map(read),
  );
  assert.match(
    cases,
    /const assignable = Boolean\(canAssign && execute && recoveryScope\);/u,
  );
  assert.match(cases, /canAssign = false/u);
  assert.match(
    cases,
    /requestedFilter === "unassigned" && !assignable \? "all" : requestedFilter/u,
  );
  assert.match(
    cases,
    /const assigning = assignable && state === "UNASSIGNED";/u,
  );
  assert.match(list, /view: "waiting",\s*unassigned: true,/u);
  assert.match(
    list,
    /const blocked = busy \|\| Boolean\(pending\) \|\| storage !== "ready";/u,
  );
  assert.match(list, /disabled=\{blocked\}/u);
  assert.match(
    list,
    /if \(inFlight\.current \|\| pending \|\| storage !== "ready"\) return "UNKNOWN";/u,
  );
  assert.match(dialog, /detail\?\.can_update \? \(/u);
});

test("case history tells the whole chain in order and marks cases that are not loaded", () => {
  const row = (id, extra) => ({
    id,
    normalized_reference: "7788990011",
    zammad_ticket_id: id,
    zammad_ticket_number: id,
    state: "OPEN",
    ...extra,
  });
  const first = row("1", {
    state: "DETACHED",
    created_at: "2026-12-01T00:00:00Z",
    detached_at: "2026-12-02T00:00:00Z",
    replaced_by_correlation_id: "2",
  });
  const second = row("2", {
    state: "RESOLVED",
    created_at: "2026-12-03T00:00:00Z",
    zammad_state_observed_at: "2026-12-04T00:00:00Z",
    predecessor_correlation_id: "1",
  });
  const expected = [
    ["opened", "1", "2026-12-01T00:00:00Z"],
    ["ended", "1", "2026-12-02T00:00:00Z"],
    ["opened", "2", "2026-12-03T00:00:00Z"],
    ["closed", "2", "2026-12-04T00:00:00Z"],
  ];
  const told = (events) =>
    events.map(({ at, kind, ticket }) => [kind, ticket, at]);
  assert.deepEqual(told(caseHistory(first, [second, first])), expected);
  assert.deepEqual(told(caseHistory(second, [second, first])), expected);
  assert.deepEqual(
    caseHistory(second, [second]).map(({ kind }) => kind),
    ["earlier", "opened", "closed"],
  );
  assert.deepEqual(
    caseHistory(first, [first]).map(({ kind }) => kind),
    ["opened", "ended", "later"],
  );
  const loop = row("3", { predecessor_correlation_id: "3" });
  assert.equal(caseHistory(loop, [loop]).length, 1);
});
