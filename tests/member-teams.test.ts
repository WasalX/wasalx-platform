import assert from "node:assert/strict";
import test from "node:test";
import { accessLabel, readMemberTeams } from "../app/people/member-teams.ts";
import {
  findTeamMember,
  pickedAccess,
  readTeamChoices,
} from "../app/people/team-choices.ts";
import type { Access, Execute, TeamDetail } from "../app/teams/access.ts";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";

type Roster = Record<string, Access[]>;
const team = (id: string, active = true) => ({
  id,
  name: `Team ${id}`,
  note: "",
  active,
  version: "1",
});

/** A help desk whose teams list every person, `size` at a time, all under one name. */
function helpDesk(
  rosters: Record<string, Roster>,
  { size = 100, cut = false, off = [] as string[], fail = "" } = {},
) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const execute: Execute = async <T>(
    operation: string,
    input: Record<string, unknown>,
  ) => {
    calls.push([operation, input]);
    if (operation === "TEAM_LIST")
      return {
        items: Object.keys(rosters).map((id) => team(id, !off.includes(id))),
        next_cursor: cut ? "9" : null,
      } as T;
    assert.equal(operation, "TEAM_SHOW");
    const id = String(input.team_id);
    if (id === fail) throw new Error("unavailable");
    const people = Object.entries(rosters[id]!);
    const start = input.members_after
      ? people.findIndex(([person]) => person === input.members_after) + 1
      : 0;
    const page = people.slice(start, start + size);
    return {
      ...team(id),
      can_manage: true,
      can_grant: true,
      members_next_cursor:
        start + size < people.length ? page.at(-1)![0] : null,
      members: page.map(([person, access]) => ({
        id: person,
        name: "Same Name",
        email: "same@example.test",
        version: "1",
        direct_access: [],
        effective_access: access,
        editable: true,
      })),
    } satisfies TeamDetail as T;
  };
  return { calls, execute };
}

test("people are matched by their workspace user ID, never by name or address", async () => {
  const { calls, execute } = helpDesk({
    1: { ana: ["read", "change"], ben: [], cid: ["read"] },
    2: { ana: ["read"], ben: [], cid: [] },
  });
  const teams = await readMemberTeams(execute);
  assert.equal(teams?.total, 2);
  const names = (id: string) =>
    teams?.people.get(id)?.map(({ name, access }) => [name, access]);
  assert.deepEqual(names("ana"), [
    ["Team 1", ["read", "change"]],
    ["Team 2", ["read"]],
  ]);
  assert.deepEqual(names("cid"), [["Team 1", ["read"]]]);
  assert.deepEqual(names("ben"), [], "known, and in no team");
  assert.equal(names("dana"), undefined, "unknown stays unknown");
  assert.equal(calls.length, 3, "one read per team, none per person");
});

test("a team that is off is neither read nor counted", async () => {
  const { calls, execute } = helpDesk(
    { 1: { ana: ["read"] }, 2: { ana: ["read"] } },
    { off: ["2"] },
  );
  const teams = await readMemberTeams(execute);
  assert.equal(teams?.total, 1);
  assert.equal(teams?.people.get("ana")?.length, 1);
  assert.equal(calls.length, 2);
});

test("every page of a team's people is read before anything is shown", async () => {
  const { execute } = helpDesk(
    { 1: { ana: ["read"], ben: ["read"], cid: ["read", "change"] } },
    { size: 1 },
  );
  assert.deepEqual(
    [...(await readMemberTeams(execute))!.people.keys()],
    ["ana", "ben", "cid"],
  );
});

test("a cut-off list, too many reads or a failed read never gives a partial answer", async () => {
  const cut = helpDesk({ 1: { ana: ["read"] } }, { cut: true });
  assert.equal(await readMemberTeams(cut.execute), null);
  assert.equal(cut.calls.length, 1);

  const crowd = Object.fromEntries(
    Array.from({ length: 4 }, (_, index) => [`person-${index}`, []]),
  );
  const large = helpDesk(
    Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [index + 1, crowd]),
    ),
    { size: 1 },
  );
  assert.equal(await readMemberTeams(large.execute), null);
  assert.equal(large.calls.length, 5, "the first team shows it is too much");

  await assert.rejects(
    readMemberTeams(
      helpDesk({ 1: { ana: ["read"] }, 2: {} }, { fail: "2" }).execute,
    ),
  );
});

test("access is named by what the person can do, in both languages", () => {
  const cases: Array<[Access[], string, string]> = [
    [["read", "create", "change", "overview"], "Read and reply", "قراءة ورد"],
    [["full"], "Read and reply", "قراءة ورد"],
    [["read", "overview"], "Read", "قراءة"],
    [["change"], "Reply", "رد"],
    [["create"], "Start conversations", arabicMessages["teamsAdmin.create"]],
    [["overview"], "See them in lists", arabicMessages["teamsAdmin.overview"]],
  ];
  for (const [access, english, arabic] of cases) {
    assert.equal(englishMessages[accessLabel(access)], english);
    assert.equal(arabicMessages[accessLabel(access)], arabic);
  }
});

test("team choices hold every active team and say whether an invitation may name them", async () => {
  const { calls, execute } = helpDesk({ 1: {}, 2: {}, 3: {} }, { off: ["2"] });
  const older = await readTeamChoices(execute);
  assert.deepEqual(
    older.teams.map(({ id }) => id),
    ["1", "3"],
  );
  assert.equal(older.invited, false, "an older help desk does not say so");
  assert.deepEqual(calls, [["TEAM_LIST", { limit: 100 }]]);

  const inputs: Array<Record<string, unknown>> = [];
  const paged: Execute = async <T>(
    _operation: string,
    input: Record<string, unknown>,
  ) => {
    inputs.push(input);
    return {
      items: [team(input.before ? "9" : "1")],
      next_cursor: input.before ? null : "1",
      invited_teams: true,
    } as T;
  };
  const choices = await readTeamChoices(paged);
  assert.deepEqual([choices.teams.length, choices.invited], [2, true]);
  assert.deepEqual(inputs, [{ limit: 100 }, { limit: 100, before: "1" }]);
});

test("a person is found on any page of a team, by their workspace user ID", async () => {
  const { calls, execute } = helpDesk(
    { 1: { ana: [], ben: [], cid: ["read"] } },
    { size: 1 },
  );
  assert.equal((await findTeamMember(execute, "1", "cid"))?.member.id, "cid");
  assert.deepEqual(calls.at(-1), [
    "TEAM_SHOW",
    { team_id: "1", members_after: "ben" },
  ]);
  assert.equal(await findTeamMember(execute, "1", "dana"), null);
});

test("the simple choices stand for the access the Teams page gives", () => {
  const access = (choice: "read" | "reply" | "full") =>
    pickedAccess({ teamId: "1", access: choice });
  assert.deepEqual(access("reply"), ["read", "create", "change", "overview"]);
  assert.deepEqual(access("read"), ["read", "overview"]);
  assert.deepEqual(access("full"), ["full"]);
});
