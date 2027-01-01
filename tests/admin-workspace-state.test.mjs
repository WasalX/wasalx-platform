import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as React from "react";
import { createLatestRequestFence } from "../lib/operator-ui.ts";
import { withTeam } from "../app/email-setup/defaults.ts";
import { parseTeamRecovery } from "../app/teams/recovery.ts";
import { adminFixture, syntheticCredentials } from "./helpers/admin-bridge-fixture.mjs";

// Execute the source callbacks with controlled request/storage boundaries; browser qualification is separate.
function source(name) {
  const text = readFileSync(new URL(`../app/${name}.tsx`, import.meta.url), "utf8");
  return ts.createSourceFile(`${name}.tsx`, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}
const sources = new Map(["SupportTeams", "MailboxSettings"].map(name => [name, source(name)]));
function declaration(name, variable) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText() === variable) found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(sources.get(name));
  assert.ok(found, `${name}.${variable}`);
  return found;
}
function callback(name, variable, bindings) {
  const value = declaration(name, variable);
  const expression = ts.isCallExpression(value) && value.expression.getText() === "useCallback" ? value.arguments[0] : value;
  const text = ts.transpileModule(`const target = ${expression.getText()};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), `${text}; return target;`)(...Object.values(bindings));
}
function parser(name) {
  if (name === "SupportTeams") return parseTeamRecovery;
  const parsed = sources.get(name);
  const declarations = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && /^(isIntent|parseMailboxRecovery)$/u.test(node.name?.text ?? "") || ts.isVariableStatement(node) && node.declarationList.declarations.some(value => value.name.getText() === "UUID"));
  const text = ts.transpileModule(declarations.map(node => node.getText().replace(/^export /u, "")).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(`${text}; return parseMailboxRecovery;`)();
}
const operationId = "10000000-0000-4000-8000-000000000001";
const memberId = "20000000-0000-4000-8000-000000000001";
const teamIntents = [
  { operation_id: operationId, kind: "TEAM_CREATE" },
  { operation_id: operationId, kind: "TEAM_SAVE", team_id: "2" },
  { operation_id: operationId, kind: "TEAM_GRANT_SAVE", team_id: "2", member_id: memberId },
];
const mailboxIntents = [
  { operation_id: operationId, kind: "MAILBOX_CREATE" },
  ...["SAVE", "VERIFY_START", "VERIFY_RECHECK", "ACTIVATE", "PAUSE"].map(kind => ({ operation_id: operationId, kind: `MAILBOX_${kind}`, mailbox_id: "4" })),
  { operation_id: operationId, kind: "MAILBOX_SIGNATURE_SAVE", team_id: "2" },
];

test("recovery accepts only bounded, exact operation identifiers", () => {
  for (const [name, intents] of [["SupportTeams", teamIntents], ["MailboxSettings", mailboxIntents]]) {
    const parse = parser(name);
    assert.equal(parse(null), null);
    for (const intent of intents) {
      assert.deepEqual(parse(JSON.stringify(intent)), intent);
      for (const invalid of [{ ...intent, credentials: "must-not-persist" }, { ...intent, operation_id: "bad" }, { ...intent, kind: "DELETE_EVERYTHING" }]) assert.throws(() => parse(JSON.stringify(invalid)));
    }
    for (const raw of ["", "null", "[]", "true", "{}", "{" , " ".repeat(1025)]) assert.throws(() => parse(raw));
    for (const invalid of [{ ...intents[1], [name === "SupportTeams" ? "team_id" : "mailbox_id"]: "0" }, { ...intents[1], [name === "SupportTeams" ? "team_id" : "mailbox_id"]: "90000000000000000" }]) assert.throws(() => parse(JSON.stringify(invalid)));
  }
});

function boundary(name) {
  const lifecycle = { current: { mounted: true, generation: 0 } };
  const live = callback(name, "live", { lifecycle });
  return { lifecycle, live };
}
test("responses and failures from an old lifetime cannot enter current UI state", async () => {
  for (const name of sources.keys()) {
    for (const end of ["revoke", "unmount"]) {
      const { lifecycle, live } = boundary(name);
      let resolve;
      const request = callback(name, "request", { execute: () => new Promise(done => { resolve = done; }), live, lifecycle });
      const result = request("LIST", {});
      if (end === "revoke") lifecycle.current.generation++; else lifecycle.current.mounted = false;
      resolve({ private: "old" });
      await assert.rejects(result, error => error.name === "AbortError");
    }
    const { lifecycle, live } = boundary(name);
    const value = { items: [] };
    const request = callback(name, "request", { execute: async () => value, live, lifecycle });
    assert.equal(await request("LIST", {}), value);
  }
});

function failureFixture(name) {
  const { lifecycle, live } = boundary(name), calls = [];
  const bindings = { lifecycle, live, t: value => value, inFlight: { current: true }, active: { current: true } };
  if (name === "MailboxSettings") bindings.empty = callback(name, "empty", {});
  const counter = { current: { invalidate() { calls.push(["invalidate"]); } } };
  for (const ref of ["fence", "listFence", "selectionFence"]) bindings[ref] = counter;
  for (const setter of new Set(declaration(name, "failure").getText().match(/\bset[A-Z]\w+/gu))) bindings[setter] = value => calls.push([setter, value]);
  return { ...bindings, calls, effects: calls, failure: callback(name, "failure", bindings) };
}
test("transient checks and privileged step-up preserve drafts; real denial clears private state and releases busy", () => {
  for (const name of sources.keys()) {
    for (const cause of [Object.assign(new Error(), { status: 503 }), Object.assign(new Error(), { status: 403, code: "REAUTHENTICATION_REQUIRED" })]) {
      const fixture = failureFixture(name);
      fixture.failure(cause);
      assert.equal(fixture.lifecycle.current.generation, 0);
      assert.ok(fixture.calls.every(([setter]) => ["setError", "setReauthenticate"].includes(setter)));
      if (cause.code) assert.ok(fixture.calls.some(([setter, value]) => setter === "setReauthenticate" && value));
    }
    const fixture = failureFixture(name);
    fixture.failure(Object.assign(new Error(), { status: 403, code: "FORBIDDEN" }));
    assert.equal(fixture.lifecycle.current.generation, 1);
    assert.ok(fixture.calls.some(([setter, value]) => setter === "setBusy" && value === false));
    assert.ok(fixture.calls.some(([setter]) => setter === (name === "SupportTeams" ? "setDraft" : "setPasswords")));
    fixture.calls.length = 0;
    fixture.lifecycle.current.mounted = false;
    fixture.failure(Object.assign(new Error(), { status: 401 }));
    assert.deepEqual(fixture.calls, []);
  }
});

test("hydration and corrupt receipts block both write entry points", async () => {
  for (const name of sources.keys()) {
    for (const state of [{ recoveryReady: false, recoveryCorrupt: false }, { recoveryReady: true, recoveryCorrupt: true }]) {
      const blocked = callback(name, name === "SupportTeams" ? "blocked" : "disabled", { busy: false, pending: null, denied: false, ...state });
      assert.equal(blocked, true);
      const fixture = failureFixture(name);
      const mutate = callback(name, "mutate", { ...fixture, inFlight: { current: false }, active: { current: false }, blocked, disabled: blocked });
      assert.equal(mutate.constructor.name, "AsyncFunction");
      // Any accidental storage or execute access rejects because those boundaries are deliberately absent.
      await mutate(name === "SupportTeams" ? "TEAM_CREATE" : "MAILBOX_CREATE", {});
    }
  }
});

test("corrupt recovery feedback survives a successful list followed by a 503", async () => {
  for (const [name, corruptAlert, outageAlert] of [
    ["SupportTeams", "teamsAdmin.corruptRecovery", "teamsAdmin.failed"],
    ["MailboxSettings", "mailboxes.corruptRecovery", "inbox.serviceUnavailable"],
  ]) {
    assert.throws(() => parser(name)("{"));
    let error = corruptAlert;
    const bindings = {
      ...failureFixture(name),
      listFence: { current: createLatestRequestFence() },
      request: async () => ({ items: [], next_cursor: null, can_create: true, mail_ready: true }),
      setTeams: () => {}, setRows: () => {}, setCursor: () => {},
      setCanCreate: () => {}, setMailReady: () => {}, readProviders: () => {},
      setError: value => { error = value; },
    };
    const feedback = (recoveryCorrupt, error) => callback(name, "feedbackError", { recoveryCorrupt, error, t: key => key });
    assert.equal(feedback(false, null), null);
    const assertCorruptAlert = render => assert.equal(render(), corruptAlert);
    await callback(name, "load", bindings)();
    assertCorruptAlert(() => feedback(true, error));
    if (name === "SupportTeams") assert.throws(() => assertCorruptAlert(() => error), { name: "AssertionError" });
    callback(name, "failure", bindings)(Object.assign(new Error(), { status: 503 }));
    assert.equal(feedback(false, error), outageAlert);
    // Replay the former shared alert slot after the real error handler runs.
    assert.throws(() => assertCorruptAlert(() => error), { name: "AssertionError" });
    assertCorruptAlert(() => feedback(true, error));
  }
});

test("a late read cannot restore team detail or a mailbox signature after denial", async () => {
  for (const [name, action, operation, field, result] of [
    ["SupportTeams", "open", "TEAM_SHOW", "setDetail", { id: "2", name: "Synthetic team", version: "1" }],
    ["MailboxSettings", "openSignature", "MAILBOX_SIGNATURE_SHOW", "setSignature", { team_id: "2", body: "Synthetic signature" }],
  ]) {
    const assertNoStaleUpdate = async ({ lifetime, selection }) => {
      const fixture = failureFixture(name);
      const { calls, inFlight, active } = fixture;
      inFlight.current = false;
      active.current = false;
      const viewFence = createLatestRequestFence();
      if (!selection) viewFence.isCurrent = () => true;
      const fence = { current: viewFence };
      let release;
      const held = new Promise(resolve => { release = resolve; });
      const execute = async (kind, input) => {
        assert.equal(kind, operation);
        assert.deepEqual(input, { team_id: "2" });
        return held;
      };
      const bindings = {
        ...fixture, fence, selectionFence: fence,
        selected: { config: { team_id: "2" } }, disabled: false, blocked: false, dirty: false,
        request: lifetime ? callback(name, "request", { ...fixture, execute }) : execute,
        failure: () => {},
      };
      for (const setter of declaration(name, action).getText().match(/\bset[A-Z]\w+/gu)) {
        bindings[setter] ??= value => calls.push([setter, value]);
      }
      const open = callback(name, action, bindings);
      const pending = open("2");
      callback(name, "failure", bindings)(Object.assign(new Error(), { status: 403, code: "FORBIDDEN" }));
      calls.length = 0;
      release(result);
      await pending;
      assert.ok(!calls.some(([kind, value]) => kind === field && value), `${name} restored an old read after denial`);
    };
    await assert.rejects(() => assertNoStaleUpdate({ lifetime: false, selection: false }), { name: "AssertionError", message: `${name} restored an old read after denial` });
    await assertNoStaleUpdate({ lifetime: true, selection: true });
    await assertNoStaleUpdate({ lifetime: true, selection: false });
    await assertNoStaleUpdate({ lifetime: false, selection: true });
  }
});

function mailboxTeamPicker() {
  const source = sources.get("MailboxSettings");
  let element;
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === "select" && node.getText().includes("mailboxes.chooseTeam")) element = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(element);
  const fields = ["React", "teams", "selected", "config", "setConfig", "t", "withTeam"];
  const { outputText } = ts.transpileModule(`const picker = (${element.getText()});`, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  });
  return new Function(...fields, `${outputText}; return picker;`);
}

test("the complete mailbox team options preserve order and a non-default choice survives receipt recovery", () => {
  const fixture = adminFixture();
  const firstPage = fixture.teams.slice(0, 2);
  const [defaultTeam, selectedTeam] = firstPage;
  const legacy = fixture.mailboxes[0];
  const picker = mailboxTeamPicker();
  const defaultConfig = { ...structuredClone(legacy.config), email: "created@example.invalid", team_id: defaultTeam.id };
  let config = defaultConfig;
  const render = (teams, selected = null) => picker(React, teams, selected, config, update => { config = update(config); }, key => key, withTeam);
  const placeholder = ["", "mailboxes.chooseTeam"];
  const teamRows = fixture.teams.map(({ id, name }) => [id, name]);
  const compare = (element, expected) => assert.deepEqual(
    React.Children.toArray(element.props.children).map(option => [option.props.value, option.props.children]),
    expected,
  );
  const firstPageOptions = [placeholder, ...teamRows.slice(0, 2)];
  compare(render(firstPage), firstPageOptions);
  const legacyOption = [legacy.config.team_id, legacy.team_name];
  compare(render(firstPage, legacy), [placeholder, legacyOption, ...teamRows.slice(0, 2)]);
  compare(render(fixture.teams, legacy), [placeholder, legacyOption, ...teamRows]);
  const extraOption = render([...firstPage, { id: "30", name: defaultTeam.name }]);
  assert.throws(() => compare(extraOption, firstPageOptions), { name: "AssertionError" });

  assert.equal(render(firstPage).props.value, defaultTeam.id);
  render(firstPage).props.onChange({ target: { value: selectedTeam.id } });
  assert.equal(render(firstPage).props.value, selectedTeam.id);

  const saveAndRecover = (submittedConfig, operation_id) => {
    let applied;
    callback("MailboxSettings", "submit", {
      config: submittedConfig, selected: null, passwords: syntheticCredentials, locked: false, enrollment: null,
      mutate: (kind, input) => { applied = fixture.execute(kind, { ...input, operation_id }); },
    })({ preventDefault: () => {} });
    const receipt = fixture.execute("MAILBOX_RECEIPT", { operation_id });
    assert.deepEqual(receipt, applied);
    return fixture.execute("MAILBOX_SHOW", { mailbox_id: receipt.mailbox_id });
  };
  const assertTeamSaved = row => assert.equal(row.config.team_id, selectedTeam.id);
  const savedDefault = saveAndRecover(defaultConfig, operationId);
  assert.throws(() => assertTeamSaved(savedDefault), { name: "AssertionError" });
  assertTeamSaved(saveAndRecover(config, memberId));
});

function mutationFixture(name, request, load = async () => undefined) {
  const fixture = failureFixture(name), calls = [];
  fixture.inFlight.current = false; fixture.active.current = false;
  const bindings = { ...fixture, detail: null, selected: null, pending: null, blocked: false, disabled: false, request, load,
    storageKey: "synthetic-recovery", sessionStorage: { setItem: (...args) => calls.push(["persist", ...args]), removeItem: (...args) => calls.push(["remove", ...args]) },
    setPending: value => calls.push(["pending", value]), setBusy: value => calls.push(["busy", value]), setError: value => calls.push(["error", value]),
    setMethod: value => calls.push(["method", value]), setEditing: value => calls.push(["editing", value]),
    setNotice: value => calls.push(["notice", value]), setMessage: value => calls.push(["notice", value]), setPasswords: value => calls.push(["passwords", value]),
  };
  if (name === "SupportTeams") bindings.finish = callback(name, "finish", bindings);
  return { ...fixture, calls, mutate: callback(name, "mutate", bindings) };
}
test("a confirmed save remains known when its follow-up read fails", async () => {
  for (const name of sources.keys()) {
    const fixture = mutationFixture(name, async () => ({ state: "APPLIED" }), async () => { throw Object.assign(new Error(), { status: 503 }); });
    await fixture.mutate(name === "SupportTeams" ? "TEAM_CREATE" : "MAILBOX_CREATE", {});
    const prefix = name === "SupportTeams" ? "teamsAdmin" : "mailboxes";
    assert.ok(fixture.calls.some(([kind, value]) => kind === "notice" && value === `${prefix}.saved`));
    assert.ok(fixture.calls.some(([kind]) => kind === "remove"));
    if (name === "MailboxSettings") assert.ok(fixture.calls.some(([kind, value]) => kind === "editing" && value === false));
    assert.ok(!fixture.calls.some(([kind, value]) => kind === "error" && value === `${prefix}.unknown`));
    assert.ok(fixture.calls.some(([kind, value]) => kind === "busy" && value === false));
  }
});
test("denial while a write is pending cannot restore old data or discard its recovery record", async () => {
  for (const name of sources.keys()) {
    let resolve;
    const fixture = mutationFixture(name, () => new Promise(done => { resolve = done; }));
    const pending = fixture.mutate(name === "SupportTeams" ? "TEAM_CREATE" : "MAILBOX_CREATE", {});
    fixture.failure(Object.assign(new Error(), { status: 403, code: "FORBIDDEN" }));
    resolve({ state: "APPLIED", team_id: "2", mailbox_id: "4" });
    await pending;
    assert.ok(fixture.calls.some(([kind]) => kind === "persist"));
    assert.ok(!fixture.calls.some(([kind]) => kind === "remove"));
    assert.ok(!fixture.calls.some(([kind, value]) => kind === "notice" && value?.endsWith(".saved")));
  }
});
test("privileged write rejection preserves in-memory credential draft and offers step-up", async () => {
  const fixture = mutationFixture("MailboxSettings", async () => { throw Object.assign(new Error(), { status: 403, code: "REAUTHENTICATION_REQUIRED" }); });
  await fixture.mutate("MAILBOX_CREATE", {});
  assert.ok(!fixture.calls.some(([kind]) => kind === "passwords"));
  assert.ok(fixture.calls.some(([kind, value]) => kind === "busy" && value === false));
  assert.equal(fixture.lifecycle.current.generation, 0);
  assert.ok(fixture.effects.some(([kind, value]) => kind === "setReauthenticate" && value));
});

test("unknown mailbox submission clears write-only fields while retaining its recovery fence", async () => {
  let submitted;
  const input = { credentials: { inbound: "SyntheticPrivateInput", outbound: "SyntheticPrivateInput" } };
  const fixture = mutationFixture("MailboxSettings", async (_kind, value) => { submitted = value; throw new Error("lost response"); });
  await fixture.mutate("MAILBOX_CREATE", input);
  assert.deepEqual(submitted.credentials, input.credentials);
  assert.ok(fixture.calls.some(([kind, value]) => kind === "passwords" && value.inbound === "" && value.outbound === ""));
  assert.ok(fixture.calls.some(([kind, value]) => kind === "error" && value === "mailboxes.unknown"));
  assert.ok(!fixture.calls.some(([kind]) => kind === "remove"));
  const persisted = fixture.calls.find(([kind]) => kind === "persist");
  assert.ok(persisted);
  assert.equal(JSON.stringify(persisted).includes("SyntheticPrivateInput"), false);
});

test("mailbox reconciliation keeps nonterminal receipts instead of treating them as cancellation", async () => {
  const fixture = failureFixture("MailboxSettings");
  fixture.active.current = false;
  const pending = mailboxIntents[1], calls = [];
  const bindings = { ...fixture, pending, recoveryReady: true, recoveryCorrupt: false, denied: false,
    request: async () => ({ state: "UNRECOGNIZED" }), setBusy: value => calls.push(["busy", value]), setError: value => calls.push(["error", value]), t: value => value };
  await callback("MailboxSettings", "reconcile", bindings)(false);
  assert.ok(calls.some(([kind, value]) => kind === "error" && value === "mailboxes.unknown"));
  assert.ok(calls.some(([kind, value]) => kind === "busy" && value === false));
});


test("support-team refresh recovers an initial list failure without disturbing drafts or receipts", async () => {
  const defaults = { error: "teamsAdmin.failed", selected: null, busy: false, pending: null, recoveryReady: true, recoveryCorrupt: false };
  async function run(overrides = {}, settle = () => undefined) {
    const { lifecycle, live } = boundary("SupportTeams"), calls = [];
    const bindings = { ...defaults, ...overrides, lifecycle, live,
      request: async (operation, input) => {
        calls.push(["request", operation, input]); await settle(lifecycle);
        return { items: [{ id: "2" }], next_cursor: null };
      },
      listFence: { current: { begin: () => 1, isCurrent: () => true } },
      setTeams: update => calls.push(["teams", update([])]),
      setCursor: value => calls.push(["cursor", value]),
      setDenied: value => calls.push(["denied", value]),
      setError: value => calls.push(["error", value]),
      failure: cause => calls.push(["failure", cause]),
    };
    bindings.load = callback("SupportTeams", "load", bindings);
    await callback("SupportTeams", "refresh", bindings)(new AbortController().signal);
    return calls;
  }
  assert.deepEqual(await run(), [
    ["request", "TEAM_LIST", { limit: 50 }], ["teams", [{ id: "2" }]],
    ["cursor", null], ["denied", false], ["error", null],
  ]);
  for (const state of [{ error: null }, { selected: "new" }, { selected: "2" }, { busy: true }, { pending: teamIntents[0] }, { recoveryReady: false }, { recoveryCorrupt: true }]) {
    assert.deepEqual(await run(state), [["request", "TEAM_LIST", { limit: 1 }]]);
  }
  const stale = await run({}, lifecycle => { lifecycle.current.generation++; });
  assert.deepEqual(stale, [["request", "TEAM_LIST", { limit: 50 }]]);
});

test("mailbox authorization runs once and never redirects after access is withdrawn or the editor unmounts", async () => {
  for (const end of ["complete", "denied", "unmounted", "provider removed"]) {
    const { lifecycle, live } = boundary("MailboxSettings");
    const active = { current: false }, authorization = { current: null };
    const redirects = [];
    let resolve, starts = 0;
    const authorize = callback("MailboxSettings", "authorize", {
      oauthRow: { id: "15", oauth_provider: "microsoft_365", active: true },
      mutationHeaders: {}, providers: ["microsoft_365"],
      lifecycle, live, active, authorization, disabled: false, dirty: false, reauthenticate: false,
      document: { activeElement: {} },
      window: { location: { origin: "https://portal.example.invalid", assign: url => redirects.push(url) } },
      setBusy: () => {}, setAuthorizing: () => {}, setAuthorizationFailed: () => {},
      setError: () => {}, setMessage: () => {},
      startMailboxOAuth: () => new Promise(done => { starts++; resolve = done; }),
    });
    const result = authorize();
    await authorize();
    assert.equal(starts, 1);
    if (end === "denied") lifecycle.current.generation++;
    if (end === "unmounted") lifecycle.current.mounted = false;
    if (end === "provider removed") authorization.current.abort();
    resolve("synthetic-destination");
    await result;
    assert.deepEqual(redirects, end === "complete" ? ["synthetic-destination"] : []);
  }
});
