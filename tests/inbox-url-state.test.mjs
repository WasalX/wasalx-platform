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
  const keys = pick(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (item) => item.name.getText(file) === "NAVIGATION_TARGET_KEYS",
      ),
  );
  const fn = pick(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === "navigationUrl",
  );
  assert.ok(
    keys && fn,
    "navigationUrl and NAVIGATION_TARGET_KEYS must stay in WasalXApp.tsx",
  );
  const options = { compilerOptions: { target: ts.ScriptTarget.ES2022 } };
  const navigationUrl = new Function(
    `${ts.transpileModule(keys, options).outputText}${ts.transpileModule(fn, options).outputText}; return navigationUrl;`,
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

test("Inbox reads and writes its filter and search through the shared URL helper", async () => {
  const source = await read("app/Inbox.tsx");
  assert.match(
    source,
    /const INBOX_FILTERS = \["open", (?:"[a-z]+", )*"closed", "all"\] as const;/u,
  );
  assert.match(
    source,
    /readUrlEnumParam\(params, "filter", INBOX_FILTERS, "open"\)/u,
  );
  assert.match(source, /readUrlQueryParam\(params, "q", INBOX_QUERY_LENGTH\)/u);
  assert.match(
    source,
    /syncUrlViewParams\(\{ q: normalizeUrlQueryValue\(value, INBOX_QUERY_LENGTH\) \|\| null \}, "inbox"\);/u,
  );
  assert.match(
    source,
    /syncUrlViewParams\(\{ filter: next === "open" \? null : next \}, "inbox", "push"\);/u,
  );
  assert.match(
    source,
    /window\.addEventListener\("popstate", restoreUrlState\)/u,
  );
  assert.match(source, /maxLength=\{INBOX_QUERY_LENGTH\}/u);
});
