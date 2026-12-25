import assert from "node:assert/strict";
import test from "node:test";
import { formatTimeZone } from "../lib/i18n/format.ts";
import type { HoursDays, HoursRow } from "../lib/hours-contract.ts";
import {
  draftFromRow,
  formatClock,
  formatDay,
  hoursInput,
  hoursProblems,
  openState,
  rangeProblem,
  readKeptDraft,
  splitOvernight,
  timeChoices,
} from "../app/settings/hours-form.ts";
import {
  createSetupRecords,
  listAll,
  parseSetupIntent,
  type SetupArea,
} from "../app/settings/setup-records.ts";
import {
  formatMinutes,
  readKeptTarget,
  targetInput,
  targetProblems,
  timeDraft,
  typedMinutes,
  type TargetDraft,
} from "../app/settings/target-form.ts";

const week = (change: Partial<HoursDays> = {}): HoursDays => ({
  sun: { active: true, ranges: [["08:00", "17:00"]] },
  mon: { active: true, ranges: [["08:00", "17:00"]] },
  tue: { active: true, ranges: [["08:00", "17:00"]] },
  wed: { active: true, ranges: [["08:00", "17:00"]] },
  thu: { active: true, ranges: [["08:00", "15:00"]] },
  fri: { active: false, ranges: [] },
  sat: { active: false, ranges: [] },
  ...change,
});
const row: HoursRow = {
  id: "4",
  name: "Main office",
  timezone: "Asia/Riyadh",
  default: false,
  days: week(),
  holidays: [{ date: "2027-02-22", name: "Founding Day" }],
  used_by: 0,
  editable: true,
  version: "v1",
};

test("time ranges must end after they start and may touch but not overlap", () => {
  assert.equal(
    rangeProblem([
      ["08:00", "12:00"],
      ["12:00", "17:00"],
    ]),
    null,
  );
  assert.deepEqual(
    rangeProblem([
      ["08:00", "12:00"],
      ["11:45", "17:00"],
    ]),
    {
      index: 1,
      problem: "overlap",
    },
  );
  assert.deepEqual(
    rangeProblem([
      ["13:00", "17:00"],
      ["08:00", "20:00"],
    ]),
    {
      index: 1,
      problem: "overlap",
    },
  );
  assert.deepEqual(rangeProblem([["22:00", "06:00"]]), {
    index: 0,
    problem: "overnight",
  });
  assert.deepEqual(rangeProblem([["08:00", "08:00"]]), {
    index: 0,
    problem: "empty",
  });
});

test("a night shift is split at midnight, as the contract stores it", () => {
  const night = week({ sat: { active: true, ranges: [["22:00", "06:00"]] } });
  const split = splitOvernight(night, "sat", 0);
  assert.deepEqual(split.sat.ranges, [["22:00", "23:59"]]);
  // Saturday continues on Sunday, before the hours that day already has.
  assert.deepEqual(split.sun.ranges, [
    ["00:00", "06:00"],
    ["08:00", "17:00"],
  ]);
  assert.equal(rangeProblem(split.sun.ranges), null);
  // The times of a closed day were not in use and do not come back.
  const closed = splitOvernight(
    week({
      thu: { active: true, ranges: [["20:00", "02:00"]] },
      fri: { active: false, ranges: [["01:00", "05:00"]] },
    }),
    "thu",
    0,
  );
  assert.deepEqual(closed.fri, { active: true, ranges: [["00:00", "02:00"]] });
  assert.equal(splitOvernight(night, "sun", 0), night);
});

test("hours need a free name, one open day and valid times on open days only", () => {
  const draft = draftFromRow(row);
  assert.equal(hoursProblems(draft, ["Night"]), null);
  assert.equal(hoursProblems({ ...draft, name: " " }, [])?.name, "required");
  assert.equal(
    hoursProblems({ ...draft, name: " night " }, ["Night"])?.name,
    "taken",
  );
  const closed = Object.fromEntries(
    Object.entries(draft.days).map(([day, value]) => [
      day,
      { ...value, active: false },
    ]),
  ) as HoursDays;
  assert.equal(hoursProblems({ ...draft, days: closed }, [])?.week, "closed");
  const broken = {
    ...draft,
    days: week({
      mon: { active: true, ranges: [["17:00", "08:00"]] },
      fri: { active: false, ranges: [["17:00", "08:00"]] },
    }),
  };
  assert.deepEqual(hoursProblems(broken, [])?.days, {
    mon: { index: 0, problem: "overnight" },
  });
  const input = hoursInput(broken);
  assert.deepEqual(input.days.fri, { active: false, ranges: [] });
  // The current default is never sent as false.
  assert.equal("default" in input, false);
  assert.equal(hoursInput({ ...draft, makeDefault: true }).default, true);
});

test("open now and the next opening follow the zone of the hours and its days off", () => {
  const at = (iso: string, change: Partial<HoursRow> = {}) =>
    openState({ ...row, ...change }, Date.parse(iso));
  // Sunday 2027-02-14 08:30 in Riyadh is 05:30 UTC.
  assert.deepEqual(at("2027-02-14T05:30:00Z"), { state: "open" });
  assert.deepEqual(at("2027-02-14T04:30:00Z"), {
    state: "opens",
    date: "2027-02-14",
    inDays: 0,
    time: "08:00",
  });
  // Thursday after closing: Friday and Saturday are closed.
  assert.deepEqual(at("2027-02-18T12:00:00Z"), {
    state: "opens",
    date: "2027-02-21",
    inDays: 3,
    time: "08:00",
  });
  // Monday 22 February is a day off.
  assert.deepEqual(at("2027-02-22T06:00:00Z"), {
    state: "opens",
    date: "2027-02-23",
    inDays: 1,
    time: "08:00",
  });
  const always = Object.fromEntries(
    Object.keys(row.days).map((day) => [
      day,
      { active: true, ranges: [["00:00", "23:59"]] },
    ]),
  ) as HoursDays;
  assert.deepEqual(at("2027-02-14T20:59:30Z", { days: always }), {
    state: "open",
  });
  assert.deepEqual(at("2027-02-14T05:30:00Z", { timezone: "Not/AZone" }), {
    state: "closed",
  });
});

test("times, days, zones and targets read in English and Arabic", () => {
  assert.match(formatClock("08:00", "en"), /^8:00\sAM$/iu);
  assert.match(formatClock("17:00", "ar"), /^٥:٠٠\sم$/u);
  assert.match(formatClock("23:59", "en"), /^12:00\sAM$/iu);
  assert.equal(formatDay("sun", "en"), "Sunday");
  assert.equal(formatDay("fri", "ar"), "الجمعة");
  assert.equal(formatTimeZone("Asia/Riyadh", "en"), "Saudi Arabia Time");
  assert.match(formatTimeZone("Asia/Riyadh", "ar"), /السعودية/u);
  assert.equal(formatMinutes(90, "en"), "1 hour and 30 minutes");
  // Targets count open hours, so a day is written as hours.
  assert.equal(formatMinutes(1_440, "en"), "24 hours");
  assert.match(formatMinutes(30, "ar"), /٣٠ دقيقة/u);
});

test("time choices keep a stored time between the steps and offer midnight as an end only", () => {
  assert.equal(timeChoices("08:10", false).includes("08:10"), true);
  assert.equal(timeChoices("08:00", false).includes("23:59"), false);
  const ends = timeChoices("17:00", true);
  assert.equal(ends.includes("00:00"), false);
  assert.equal(ends.at(-1), "23:59");
});

const target: TargetDraft = {
  name: "VIP",
  hours_id: "4",
  first_reply_minutes: timeDraft(10),
  update_minutes: timeDraft(null),
  close_minutes: { choice: "other", amount: "٤", unit: "hours" },
  everyone: false,
  team_ids: ["2"],
};

test("a target needs a time, hours and teams, and typed times are whole numbers in range", () => {
  assert.equal(targetProblems(target, []), null);
  assert.deepEqual(targetInput(target), {
    name: "VIP",
    hours_id: "4",
    first_reply_minutes: 10,
    update_minutes: null,
    close_minutes: 240,
    team_ids: ["2"],
  });
  assert.deepEqual(targetInput({ ...target, everyone: true }).team_ids, []);
  for (const text of ["", "0", "-5", "1.5", "8761h", "ten"])
    assert.equal(Number.isNaN(typedMinutes(text, "hours")), true, text);
  assert.equal(typedMinutes("8760", "hours"), 525_600);
  assert.equal(Number.isNaN(typedMinutes("8761", "hours")), true);
  const problems = targetProblems(
    {
      ...target,
      name: "vip",
      hours_id: "",
      first_reply_minutes: timeDraft(null),
      close_minutes: timeDraft(null),
      team_ids: [],
    },
    ["VIP"],
  );
  assert.deepEqual(problems, {
    name: "taken",
    times: [],
    noTime: true,
    hours: true,
    teams: true,
  });
});

test("a form kept over a sign-in is read back only when it is complete", () => {
  const kept = { id: "4", version: "v1", draft: draftFromRow(row) };
  assert.deepEqual(readKeptDraft(JSON.parse(JSON.stringify(kept))), {
    id: "4",
    version: "v1",
    value: kept.draft,
  });
  for (const bad of [
    null,
    [],
    { ...kept, version: null },
    { ...kept, draft: { ...kept.draft, days: {} } },
    { ...kept, draft: { ...kept.draft, holidays: [{ date: "soon" }] } },
  ])
    assert.equal(readKeptDraft(bad), null);
  const keptTarget = { id: null, version: null, draft: target };
  assert.deepEqual(readKeptTarget(keptTarget), keptTarget);
  assert.equal(
    readKeptTarget({ ...keptTarget, draft: { ...target, team_ids: [4] } }),
    null,
  );
});

const area: SetupArea = {
  name: "hours",
  list: "HOURS_LIST",
  create: "HOURS_CREATE",
  save: "HOURS_SAVE",
  remove: "HOURS_DELETE",
  idKey: "hours_id",
};
const KEY = "wasalx:setup-operation:hours:scope";
type Call = { operation: string; input: Record<string, unknown> };
const reject = (status?: number, code?: string) =>
  Object.assign(new Error("refused"), { status, code });

async function screen(
  answers: Record<string, (input: Record<string, unknown>) => unknown>,
  stored: Record<string, string> = {},
) {
  const calls: Call[] = [];
  const store = new Map(Object.entries(stored));
  let version = 1;
  const records = createSetupRecords<HoursRow>(area, "scope", {
    execute: async <T>(operation: string, input: Record<string, unknown>) => {
      calls.push({ operation, input });
      if (answers[operation]) return answers[operation](input) as T;
      assert.equal(operation, "HOURS_LIST");
      return {
        items: [{ ...row, version: `v${version++}` }],
        next_cursor: null,
        can_manage: true,
      } as T;
    },
    storage: () => ({
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
      removeItem: (key) => void store.delete(key),
    }),
  });
  records.start();
  await new Promise((resolve) => setImmediate(resolve));
  return { calls, records, store };
}

test("a save sends the version it was based on and keeps its operation ID until it is settled", async () => {
  let kept: string | null = null;
  const { calls, records, store } = await screen({
    HOURS_SAVE: () => {
      kept = store.get(KEY) ?? null;
      return { state: "APPLIED", hours_id: "4" };
    },
  });
  const outcome = await records.save("4", "v1", { name: "Main office" });
  assert.deepEqual(outcome, { state: "applied", id: "4" });
  const sent = calls.find((call) => call.operation === "HOURS_SAVE")!.input;
  assert.equal(sent.expected_version, "v1");
  assert.equal(sent.hours_id, "4");
  assert.deepEqual(parseSetupIntent(kept, area), {
    operation_id: sent.operation_id,
    kind: "HOURS_SAVE",
    id: "4",
  });
  assert.equal(store.size, 0);
  // The list is read again after a change.
  assert.equal(records.getState().page?.items[0]?.version, "v2");
});

test("a conflict is settled as not saved and reads the latest version", async () => {
  const { records, store } = await screen({
    HOURS_SAVE: () => {
      throw reject(409);
    },
  });
  assert.deepEqual(await records.save("4", "v1", {}), {
    state: "rejected",
    problem: "conflict",
  });
  assert.equal(records.getState().problem, "conflict");
  assert.equal(records.getState().pending, null);
  assert.equal(records.getState().page?.items[0]?.version, "v2");
  assert.equal(store.size, 0);
});

test("a refused deletion and a needed sign-in leave nothing unknown", async () => {
  const { records } = await screen({
    HOURS_DELETE: () => {
      throw reject(409, "SETUP_IN_USE");
    },
    HOURS_CREATE: () => {
      throw reject(403, "REAUTHENTICATION_REQUIRED");
    },
  });
  assert.deepEqual(await records.remove("4", "v1"), {
    state: "rejected",
    problem: "conflict",
  });
  assert.deepEqual(await records.create({}), {
    state: "rejected",
    problem: "reauthenticate",
  });
  assert.equal(records.getState().pending, null);
  assert.notEqual(records.getState().page, null);
});

for (const [name, cause] of [
  ["a network error", reject()],
  ["a server error", reject(503, "WORKSPACE_OUTCOME_UNKNOWN")],
] as const)
  test(`${name} blocks further writes until the receipt settles it, also after a reload`, async () => {
    let receipt: unknown = { state: "UNKNOWN" };
    const answers = {
      HOURS_CREATE: () => {
        throw cause;
      },
      SETUP_RECEIPT: () => receipt,
    };
    const first = await screen(answers);
    assert.deepEqual(await first.records.create({ name: "Night" }), {
      state: "unknown",
    });
    assert.deepEqual(await first.records.create({ name: "Night" }), {
      state: "blocked",
    });
    const sent = first.calls.filter(
      (call) => call.operation === "HOURS_CREATE",
    );
    assert.equal(sent.length, 1);
    // Only identifiers are kept, never the content.
    assert.equal(first.store.get(KEY)?.includes("Night"), false);

    const second = await screen(answers, Object.fromEntries(first.store));
    assert.equal(
      second.records.getState().pending?.operation_id,
      sent[0]!.input.operation_id,
    );
    assert.deepEqual(await second.records.check(), { state: "unknown" });
    assert.notEqual(second.records.getState().pending, null);
    receipt = { state: "APPLIED", hours_id: "9" };
    assert.deepEqual(await second.records.check(), {
      state: "applied",
      id: "9",
    });
    assert.deepEqual(
      second.calls.find((call) => call.operation === "SETUP_RECEIPT")!.input,
      { operation_id: sent[0]!.input.operation_id, kind: "HOURS_CREATE" },
    );
    assert.equal(second.records.getState().pending, null);
    assert.equal(second.store.size, 0);
  });

test("cancelling blocks a late write, and a failed check keeps the outcome unknown", async () => {
  let refuse = true;
  const { calls, records } = await screen({
    HOURS_SAVE: () => {
      throw reject(502);
    },
    SETUP_RECEIPT: () => {
      if (refuse) throw reject(403, "REAUTHENTICATION_REQUIRED");
      return { state: "CANCELLED" };
    },
  });
  await records.save("4", "v1", {});
  assert.deepEqual(await records.check(true), {
    state: "rejected",
    problem: "reauthenticate",
  });
  assert.notEqual(records.getState().pending, null);
  refuse = false;
  assert.deepEqual(await records.check(true), { state: "cancelled" });
  assert.equal(calls.at(-2)?.input.cancel_if_missing, true);
  assert.equal(records.getState().pending, null);
});

test("unreadable recovery data blocks writes until the person continues", async () => {
  for (const raw of [
    "{",
    "null",
    "[]",
    "x".repeat(1_025),
    JSON.stringify({ operation_id: "bad", kind: "HOURS_CREATE" }),
    JSON.stringify({
      operation_id: "10000000-0000-4000-8000-000000000001",
      kind: "TEAM_CREATE",
    }),
    JSON.stringify({
      operation_id: "10000000-0000-4000-8000-000000000001",
      kind: "HOURS_CREATE",
      name: "content",
    }),
  ]) {
    const { calls, records } = await screen({}, { [KEY]: raw });
    assert.equal(records.getState().corrupt, true, raw.slice(0, 40));
    assert.deepEqual(await records.create({}), { state: "blocked" });
    assert.equal(calls.length, 1);
    records.clearRecovery();
    assert.equal(records.getState().corrupt, false);
  }
});

test("nothing is sent when the operation ID cannot be kept", async () => {
  const sent: string[] = [];
  const records = createSetupRecords<HoursRow>(area, "scope", {
    execute: async (operation) => {
      sent.push(operation);
      throw reject(500);
    },
    storage: () => {
      throw new Error("blocked");
    },
  });
  assert.deepEqual(await records.create({}), {
    state: "rejected",
    problem: "storage",
  });
  assert.deepEqual(sent, []);
});

test("lost access clears the list, and a missing operation is shown as unavailable", async () => {
  let cause: Error | null = null;
  const { records } = await screen({
    HOURS_LIST: () => {
      if (cause) throw cause;
      return { items: [row], next_cursor: null, can_manage: false };
    },
  });
  assert.equal(records.getState().load, "ready");
  cause = reject(503);
  await records.reload();
  assert.equal(records.getState().page?.items.length, 1);
  cause = reject(403);
  await records.reload();
  assert.equal(records.getState().load, "denied");
  assert.equal(records.getState().page, null);
  cause = reject(404);
  await records.reload();
  assert.equal(records.getState().load, "unavailable");
});

test("a refresh keeps the pages that were open, and choices read every page", async () => {
  const pages: Record<string, unknown> = {
    first: { items: [row], next_cursor: "4", can_manage: true },
    second: {
      items: [{ ...row, id: "5" }],
      next_cursor: null,
      can_manage: true,
    },
  };
  const list = (input: Record<string, unknown>) =>
    pages[input.cursor === "4" ? "second" : "first"];
  const { records } = await screen({ HOURS_LIST: list });
  await records.more();
  await records.reload();
  assert.deepEqual(
    records.getState().page?.items.map((item) => item.id),
    ["4", "5"],
  );
  assert.equal(records.getState().page?.next_cursor, null);
  const all = await listAll<HoursRow>(
    async <T>(_: string, input: Record<string, unknown>) => list(input) as T,
    "HOURS_LIST",
  );
  assert.equal(all.length, 2);
});
