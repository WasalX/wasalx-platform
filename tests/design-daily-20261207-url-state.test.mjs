import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import {
  MAX_URL_QUERY_LENGTH,
  VIEW_STATE_PARAM_KEYS,
  buildUpdatedViewUrl,
  isCurrentUrlView,
  normalizeUrlQueryValue,
  readUrlEnumParam,
  readUrlQueryParam,
  readWindowSearch,
  syncUrlViewParams,
} from "../app/url-view-state.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");
const origin = "https://portal.example.test";

function withMockWindow(initialHref, initialState, run) {
  const originalWindow = globalThis.window;
  let currentUrl = new URL(initialHref);
  let historyState = initialState;
  const replaceCalls = [];
  const pushCalls = [];
  const listeners = new Map();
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
        replaceCalls.push({
          state,
          title,
          url: String(url),
          href: currentUrl.href,
        });
      },
      pushState(state, title, url) {
        historyState = state;
        currentUrl = new URL(String(url), currentUrl.origin);
        pushCalls.push({
          state,
          title,
          url: String(url),
          href: currentUrl.href,
        });
      },
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  const triggerPopstate = (nextHref) => {
    currentUrl = new URL(nextHref, currentUrl.origin);
    for (const listener of [...(listeners.get("popstate") ?? [])]) {
      listener();
    }
  };
  try {
    return run({
      replaceCalls,
      pushCalls,
      triggerPopstate,
      getHref: () => currentUrl.href,
      getState: () => historyState,
    });
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
}

test("readUrlEnumParam validates allow-lists and falls back cleanly", () => {
  const tabs = ["flows", "assignments", "conversations", "ticket-events"];
  const deliveryFilters = ["all", "failed", "delivered", "queued"];
  const caseFilters = ["all", "open", "resolved", "detached"];

  const tab = (search) => readUrlEnumParam(search, "tab", tabs, "flows");
  assert.equal(tab("?view=automation&tab=assignments"), "assignments");
  assert.equal(tab("?view=automation&tab=ticket-events"), "ticket-events");
  assert.equal(tab("?view=automation&tab=unknown"), "flows");
  assert.equal(tab("?view=automation"), "flows");

  const delivery = (search) =>
    readUrlEnumParam(search, "filter", deliveryFilters, "all");
  assert.equal(delivery("?view=deliveries&filter=failed"), "failed");
  assert.equal(delivery("?view=deliveries&filter=queued"), "queued");
  assert.equal(delivery("?view=deliveries&filter=FAILED"), "all");
  assert.equal(delivery("?view=deliveries&filter=<script>"), "all");

  const cases = (search) =>
    readUrlEnumParam(search, "filter", caseFilters, "all");
  assert.equal(cases("?view=cases&filter=resolved"), "resolved");
  assert.equal(cases("?view=cases&filter=detached"), "detached");
  assert.equal(cases("?view=cases&filter=invalid"), "all");
});

test("isCurrentUrlView checks active view with overview default", () => {
  const isView = isCurrentUrlView;
  assert.equal(isView("", "overview"), true);
  assert.equal(isView("?view=overview", "overview"), true);
  assert.equal(isView("?view=deliveries&filter=failed", "deliveries"), true);
  assert.equal(isView("?view=cases&filter=open", "deliveries"), false);
  assert.equal(isView("?view=cases&q=vip", "groups"), false);
  assert.equal(isView("?view=automation&tab=flows", "automation"), true);
});

test("readUrlQueryParam trims, strips control chars, and bounds length", () => {
  assert.equal(normalizeUrlQueryValue("  billing   vip  "), "billing   vip");
  assert.equal(normalizeUrlQueryValue("   \t\n  "), "");
  assert.equal(normalizeUrlQueryValue(null), "");
  assert.equal(normalizeUrlQueryValue(undefined), "");
  assert.equal(
    normalizeUrlQueryValue("مجموعة الدعم\u0000\u0007\u0080\u0085\u009f"),
    "مجموعة الدعم",
  );
  const arabicSearch = "?view=groups&q=%20%D8%A7%D9%84%D8%AF%D8%B9%D9%85%20";
  assert.equal(readUrlQueryParam(arabicSearch), "الدعم");

  const oversized = "أ".repeat(MAX_URL_QUERY_LENGTH + 45);
  assert.equal(
    Array.from(normalizeUrlQueryValue(oversized)).length,
    MAX_URL_QUERY_LENGTH,
  );

  const emojiOversized = "🚀".repeat(MAX_URL_QUERY_LENGTH + 10);
  assert.equal(
    Array.from(normalizeUrlQueryValue(emojiOversized)).length,
    MAX_URL_QUERY_LENGTH,
  );
});

test("buildUpdatedViewUrl keeps unrelated params and drops defaults", () => {
  const base = `${origin}/app?view=automation#section`;
  const withTab = buildUpdatedViewUrl(base, { tab: "assignments" });
  assert.equal(
    withTab.href,
    `${origin}/app?view=automation&tab=assignments#section`,
  );

  const backToDefault = buildUpdatedViewUrl(withTab.href, { tab: null });
  assert.equal(backToDefault.href, base);

  const deliveryId = "12000000-0000-4000-8000-000000000001";
  const deliveryWithDrawer = buildUpdatedViewUrl(
    `${origin}/app?view=deliveries&delivery=${deliveryId}`,
    { filter: "failed" },
  );
  assert.equal(deliveryWithDrawer.searchParams.get("view"), "deliveries");
  assert.equal(deliveryWithDrawer.searchParams.get("delivery"), deliveryId);
  assert.equal(deliveryWithDrawer.searchParams.get("filter"), "failed");

  const clearedQuery = buildUpdatedViewUrl(
    `${origin}/app?view=groups&q=billing&filter=conn-1`,
    { q: "" },
  );
  assert.equal(clearedQuery.href, `${origin}/app?view=groups&filter=conn-1`);
});

test("syncUrlViewParams and readWindowSearch are SSR-safe", () => {
  assert.equal(typeof globalThis.window, "undefined");
  assert.equal(readWindowSearch(), "");
  assert.equal(syncUrlViewParams({ tab: "assignments" }, "automation"), false);
});

test("syncUrlViewParams uses replaceState and persists across reload", () => {
  const tabs = ["flows", "assignments", "conversations", "ticket-events"];
  withMockWindow(
    `${origin}/app?view=automation`,
    { wasalxView: "automation" },
    ({ replaceCalls, pushCalls, getHref, getState }) => {
      assert.equal(
        syncUrlViewParams({ tab: "assignments" }, "automation"),
        true,
      );
      assert.equal(getHref(), `${origin}/app?view=automation&tab=assignments`);
      assert.deepEqual(getState(), { wasalxView: "automation" });
      assert.equal(replaceCalls.length, 1);
      assert.equal(pushCalls.length, 0);

      // View-guarded write is ignored when URL points at another view.
      assert.equal(
        syncUrlViewParams({ filter: "failed" }, "deliveries"),
        false,
      );
      assert.equal(getHref(), `${origin}/app?view=automation&tab=assignments`);
      assert.equal(replaceCalls.length, 1);

      // No-op when URL already reflects the same state.
      assert.equal(
        syncUrlViewParams({ tab: "assignments" }, "automation"),
        false,
      );
      assert.equal(replaceCalls.length, 1);

      // Simulate document reload (including EN<->AR locale switch):
      const reloadedTab = readUrlEnumParam(
        readWindowSearch(),
        "tab",
        tabs,
        "flows",
      );
      assert.equal(reloadedTab, "assignments");

      // Returning to default removes the param so the URL stays clean.
      assert.equal(syncUrlViewParams({ tab: null }, "automation"), true);
      assert.equal(getHref(), `${origin}/app?view=automation`);
    },
  );
});

test("cross-view popstate keeps destination params and shell query", () => {
  const connId = "12000000-0000-4000-8000-000000000001";
  const deliveryFilters = ["all", "failed", "delivered", "queued"];
  const caseFilters = ["all", "open", "resolved", "detached"];
  const botTabs = ["flows", "assignments", "conversations", "ticket-events"];

  withMockWindow(
    `${origin}/app?view=deliveries&filter=failed`,
    { wasalxView: "deliveries" },
    ({ replaceCalls, triggerPopstate, getHref }) => {
      let shellQuery = "";
      let deliveryFilter = "failed";
      let groupFilter = "all";
      let caseFilter = "all";
      let botTab = "flows";

      // Register shell restore first, then all 4 view listeners as if outgoing
      // views are still mounted when window dispatches popstate synchronously.
      window.addEventListener("popstate", () => {
        const params = new URLSearchParams(readWindowSearch());
        const nextView = params.get("view") ?? "overview";
        shellQuery =
          nextView === "groups" ? readUrlQueryParam(params, "q") : "";
      });
      window.addEventListener("popstate", () => {
        const params = new URLSearchParams(readWindowSearch());
        if (!isCurrentUrlView(params, "deliveries")) return;
        const inReview =
          params.get("workspace") === "review" || params.has("review");
        const next = inReview
          ? "all"
          : readUrlEnumParam(params, "filter", deliveryFilters, "all");
        deliveryFilter = next;
        if (!inReview && params.has("filter") && next === "all") {
          syncUrlViewParams({ filter: null }, "deliveries");
        }
      });
      window.addEventListener("popstate", () => {
        const search = readWindowSearch();
        if (!isCurrentUrlView(search, "groups")) return;
        const nextQuery = readUrlQueryParam(search, "q");
        shellQuery = nextQuery;
        const nextConn = readUrlEnumParam(
          search,
          "filter",
          ["all", connId],
          "all",
        );
        groupFilter = nextConn;
        if (new URLSearchParams(search).has("filter") && nextConn === "all") {
          syncUrlViewParams({ filter: null }, "groups");
        }
      });
      window.addEventListener("popstate", () => {
        const params = new URLSearchParams(readWindowSearch());
        if (!isCurrentUrlView(params, "cases")) return;
        const next = readUrlEnumParam(params, "filter", caseFilters, "all");
        caseFilter = next;
        if (params.has("filter") && next === "all") {
          syncUrlViewParams({ filter: null }, "cases");
        }
      });
      window.addEventListener("popstate", () => {
        const search = readWindowSearch();
        if (!isCurrentUrlView(search, "automation")) return;
        const next = readUrlEnumParam(search, "tab", botTabs, "flows");
        botTab = next;
        if (new URLSearchParams(search).has("tab") && next === "flows") {
          syncUrlViewParams({ tab: null }, "automation");
        }
      });

      // Deliveries -> Cases: Deliveries must not strip Cases filter=open or q.
      const casesHref = `${origin}/app?view=cases&filter=open&q=vip`;
      triggerPopstate(casesHref);
      assert.equal(getHref(), casesHref);
      assert.equal(caseFilter, "open");
      assert.equal(shellQuery, "");
      assert.equal(replaceCalls.length, 0);

      // Cases -> Groups: Cases/Deliveries must not strip Groups conn filter.
      const groupsHref = `${origin}/app?view=groups&filter=${connId}&q=billing`;
      triggerPopstate(groupsHref);
      assert.equal(getHref(), groupsHref);
      assert.equal(groupFilter, connId);
      assert.equal(shellQuery, "billing");
      assert.equal(replaceCalls.length, 0);

      // Groups -> Cases: Groups must not leak Cases q into shared shellQuery.
      triggerPopstate(casesHref);
      assert.equal(getHref(), casesHref);
      assert.equal(shellQuery, "");
      assert.equal(replaceCalls.length, 0);

      // Cases -> Deliveries (after review workspace): uses live URL params.
      const reviewHref = `${origin}/app?view=deliveries&workspace=review`;
      triggerPopstate(reviewHref);
      assert.equal(deliveryFilter, "all");
      const failedHref = `${origin}/app?view=deliveries&filter=failed`;
      triggerPopstate(failedHref);
      assert.equal(getHref(), failedHref);
      assert.equal(deliveryFilter, "failed");

      // Deliveries -> Automation: preserves tab=assignments.
      const botHref = `${origin}/app?view=automation&tab=assignments`;
      triggerPopstate(botHref);
      assert.equal(getHref(), botHref);
      assert.equal(botTab, "assignments");
      assert.equal(replaceCalls.length, 0);
    },
  );
});

test("navigationUrl cleans stale view-state params on switch", async () => {
  const source = await read("app/WasalXApp.tsx");
  const file = ts.createSourceFile(
    "WasalXApp.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const variable = file.statements.find(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (item) => item.name.getText(file) === "NAVIGATION_TARGET_KEYS",
      ),
  );
  const fn = file.statements.find(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === "navigationUrl",
  );
  assert.ok(variable, "NAVIGATION_TARGET_KEYS must stay in WasalXApp.tsx");
  assert.ok(fn, "navigationUrl must stay in WasalXApp.tsx");
  const options = { compilerOptions: { target: ts.ScriptTarget.ES2022 } };
  const keysJs = ts.transpileModule(variable.getText(file), options).outputText;
  const fnJs = ts.transpileModule(fn.getText(file), options).outputText;
  const factory = `${keysJs}${fnJs}; return navigationUrl;`;
  const navigationUrl = new Function(factory)();

  for (const key of VIEW_STATE_PARAM_KEYS) {
    assert.match(fn.getText(file), new RegExp(`"${key}"`, "u"));
  }

  // Switching views clears tab, filter, and q so params never leak.
  const fromAutomation = navigationUrl(
    `${origin}/app?view=automation&tab=assignments`,
    "deliveries",
    {},
  );
  assert.equal(fromAutomation.href, `${origin}/app?view=deliveries`);

  const fromDeliveries = navigationUrl(
    `${origin}/app?view=deliveries&filter=failed`,
    "cases",
    {},
  );
  assert.equal(fromDeliveries.href, `${origin}/app?view=cases`);

  const connId = "12000000-0000-4000-8000-000000000001";
  const fromGroupsToOverview = navigationUrl(
    `${origin}/app?view=groups&q=billing&filter=${connId}`,
    "overview",
    {},
  );
  assert.equal(fromGroupsToOverview.href, `${origin}/app`);

  // Opening/closing a delivery drawer on Deliveries preserves filter.
  const deliveryId = "12000000-0000-4000-8000-000000000009";
  const openDrawer = navigationUrl(
    `${origin}/app?view=deliveries&filter=failed`,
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
    `${origin}/app?view=deliveries&filter=failed`,
    "deliveries",
    { workspace: "review" },
  );
  assert.equal(reviewWorkspace.searchParams.get("workspace"), "review");
  assert.equal(reviewWorkspace.searchParams.get("filter"), null);

  // Direct review target also clears delivery-list filter without workspace.
  const reviewId = "12000000-0000-4000-8000-000000000010";
  const directReview = navigationUrl(
    `${origin}/app?view=deliveries&filter=failed`,
    "deliveries",
    { review: reviewId },
  );
  assert.equal(directReview.searchParams.get("review"), reviewId);
  assert.equal(directReview.searchParams.get("filter"), null);

  // Unrelated views strip disallowed view-state params.
  const cleanSettings = navigationUrl(
    `${origin}/app?view=settings&tab=assignments&filter=failed&q=test`,
    "settings",
    {},
  );
  assert.equal(cleanSettings.href, `${origin}/app?view=settings`);
});

test("Portal views wire guarded URL state sync safely for SSR", async () => {
  const [bot, deliveries, groups, cases, shell] = await Promise.all([
    read("app/BotAutomation.tsx"),
    read("app/Deliveries.tsx"),
    read("app/Groups.tsx"),
    read("app/CaseLifecycle.tsx"),
    read("app/WasalXApp.tsx"),
  ]);

  assert.match(bot, /from "\.\/url-view-state"/u);
  assert.match(bot, /const \[tab, setTab\] = useState<Tab>\("flows"\)/u);
  assert.match(
    bot,
    /if \(!isCurrentUrlView\(search, "automation"\)\) return;/u,
  );
  assert.match(bot, /readUrlEnumParam\(search, "tab", BOT_TABS, "flows"\)/u);
  assert.match(
    bot,
    /syncUrlViewParams\(\{ tab: next === "flows" \? null : next \}, "automation"\)/u,
  );
  assert.match(bot, /window\.addEventListener\("popstate", restoreTab\)/u);

  assert.match(deliveries, /from "\.\/url-view-state"/u);
  assert.match(
    deliveries,
    /const \[filter, setFilter\] = useState<DeliveryFilter>\("all"\)/u,
  );
  assert.match(
    deliveries,
    /if \(!isCurrentUrlView\(params, "deliveries"\)\) return;/u,
  );
  assert.match(
    deliveries,
    /params\.get\("workspace"\) === "review" \|\| params\.has\("review"\)/u,
  );
  assert.match(
    deliveries,
    /readUrlEnumParam\(params, "filter", DELIVERY_FILTERS, "all"\)/u,
  );
  assert.match(
    deliveries,
    /syncUrlViewParams\(\{ filter: next === "all" \? null : next \}, "deliveries"\)/u,
  );
  assert.match(
    deliveries,
    /window\.addEventListener\("popstate", restoreFilter\)/u,
  );

  assert.match(groups, /from "\.\/url-view-state"/u);
  assert.match(groups, /JSON\.stringify\(connectionIds\)/u);
  assert.match(groups, /if \(!isCurrentUrlView\(search, "groups"\)\) return;/u);
  assert.match(groups, /readUrlQueryParam\(search, "q"\)/u);
  assert.match(groups, /readUrlEnumParam\(search, "filter", allowed, "all"\)/u);
  assert.match(
    groups,
    /syncUrlViewParams\(\{ q: normalized \|\| null \}, "groups"\)/u,
  );
  assert.match(
    groups,
    /syncUrlViewParams\(\{ filter: next === "all" \? null : next \}, "groups"\)/u,
  );

  assert.match(cases, /from "\.\/url-view-state"/u);
  assert.match(cases, /if \(!isCurrentUrlView\(params, "cases"\)\) return;/u);
  assert.match(
    cases,
    /readUrlEnumParam\(params, "filter", CASE_FILTER_VALUES, "all"\)/u,
  );
  assert.match(cases, /readUrlQueryParam\(params, "q"\)/u);
  assert.match(
    cases,
    /filter: next === "ALL" \? null : next\.toLowerCase\(\)/u,
  );
  assert.match(
    cases,
    /window\.addEventListener\("popstate", restoreUrlState\)/u,
  );

  assert.match(shell, /from "\.\/url-view-state"/u);
  assert.match(
    shell,
    /setQuery\(next === "groups" \? readUrlQueryParam\(url\.searchParams, "q"\) : ""\)/u,
  );
  assert.match(shell, /if \(viewChanged\) setQuery\(""\)/u);
});
