import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import {
  MAX_URL_QUERY_LENGTH,
  VIEW_STATE_PARAM_KEYS,
  buildUpdatedViewUrl,
  normalizeUrlQueryValue,
  readUrlEnumParam,
  readUrlQueryParam,
  readWindowSearch,
  syncUrlViewParams,
} from "../app/url-view-state.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

function withMockWindow(initialHref, initialState, run) {
  const originalWindow = globalThis.window;
  let currentUrl = new URL(initialHref);
  let historyState = initialState;
  const replaceCalls = [];
  const pushCalls = [];
  globalThis.window = {
    location: {
      get href() {
        return currentUrl.href;
      },
      get pathname() {
        return currentUrl.pathname;
      },
      get search() {
        return currentUrl.search;
      },
      get hash() {
        return currentUrl.hash;
      },
    },
    history: {
      get state() {
        return historyState;
      },
      replaceState(state, title, url) {
        historyState = state;
        currentUrl = new URL(String(url), currentUrl.origin);
        replaceCalls.push({ state, title, url: String(url), href: currentUrl.href });
      },
      pushState(state, title, url) {
        historyState = state;
        currentUrl = new URL(String(url), currentUrl.origin);
        pushCalls.push({ state, title, url: String(url), href: currentUrl.href });
      },
    },
  };
  try {
    return run({
      replaceCalls,
      pushCalls,
      getHref: () => currentUrl.href,
      getState: () => historyState,
    });
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
}

test("readUrlEnumParam validates against allow-lists and falls back cleanly", () => {
  const tabs = ["flows", "assignments", "conversations", "ticket-events"];
  const deliveryFilters = ["all", "failed", "delivered", "queued"];
  const caseFilters = ["all", "open", "resolved", "detached"];

  assert.equal(readUrlEnumParam("?view=automation&tab=assignments", "tab", tabs, "flows"), "assignments");
  assert.equal(readUrlEnumParam("?view=automation&tab=ticket-events", "tab", tabs, "flows"), "ticket-events");
  assert.equal(readUrlEnumParam("?view=automation&tab=unknown", "tab", tabs, "flows"), "flows");
  assert.equal(readUrlEnumParam("?view=automation", "tab", tabs, "flows"), "flows");

  assert.equal(readUrlEnumParam("?view=deliveries&filter=failed", "filter", deliveryFilters, "all"), "failed");
  assert.equal(readUrlEnumParam("?view=deliveries&filter=queued", "filter", deliveryFilters, "all"), "queued");
  assert.equal(readUrlEnumParam("?view=deliveries&filter=FAILED", "filter", deliveryFilters, "all"), "all");
  assert.equal(readUrlEnumParam("?view=deliveries&filter=<script>", "filter", deliveryFilters, "all"), "all");

  assert.equal(readUrlEnumParam("?view=cases&filter=resolved", "filter", caseFilters, "all"), "resolved");
  assert.equal(readUrlEnumParam("?view=cases&filter=detached", "filter", caseFilters, "all"), "detached");
  assert.equal(readUrlEnumParam("?view=cases&filter=invalid", "filter", caseFilters, "all"), "all");
});

test("readUrlQueryParam and normalizeUrlQueryValue trim, strip control characters, and bound length", () => {
  assert.equal(normalizeUrlQueryValue("  billing   vip  "), "billing   vip");
  assert.equal(normalizeUrlQueryValue("   \t\n  "), "");
  assert.equal(normalizeUrlQueryValue(null), "");
  assert.equal(normalizeUrlQueryValue(undefined), "");
  assert.equal(normalizeUrlQueryValue("مجموعة الدعم\u0000\u0007"), "مجموعة الدعم");
  assert.equal(readUrlQueryParam("?view=groups&q=%20%D8%A7%D9%84%D8%AF%D8%B9%D9%85%20"), "الدعم");

  const oversized = "أ".repeat(MAX_URL_QUERY_LENGTH + 45);
  assert.equal(Array.from(normalizeUrlQueryValue(oversized)).length, MAX_URL_QUERY_LENGTH);

  const emojiOversized = "🚀".repeat(MAX_URL_QUERY_LENGTH + 10);
  assert.equal(Array.from(normalizeUrlQueryValue(emojiOversized)).length, MAX_URL_QUERY_LENGTH);
});

test("buildUpdatedViewUrl preserves unrelated params and deletes defaults", () => {
  const withTab = buildUpdatedViewUrl("https://portal.example.test/app?view=automation#section", {
    tab: "assignments",
  });
  assert.equal(withTab.href, "https://portal.example.test/app?view=automation&tab=assignments#section");

  const backToDefault = buildUpdatedViewUrl(withTab.href, { tab: null });
  assert.equal(backToDefault.href, "https://portal.example.test/app?view=automation#section");

  const deliveryWithDrawer = buildUpdatedViewUrl(
    "https://portal.example.test/app?view=deliveries&delivery=12000000-0000-4000-8000-000000000001",
    { filter: "failed" },
  );
  assert.equal(deliveryWithDrawer.searchParams.get("view"), "deliveries");
  assert.equal(deliveryWithDrawer.searchParams.get("delivery"), "12000000-0000-4000-8000-000000000001");
  assert.equal(deliveryWithDrawer.searchParams.get("filter"), "failed");

  const clearedQuery = buildUpdatedViewUrl("https://portal.example.test/app?view=groups&q=billing&filter=conn-1", {
    q: "",
  });
  assert.equal(clearedQuery.href, "https://portal.example.test/app?view=groups&filter=conn-1");
});

test("syncUrlViewParams and readWindowSearch are SSR-safe when window is undefined", () => {
  assert.equal(typeof globalThis.window, "undefined");
  assert.equal(readWindowSearch(), "");
  assert.equal(syncUrlViewParams({ tab: "assignments" }), false);
});

test("syncUrlViewParams uses replaceState, preserves history state, and persists across reload/locale switch", () => {
  withMockWindow(
    "https://portal.example.test/app?view=automation",
    { wasalxView: "automation" },
    ({ replaceCalls, pushCalls, getHref, getState }) => {
      assert.equal(syncUrlViewParams({ tab: "assignments" }), true);
      assert.equal(getHref(), "https://portal.example.test/app?view=automation&tab=assignments");
      assert.deepEqual(getState(), { wasalxView: "automation" });
      assert.equal(replaceCalls.length, 1);
      assert.equal(pushCalls.length, 0);

      // No-op when URL already reflects the same state.
      assert.equal(syncUrlViewParams({ tab: "assignments" }), false);
      assert.equal(replaceCalls.length, 1);

      // Simulate document reload (including EN<->AR LocaleSwitcher reloadCurrentDocument):
      const reloadedTab = readUrlEnumParam(
        readWindowSearch(),
        "tab",
        ["flows", "assignments", "conversations", "ticket-events"],
        "flows",
      );
      assert.equal(reloadedTab, "assignments");

      // Returning to default removes the param so the URL stays clean.
      assert.equal(syncUrlViewParams({ tab: null }), true);
      assert.equal(getHref(), "https://portal.example.test/app?view=automation");
    },
  );
});

test("WasalXApp navigationUrl cleans stale view-state params on view switch and preserves active view params", async () => {
  const source = await read("app/WasalXApp.tsx");
  const file = ts.createSourceFile("WasalXApp.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const variable = file.statements.find(
    (node) =>
      ts.isVariableStatement(node)
      && node.declarationList.declarations.some((item) => item.name.getText(file) === "NAVIGATION_TARGET_KEYS"),
  );
  const fn = file.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "navigationUrl",
  );
  assert.ok(variable, "NAVIGATION_TARGET_KEYS must remain declared in WasalXApp.tsx");
  assert.ok(fn, "navigationUrl must remain declared in WasalXApp.tsx");
  const compiled =
    ts.transpileModule(variable.getText(file), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    + ts.transpileModule(fn.getText(file), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const navigationUrl = new Function(`${compiled}; return navigationUrl;`)();

  for (const key of VIEW_STATE_PARAM_KEYS) {
    assert.match(fn.getText(file), new RegExp(`"${key}"`, "u"));
  }

  // Switching views clears tab, filter, and q so params never leak into unrelated views.
  const fromAutomation = navigationUrl(
    "https://portal.example.test/app?view=automation&tab=assignments",
    "deliveries",
    {},
  );
  assert.equal(fromAutomation.href, "https://portal.example.test/app?view=deliveries");

  const fromDeliveries = navigationUrl(
    "https://portal.example.test/app?view=deliveries&filter=failed",
    "cases",
    {},
  );
  assert.equal(fromDeliveries.href, "https://portal.example.test/app?view=cases");

  const fromGroupsToOverview = navigationUrl(
    "https://portal.example.test/app?view=groups&q=billing&filter=12000000-0000-4000-8000-000000000001",
    "overview",
    {},
  );
  assert.equal(fromGroupsToOverview.href, "https://portal.example.test/app");

  // Staying on Deliveries while opening/closing a delivery drawer preserves filter.
  const deliveryId = "12000000-0000-4000-8000-000000000009";
  const openDrawer = navigationUrl(
    "https://portal.example.test/app?view=deliveries&filter=failed",
    "deliveries",
    { delivery: deliveryId },
  );
  assert.equal(openDrawer.searchParams.get("filter"), "failed");
  assert.equal(openDrawer.searchParams.get("delivery"), deliveryId);

  const closeDrawer = navigationUrl(openDrawer.href, "deliveries", {});
  assert.equal(closeDrawer.searchParams.get("filter"), "failed");
  assert.equal(closeDrawer.searchParams.get("delivery"), null);

  // Switching Deliveries to Operator Review removes delivery-list filter.
  const reviewWorkspace = navigationUrl(
    "https://portal.example.test/app?view=deliveries&filter=failed",
    "deliveries",
    { workspace: "review" },
  );
  assert.equal(reviewWorkspace.searchParams.get("workspace"), "review");
  assert.equal(reviewWorkspace.searchParams.get("filter"), null);

  // Unrelated views strip disallowed view-state params even without a view transition.
  const cleanSettings = navigationUrl(
    "https://portal.example.test/app?view=settings&tab=assignments&filter=failed&q=test",
    "settings",
    {},
  );
  assert.equal(cleanSettings.href, "https://portal.example.test/app?view=settings");
});

test("Workflows, Deliveries, Groups, Cases, and WasalXApp wire URL state sync without SSR hydration reads", async () => {
  const [bot, deliveries, groups, cases, shell] = await Promise.all([
    read("app/BotAutomation.tsx"),
    read("app/Deliveries.tsx"),
    read("app/Groups.tsx"),
    read("app/CaseLifecycle.tsx"),
    read("app/WasalXApp.tsx"),
  ]);

  assert.match(bot, /from "\.\/url-view-state"/u);
  assert.match(bot, /const \[tab, setTab\] = useState<Tab>\("flows"\)/u);
  assert.match(bot, /readUrlEnumParam\(search, "tab", BOT_TABS, "flows"\)/u);
  assert.match(bot, /syncUrlViewParams\(\{ tab: next === "flows" \? null : next \}\)/u);
  assert.match(bot, /window\.addEventListener\("popstate", restoreTab\)/u);

  assert.match(deliveries, /from "\.\/url-view-state"/u);
  assert.match(deliveries, /const \[filter, setFilter\] = useState<DeliveryFilter>\("all"\)/u);
  assert.match(deliveries, /readUrlEnumParam\(search, "filter", DELIVERY_FILTERS, "all"\)/u);
  assert.match(deliveries, /syncUrlViewParams\(\{ filter: next === "all" \? null : next \}\)/u);
  assert.match(deliveries, /window\.addEventListener\("popstate", restoreFilter\)/u);

  assert.match(groups, /from "\.\/url-view-state"/u);
  assert.match(groups, /readUrlQueryParam\(search, "q"\)/u);
  assert.match(groups, /readUrlEnumParam\(search, "filter", allowed, "all"\)/u);
  assert.match(groups, /syncUrlViewParams\(\{ q: normalized \|\| null \}\)/u);
  assert.match(groups, /syncUrlViewParams\(\{ filter: next === "all" \? null : next \}\)/u);

  assert.match(cases, /from "\.\/url-view-state"/u);
  assert.match(cases, /readUrlEnumParam\(params, "filter", CASE_FILTER_VALUES, "all"\)/u);
  assert.match(cases, /readUrlQueryParam\(params, "q"\)/u);
  assert.match(cases, /syncUrlViewParams\(\{ filter: next === "ALL" \? null : next\.toLowerCase\(\) \}\)/u);
  assert.match(cases, /window\.addEventListener\("popstate", restoreUrlState\)/u);

  assert.match(shell, /from "\.\/url-view-state"/u);
  assert.match(shell, /setQuery\(next === "groups" \? readUrlQueryParam\(url\.searchParams, "q"\) : ""\)/u);
  assert.match(shell, /if \(viewChanged\) setQuery\(""\)/u);
});
