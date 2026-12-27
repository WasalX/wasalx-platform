import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const load = async (path, names) => {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const parsed = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const code = names.map((name) => {
    const found = parsed.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
    assert.ok(found, `${name} in ${path}`);
    return found.getText(parsed).replace(/^export /u, "");
  });
  return new Function(
    `${ts.transpileModule(code.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText};return {${names.join(",")}};`,
  )();
};

const { groupBotFamilies, botIsOn, hasDraftChanges } = await load(
  "app/bots/BotList.tsx",
  ["groupBotFamilies", "botIsOn", "hasDraftChanges"],
);
const { comparisonBase } = await load("app/bots/BotVersions.tsx", [
  "comparisonBase",
]);
const { conversationNeeds } = await load("app/bots/BotChats.tsx", [
  "conversationNeeds",
]);

const version = (family_id, number, state, name = "Care") => ({
  flow_version_id: `${family_id}-${number}`,
  family_id,
  version: number,
  state,
  name,
});

test("each bot is one row named after the version in use, versions newest first", () => {
  const families = groupBotFamilies([
    version("a", 2, "ACTIVE", "Care"),
    version("b", 1, "DRAFT", "Lookup"),
    version("a", 10, "DRAFT", "Care renamed"),
  ]);
  assert.deepEqual(
    families.map(({ id, name, versions }) => [
      id,
      name,
      versions.map((row) => row.version),
    ]),
    [
      ["a", "Care", [10, 2]],
      ["b", "Lookup", [1]],
    ],
  );
});

test("a bot is on only while an active number uses that same bot", () => {
  assert.equal(botIsOn("a", [{ state: "ACTIVE", flow_family_id: "a" }]), true);
  assert.equal(botIsOn("a", [{ state: "PAUSED", flow_family_id: "a" }]), false);
  assert.equal(botIsOn("a", [{ state: "ACTIVE", flow_family_id: "b" }]), false);
  assert.equal(botIsOn("a", []), false);
});

test("draft changes means a draft newer than the version in use", () => {
  assert.equal(
    hasDraftChanges([version("a", 3, "DRAFT"), version("a", 2, "ACTIVE")]),
    true,
  );
  assert.equal(
    hasDraftChanges([version("a", 3, "ACTIVE"), version("a", 2, "DRAFT")]),
    false,
  );
  assert.equal(hasDraftChanges([version("a", 1, "DRAFT")]), true);
});

test("a version is compared with the one in use, else the one before it", () => {
  const rows = [
    version("a", 3, "DRAFT"),
    version("a", 2, "ACTIVE"),
    version("a", 1, "RETIRED"),
  ];
  assert.equal(comparisonBase(rows[0], rows).version, 2);
  assert.equal(comparisonBase(rows[1], rows).version, 1);
  assert.equal(comparisonBase(rows[0], [rows[0]]), undefined);
});

test("staff actions are offered only for the states the service accepts", () => {
  const none = { operable: false, retryable: false, unknown: false };
  assert.deepEqual(conversationNeeds({ state: "BOT" }), none);
  assert.deepEqual(conversationNeeds({ state: "RESOLVED" }), none);
  assert.deepEqual(conversationNeeds({ state: "HUMAN" }), {
    ...none,
    operable: true,
  });
  assert.deepEqual(
    conversationNeeds({
      state: "ACTION_PENDING",
      action_state: "OUTCOME_UNKNOWN",
    }),
    { operable: true, retryable: false, unknown: true },
  );
  assert.deepEqual(
    conversationNeeds({
      state: "ACTION_PENDING",
      action_state: "PROCESSING",
    }),
    none,
  );
  assert.deepEqual(
    conversationNeeds({
      state: "HANDOFF_PENDING",
      handoff_state: "FAILED_RETRYABLE",
    }),
    { operable: false, retryable: true, unknown: false },
  );
  assert.deepEqual(
    conversationNeeds({
      state: "HANDOFF_PENDING",
      handoff_state: "FAILED_TERMINAL",
    }),
    { operable: true, retryable: true, unknown: false },
  );
});
