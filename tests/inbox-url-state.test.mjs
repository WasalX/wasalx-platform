import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { syncUrlViewParams } from "../app/url-view-state.ts";

// Issue 1489: the Inbox keeps its status filter and search in the URL.
const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");
const origin = "https://portal.example.test";

function withHistory(initialHref, run) {
  const originalWindow = globalThis.window;
  let current = new URL(initialHref);
  let state = { wasalxView: "inbox" };
  const calls = [];
  const write = (kind) => (nextState, _title, url) => {
    state = nextState;
    current = new URL(String(url), current.origin);
    calls.push([kind, current.search]);
  };
  globalThis.window = {
    location: {
      get href() {
        return current.href;
      },
      get pathname() {
        return current.pathname;
      },
      get search() {
        return current.search;
      },
      get hash() {
        return current.hash;
      },
    },
    history: {
      get state() {
        return state;
      },
      replaceState: write("replace"),
      pushState: write("push"),
    },
  };
  try {
    run({ calls, getState: () => state });
  } finally {
    globalThis.window = originalWindow;
  }
}

test("syncUrlViewParams pushes only when asked and keeps the history state", () => {
  withHistory(`${origin}/app?view=inbox`, ({ calls, getState }) => {
    assert.equal(syncUrlViewParams({ q: "refund" }, "inbox"), true);
    assert.equal(
      syncUrlViewParams({ filter: "closed" }, "inbox", "push"),
      true,
    );
    assert.equal(
      syncUrlViewParams({ filter: "closed" }, "inbox", "push"),
      false,
    );
    assert.equal(syncUrlViewParams({ filter: "all" }, "team", "push"), false);
    assert.deepEqual(calls, [
      ["replace", "?view=inbox&q=refund"],
      ["push", "?view=inbox&q=refund&filter=closed"],
    ]);
    assert.deepEqual(getState(), { wasalxView: "inbox" });
  });
});

test("navigationUrl keeps Inbox filter and search within the Inbox and drops them elsewhere", async () => {
  const source = await read("app/WasalXApp.tsx");
  const file = ts.createSourceFile(
    "WasalXApp.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const pick = (predicate) => file.statements.find(predicate)?.getText(file);
  const constant = (name) =>
    pick(
      (node) =>
        ts.isVariableStatement(node) &&
        node.declarationList.declarations.some(
          (item) => item.name.getText(file) === name,
        ),
    );
  const targetKeys = constant("NAVIGATION_TARGET_KEYS");
  const viewKeys = constant("VIEW_KEYS");
  const fn = pick(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === "navigationUrl",
  );
  assert.ok(
    targetKeys && viewKeys && fn,
    "navigationUrl, NAVIGATION_TARGET_KEYS and VIEW_KEYS must stay in WasalXApp.tsx",
  );
  const options = { compilerOptions: { target: ts.ScriptTarget.ES2022 } };
  const navigationUrl = new Function(
    `${ts.transpileModule(`${targetKeys}\n${viewKeys}`, options).outputText}${ts.transpileModule(fn, options).outputText}; return navigationUrl;`,
  )();

  const filtered = `${origin}/app?view=inbox&filter=closed&q=refund`;
  const opened = navigationUrl(filtered, "inbox", { ticket: "1040" });
  assert.equal(opened.searchParams.get("filter"), "closed");
  assert.equal(opened.searchParams.get("q"), "refund");
  assert.equal(opened.searchParams.get("ticket"), "1040");
  const closed = navigationUrl(opened.href, "inbox", {});
  assert.equal(closed.search, "?view=inbox&filter=closed&q=refund");
  assert.equal(navigationUrl(filtered, "overview", {}).href, `${origin}/app`);
  assert.equal(
    navigationUrl(filtered, "cases", {}).href,
    `${origin}/app?view=cases`,
  );
});

test("the conversation list reads and writes its filters and search through the shared URL helper", async () => {
  const source = await read("app/conversation/ConversationList.tsx");
  assert.match(source, /parseConversationFilters\(params\.get\("filter"\)\)/u);
  assert.match(
    source,
    /readUrlQueryParam\(\s*params,\s*"q",\s*CONVERSATION_QUERY_LENGTH,\s*\)/u,
  );
  assert.match(
    source,
    /syncUrlViewParams\(\s*\{ q: normalizeUrlQueryValue\(value, CONVERSATION_QUERY_LENGTH\) \|\| null \},\s*"inbox",\s*\);/u,
  );
  assert.match(
    source,
    /syncUrlViewParams\(\s*\{ filter: formatConversationFilters\(next\) \},\s*"inbox",\s*"push",\s*\);/u,
  );
  assert.match(source, /window\.addEventListener\("popstate", restore\)/u);
  assert.match(source, /maxLength=\{CONVERSATION_QUERY_LENGTH\}/u);
});
