import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createAvailability,
  type AvailabilityView,
} from "../app/availability.ts";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";

type Call = { operation: string; input: Record<string, unknown> };
type Answer = object | Error;

function person(answers: Answer[]) {
  const calls: Call[] = [];
  const views: AvailabilityView[] = [];
  let ids = 0;
  const control = createAvailability(
    async <T>(operation: string, input: Record<string, unknown>) => {
      calls.push({ operation, input });
      const answer = answers.shift();
      if (!answer || answer instanceof Error)
        throw answer ?? new Error("no answer");
      return answer as T;
    },
    (view) => views.push(view),
    () => `operation-${(ids += 1)}`,
  );
  return { calls, control, views, last: () => views.at(-1) };
}
const failure = (status: number, code?: string) =>
  Object.assign(new Error("failed"), { status, code });
const shown = (
  available: boolean | null,
  problem: AvailabilityView["problem"] = null,
  saving = false,
) => ({ available, saving, problem });
const on = { available: true, since: null };
const off = { available: false, since: "2026-12-24T09:00:00Z" };

test("the switch stays hidden when availability cannot be read", async () => {
  for (const answer of [
    failure(400),
    failure(403),
    failure(404),
    failure(503),
    new Error("offline"),
    {},
  ]) {
    const { calls, control, views } = person([answer]);
    await control.load();
    await control.toggle();
    assert.ok(views.every((view) => view.available === null));
    assert.deepEqual(
      calls.map((call) => call.operation),
      ["AVAILABILITY_SHOW"],
    );
  }
});

test("a change shows at once and then follows the server", async () => {
  const { calls, control, views } = person([on, { state: "APPLIED", ...off }]);
  await control.load();
  await control.toggle();
  assert.deepEqual(views, [
    shown(true),
    shown(false, null, true),
    shown(false),
  ]);
  assert.deepEqual(calls[1], {
    operation: "AVAILABILITY_SAVE",
    input: { operation_id: "operation-1", available: false },
  });
});

test("a refused change is taken back and the next try is a new operation", async () => {
  const { calls, control, last } = person([on, failure(403), off]);
  await control.load();
  await control.toggle();
  assert.deepEqual(last(), shown(true, "failed"));
  await control.checkAgain();
  assert.equal(calls.length, 2, "nothing is left to check");
  await control.toggle();
  assert.equal(calls[2]!.input.operation_id, "operation-2");
  assert.deepEqual(last(), shown(false));
});

test("a lost answer is taken back and settled only by the same operation", async () => {
  for (const lost of [
    new Error("network"),
    failure(503),
    failure(408),
    failure(409, "WORKSPACE_OUTCOME_UNKNOWN"),
    {},
  ]) {
    const { calls, control, last } = person([on, lost, failure(503), off]);
    await control.load();
    await control.toggle();
    assert.deepEqual(last(), shown(true, "unknown"));
    await control.toggle();
    assert.equal(calls.length, 2, "no second change while the first is open");
    await control.checkAgain();
    assert.deepEqual(last(), shown(true, "unknown"));
    await control.checkAgain();
    assert.deepEqual(calls[2], calls[1]);
    assert.deepEqual(calls[3], calls[1]);
    assert.deepEqual(last(), shown(false));
  }
});

test("a closed panel publishes nothing, and one change runs at a time", async () => {
  const closed = person([on]);
  const loading = closed.control.load();
  closed.control.stop();
  await loading;
  assert.deepEqual(closed.views, []);

  const { calls, control } = person([on, off]);
  await control.load();
  await Promise.all([control.toggle(), control.toggle()]);
  assert.equal(calls.length, 2);
});

test("the account panel gates availability and names its controls in both languages", async () => {
  const source = (
    await Promise.all(
      ["AccountPanel.tsx", "AccountSecurity.tsx", "AvailabilityRow.tsx"].map(
        (name) => readFile(new URL(`../app/${name}`, import.meta.url), "utf8"),
      ),
    )
  ).join("\n");
  assert.match(source, /props\.availability \? \(\s*<AvailabilityRow/u);
  assert.match(source, /if \(view\.available === null\) return null;/u);
  assert.match(source, /role="switch"/u);
  assert.match(source, /aria-checked=\{view\.available\}/u);
  assert.match(source, /aria-pressed=\{option === theme\}/u);
  assert.match(source, /loading=\{props\.signingOut\}/u);
  const keys = Object.keys(englishMessages).filter((key) =>
    key.startsWith("account."),
  ) as (keyof typeof englishMessages)[];
  assert.ok(keys.length >= 9);
  for (const key of keys) {
    // The appearance choices are listed by name and build their message key.
    const used =
      source.includes(`"${key}"`) ||
      new RegExp(
        `\\[[^\\]]*"${key.replace("account.", "")}"[^\\]]*\\] as const\\)\\.map`,
        "u",
      ).test(source);
    assert.ok(used, `${key} is used`);
    assert.notEqual(englishMessages[key], arabicMessages[key]);
  }
});
