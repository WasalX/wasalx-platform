import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  hasSimpleAccess,
  inheritedAccess,
  sameAccess,
  setSimpleAccess,
} from "../app/teams/access.ts";
import { withAddress, withTeam } from "../app/email-setup/defaults.ts";

const member = (direct_access, effective_access) => ({
  direct_access,
  effective_access,
});

test("simple team access writes only values the workspace accepts", () => {
  assert.deepEqual(setSimpleAccess([], "read", true), ["read", "overview"]);
  assert.deepEqual(setSimpleAccess([], "reply", true), [
    "read",
    "create",
    "change",
    "overview",
  ]);
  assert.deepEqual(setSimpleAccess(["read"], "full", true), ["full"]);
  assert.deepEqual(setSimpleAccess(["full"], "reply", false), [
    "read",
    "overview",
  ]);
  assert.deepEqual(setSimpleAccess(["full"], "read", false), []);
  // Taking full access away never leaves a mixed value, which the workspace refuses.
  const accepted = (value) =>
    sameAccess(value, ["full"]) || !value.includes("full");
  for (const start of [[], ["read"], ["change"], ["full"]])
    for (const choice of ["read", "reply", "full"])
      for (const on of [true, false]) {
        const value = setSimpleAccess(start, choice, on);
        assert.ok(accepted(value), `${start} ${choice} ${on}`);
        assert.equal(new Set(value).size, value.length);
        assert.equal(hasSimpleAccess(value, choice), on);
      }
});

test("access from a role is told apart from access given here", () => {
  assert.deepEqual(inheritedAccess(member([], ["read"])), ["read"]);
  assert.deepEqual(inheritedAccess(member(["read"], ["read", "change"])), [
    "change",
  ]);
  assert.deepEqual(inheritedAccess(member(["full"], ["read", "change"])), []);
});

test("a new address suggests servers and names but keeps what was typed", () => {
  const start = {
    email: "",
    name: "",
    team_id: "",
    inbound: {
      host: "",
      port: 993,
      user: "",
      folder: "INBOX",
      security: "TLS",
    },
    outbound: { host: "", port: 587, user: "", security: "STARTTLS" },
  };
  let config = withAddress(start, "care@one.example");
  assert.equal(config.inbound.host, "imap.one.example");
  assert.equal(config.outbound.host, "smtp.one.example");
  assert.equal(config.outbound.user, "care@one.example");
  config = {
    ...config,
    inbound: { ...config.inbound, host: "mail.other.example", user: "care" },
  };
  config = withAddress(config, "care@two.example");
  assert.equal(config.inbound.host, "mail.other.example");
  assert.equal(config.inbound.user, "care");
  assert.equal(config.outbound.host, "smtp.two.example");
  assert.equal(config.outbound.user, "care@two.example");
  const teams = [
    { id: "2", name: "Support" },
    { id: "3", name: "Accounts" },
  ];
  config = withTeam(withTeam(config, teams, "2"), teams, "3");
  assert.deepEqual([config.team_id, config.name], ["3", "Accounts"]);
  config = withTeam({ ...config, name: "Our desk" }, teams, "2");
  assert.equal(config.name, "Our desk");
});

test("saving a team sends access first and stops at the first change that is not confirmed", async () => {
  const source = await readFile(
    new URL("../app/SupportTeams.tsx", import.meta.url),
    "utf8",
  );
  const body = source.slice(
    source.indexOf("const saveAll = async"),
    source.indexOf("const save = (event"),
  );
  const run = async (results) => {
    const calls = [];
    const mutate = async (kind, input) => {
      calls.push([kind, input.member_id ?? null, input.expected_version]);
      return results.shift() ?? true;
    };
    const saveAll = new Function(
      "mutate",
      "detail",
      "grants",
      "grantVersions",
      "draft",
      "draftVersion",
      "detailsChanged",
      `${body.replace(": boolean", "").replaceAll("!)", ")")}; return saveAll;`,
    )(
      mutate,
      {
        id: "2",
        members: [
          { id: "a", version: "7" },
          { id: "b", version: "8" },
          { id: "c", version: "9" },
        ],
      },
      { a: ["full"], c: [] },
      { a: "6" },
      { name: "Support", note: "" },
      "4",
      () => true,
    );
    await saveAll(false);
    return calls;
  };
  assert.deepEqual(await run([]), [
    ["TEAM_GRANT_SAVE", "a", "6"],
    ["TEAM_GRANT_SAVE", "c", "9"],
    ["TEAM_SAVE", null, "4"],
  ]);
  assert.deepEqual(await run([false]), [["TEAM_GRANT_SAVE", "a", "6"]]);
});
