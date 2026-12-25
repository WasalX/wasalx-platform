import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readBotsSource } from "./helpers/bots-source.mjs";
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
  const constants = ["NAVIGATION_TARGET_KEYS", "VIEW_KEYS"].map((name) => {
    const variable = file.statements.find(
      (node) =>
        ts.isVariableStatement(node) &&
        node.declarationList.declarations.some(
          (item) => item.name.getText(file) === name,
        ),
    );
    assert.ok(variable, `${name} must stay in WasalXApp.tsx`);
    return variable.getText(file);
  });
  const fn = file.statements.find(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === "navigationUrl",
  );
  assert.ok(fn, "navigationUrl must stay in WasalXApp.tsx");
  const options = { compilerOptions: { target: ts.ScriptTarget.ES2022 } };
  const keysJs = ts.transpileModule(constants.join("\n"), options).outputText;
  const fnJs = ts.transpileModule(fn.getText(file), options).outputText;
  const factory = `${keysJs}${fnJs}; return navigationUrl;`;
  const navigationUrl = new Function(factory)();

  for (const key of VIEW_STATE_PARAM_KEYS) {
    assert.match(fn.getText(file), new RegExp(`"${key}"`, "u"));
    assert.match(constants[1], new RegExp(`"${key}"`, "u"));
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
  const cleanSupport = navigationUrl(
    `${origin}/app?view=support&tab=assignments&filter=failed&q=test`,
    "support",
    {},
  );
  assert.equal(cleanSupport.href, `${origin}/app?view=support`);

  // A named Settings section stays; the Settings place itself opens the section list. Both strip filter and q.
  const cleanSettings = navigationUrl(
    `${origin}/app?view=settings&tab=privacy&filter=failed&q=test`,
    "settings",
    { tab: "privacy" },
  );
  assert.equal(cleanSettings.href, `${origin}/app?view=settings&tab=privacy`);
  const settingsRoot = navigationUrl(
    `${origin}/app?view=settings&tab=privacy&filter=failed&q=test`,
    "settings",
    {},
  );
  assert.equal(settingsRoot.href, `${origin}/app?view=settings`);

  const quickJumpSettings = navigationUrl(
    `${origin}/app?view=overview`,
    "settings",
    { tab: "mailboxes" },
  );
  assert.equal(
    quickJumpSettings.href,
    `${origin}/app?view=settings&tab=mailboxes`,
  );

  const fromSettingsToAudit = navigationUrl(
    `${origin}/app?view=settings&tab=mailboxes`,
    "audit",
    {},
  );
  assert.equal(fromSettingsToAudit.href, `${origin}/app?view=audit`);

  // Audit preserves filter and q while stripping disallowed tab.
  const cleanAudit = navigationUrl(
    `${origin}/app?view=audit&tab=mailboxes&filter=all&q=team`,
    "audit",
    {},
  );
  assert.equal(cleanAudit.href, `${origin}/app?view=audit&filter=all&q=team`);

  // Team view keeps its named section and q, strips filter, and clears on switch (#1380).
  const teamKeep = navigationUrl(
    `${origin}/app?view=team&tab=accounts&q=amal&filter=stale`,
    "team",
    { tab: "accounts" },
  );
  assert.equal(teamKeep.href, `${origin}/app?view=team&q=amal&tab=accounts`);

  const fromTeamToOverview = navigationUrl(
    `${origin}/app?view=team&tab=teams&q=amal`,
    "overview",
    {},
  );
  assert.equal(fromTeamToOverview.href, `${origin}/app`);
});

test("Portal views wire guarded URL state sync safely for SSR", async () => {
  const [bot, deliveries, groups, cases, shell] = await Promise.all([
    readBotsSource(),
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

  const team = await read("app/TeamAccess.tsx");
  assert.match(team, /from "\.\/url-view-state"/u);
  assert.match(team, /if \(!isCurrentUrlView\(params, "team"\)\) return;/u);
  assert.match(
    team,
    /readUrlEnumParam\(\s*new URLSearchParams\(requested \? \{ tab: requested \} : \{\}\),\s*"tab",\s*allowed,\s*"members",?\s*\)/u,
  );
  assert.match(team, /readUrlQueryParam\(params, "q"\)/u);
  assert.match(
    team,
    /syncUrlViewParams\(\s*\{ tab: next === "members" \? null : next \},\s*"team",\s*"push",?\s*\)/u,
  );
  assert.match(
    team,
    /syncUrlViewParams\(\{ q: normalized \|\| null \}, "team"\)/u,
  );
  assert.match(team, /window\.addEventListener\("popstate", restoreUrlState\)/u);
});

test("Settings and Audit URL state round-trip, fall back cleanly, and preserve popstate isolation", () => {
  const ownerTabs = [
    "general",
    "identity",
    "security",
    "groupHistory",
    "privacy",
    "mailboxes",
  ];
  const supervisorTabs = ["general", "identity", "security", "groupHistory"];
  const auditFilters = ["relevant", "all"];

  // Settings tab validation + unknown/unauthorized fallback.
  assert.equal(
    readUrlEnumParam("?view=settings&tab=mailboxes", "tab", ownerTabs, "general"),
    "mailboxes",
  );
  assert.equal(
    readUrlEnumParam("?view=settings&tab=privacy", "tab", ownerTabs, "general"),
    "privacy",
  );
  assert.equal(
    readUrlEnumParam(
      "?view=settings&tab=mailboxes",
      "tab",
      supervisorTabs,
      "general",
    ),
    "general",
  );
  assert.equal(
    readUrlEnumParam(
      "?view=settings&tab=unknown",
      "tab",
      ownerTabs,
      "general",
    ),
    "general",
  );

  // Audit filter + q validation + unknown fallback.
  assert.equal(
    readUrlEnumParam("?view=audit&filter=all&q=team", "filter", auditFilters, "relevant"),
    "all",
  );
  assert.equal(
    readUrlEnumParam("?view=audit&filter=unknown", "filter", auditFilters, "relevant"),
    "relevant",
  );
  assert.equal(readUrlQueryParam("?view=audit&filter=all&q=%20team%20", "q"), "team");

  withMockWindow(
    `${origin}/app?view=settings`,
    { wasalxView: "settings" },
    ({ replaceCalls, triggerPopstate, getHref }) => {
      let settingsTab = "general";
      let auditFilter = "relevant";
      let auditQuery = "";

      window.addEventListener("popstate", () => {
        const search = readWindowSearch();
        if (!isCurrentUrlView(search, "settings")) return;
        const params = new URLSearchParams(search);
        const next = readUrlEnumParam(params, "tab", ownerTabs, "general");
        settingsTab = next;
        if (params.has("tab") && next === "general") {
          syncUrlViewParams({ tab: null }, "settings");
        }
      });

      window.addEventListener("popstate", () => {
        const search = readWindowSearch();
        const params = new URLSearchParams(search);
        if (!isCurrentUrlView(params, "audit")) return;
        const nextFilter = readUrlEnumParam(
          params,
          "filter",
          auditFilters,
          "relevant",
        );
        const nextQuery = readUrlQueryParam(params, "q");
        auditFilter = nextFilter;
        auditQuery = nextQuery;
        const cleanup = {};
        if (params.has("filter") && nextFilter === "relevant") {
          cleanup.filter = null;
        }
        if (params.has("q") && !nextQuery) cleanup.q = null;
        if (Object.keys(cleanup).length) syncUrlViewParams(cleanup, "audit");
      });

      // Round-trip Settings tab=mailboxes and persist across reload.
      assert.equal(syncUrlViewParams({ tab: "mailboxes" }, "settings"), true);
      assert.equal(getHref(), `${origin}/app?view=settings&tab=mailboxes`);
      assert.equal(
        readUrlEnumParam(readWindowSearch(), "tab", ownerTabs, "general"),
        "mailboxes",
      );

      // Audit cannot clobber Settings params while on Settings.
      assert.equal(
        syncUrlViewParams({ filter: "all", q: "team" }, "audit"),
        false,
      );
      assert.equal(getHref(), `${origin}/app?view=settings&tab=mailboxes`);

      // Popstate Settings -> Audit preserves Audit filter & q.
      const auditHref = `${origin}/app?view=audit&filter=all&q=security`;
      const beforeAuditPop = replaceCalls.length;
      triggerPopstate(auditHref);
      assert.equal(getHref(), auditHref);
      assert.equal(auditFilter, "all");
      assert.equal(auditQuery, "security");
      assert.equal(replaceCalls.length, beforeAuditPop);

      // Popstate Audit -> Settings with unknown tab cleans to default General.
      triggerPopstate(`${origin}/app?view=settings&tab=invalid`);
      assert.equal(settingsTab, "general");
      assert.equal(getHref(), `${origin}/app?view=settings`);

      // Popstate Settings -> Audit with unknown filter & blank q cleans URL.
      triggerPopstate(`${origin}/app?view=audit&filter=bogus&q=%20%20`);
      assert.equal(auditFilter, "relevant");
      assert.equal(auditQuery, "");
      assert.equal(getHref(), `${origin}/app?view=audit`);
    },
  );
});

test("Customer email is a Settings section with RBAC, and older section links open the merged section", async () => {
  const [shell, settings, audit] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/TenantSettings.tsx"),
    read("app/Audit.tsx"),
  ]);

  // Customer email is passed into Settings instead of detached below .settings-grid.
  assert.doesNotMatch(
    shell,
    /<div className="settings-grid">\s*<div className="settings-mailbox">/u,
  );
  assert.match(
    shell,
    /mailboxAdministration=\{canWriteSettings \? <Suspense fallback=\{<SectionLoading \/>\}>\s*<MailboxAdministration/u,
  );
  assert.match(shell, /window\.dispatchEvent\(new Event\("wasalx:settings-tab"\)\)/u);

  // Settings gates the mailboxes section and leaves the address, menu and title to the shell.
  assert.match(settings, /from "\.\/url-view-state"/u);
  assert.match(
    settings,
    /const canManageMailboxes =\s*editable && !isPrivateDemo && Boolean\(mailboxAdministration\);/u,
  );
  assert.match(
    settings,
    /\.\.\.\(canManageMailboxes \? \(\["mailboxes"\] as const\) : \[\]\)/u,
  );
  assert.match(
    settings,
    /activeSection === "mailboxes" && canManageMailboxes/u,
  );
  assert.match(
    settings,
    /if \(!isCurrentUrlView\(search, "settings"\)\) return;/u,
  );
  assert.match(
    settings,
    /readUrlEnumParam\(params, "tab", settingsSections, "general"\)/u,
  );
  assert.match(
    settings,
    /MERGED_SECTIONS[^=]*= \{\s*identity: "security",\s*groupHistory: "privacy",?\s*\}/u,
  );
  // One menu only: the shell's. A remembered section must never override the address.
  assert.doesNotMatch(settings, /role="tab(?:list|panel)?"|sessionStorage/u);
  assert.match(settings, /window\.addEventListener\("popstate", onUrlChange\)/u);
  assert.match(
    settings,
    /window\.addEventListener\("wasalx:settings-tab", onUrlChange\)/u,
  );

  // Audit wires guarded filter & q URL sync safely for SSR and popstate.
  assert.match(audit, /from "\.\/url-view-state"/u);
  assert.match(audit, /const AUDIT_FILTERS = \["relevant", "all"\] as const;/u);
  assert.match(audit, /if \(!isCurrentUrlView\(params, "audit"\)\) return;/u);
  assert.match(
    audit,
    /readUrlEnumParam\(params, "filter", AUDIT_FILTERS, "relevant"\)/u,
  );
  assert.match(audit, /readUrlQueryParam\(params, "q"\)/u);
  assert.match(
    audit,
    /syncUrlViewParams\(\{ filter: next \? "all" : null \}, "audit"\)/u,
  );
  assert.match(
    audit,
    /syncUrlViewParams\(\{ q: normalized \|\| null \}, "audit"\)/u,
  );
  assert.match(
    audit,
    /window\.addEventListener\("popstate", restoreUrlState\)/u,
  );
});

test("Audit Trail categorizes actions, renders inline exact timestamps, clears filters, and hides decorative glyphs (#1378)", async () => {
  const [auditSource, enModule, arModule, formatModule] = await Promise.all([
    read("app/Audit.tsx"),
    import("../lib/i18n/messages/index.ts"),
    import("../lib/i18n/messages/ar/common.ts"),
    import("../lib/i18n/format.ts"),
  ]);
  const { englishMessages, arabicMessages } = enModule;
  const { arabicCommonMessages } = arModule;
  const { formatDateTime, setDisplayTimeZone } = formatModule;

  // 1. EN/AR key parity for net-new Audit filter & clear-action common keys.
  const requiredCommonKeys = [
    "common.actions.clearFilters",
  ];
  for (const key of requiredCommonKeys) {
    assert.ok(englishMessages[key]?.trim(), `Missing English key: ${key}`);
    assert.ok(arabicMessages[key]?.trim(), `Missing Arabic key: ${key}`);
    assert.ok(
      arabicCommonMessages[key]?.trim(),
      `Missing Arabic common key: ${key}`,
    );
    assert.notEqual(
      englishMessages[key],
      arabicMessages[key],
      `Arabic translation for ${key} must be localized`,
    );
  }

  for (const key of Object.keys(englishMessages).filter((name) => name.startsWith("auditLog."))) {
    assert.ok(arabicMessages[key]?.trim(), `Missing Arabic key: ${key}`);
    assert.notEqual(englishMessages[key], arabicMessages[key], `Arabic translation for ${key} must be localized`);
  }

  // 2. Transpile and test auditActionCategory and AUDIT_CATEGORY_LABELS directly from app/Audit.tsx.
  const parsed = ts.createSourceFile(
    "Audit.tsx",
    auditSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const labelsStmt = parsed.statements.find(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (decl) => decl.name.getText(parsed) === "AUDIT_CATEGORY_LABELS",
      ),
  );
  const categoryFn = parsed.statements.find(
    (node) =>
      ts.isFunctionDeclaration(node) &&
      node.name?.text === "auditActionCategory",
  );
  assert.ok(labelsStmt, "AUDIT_CATEGORY_LABELS must be defined in Audit.tsx");
  assert.ok(categoryFn, "auditActionCategory must be defined in Audit.tsx");

  const compilerOptions = { target: ts.ScriptTarget.ES2022 };
  const labelsJs = ts.transpileModule(
    labelsStmt.getText(parsed).replace(/^export /u, ""),
    { compilerOptions },
  ).outputText;
  const categoryJs = ts.transpileModule(
    categoryFn.getText(parsed).replace(/^export /u, ""),
    { compilerOptions },
  ).outputText;
  const { AUDIT_CATEGORY_LABELS, auditActionCategory } = new Function(
    `${labelsJs}\n${categoryJs}\nreturn { AUDIT_CATEGORY_LABELS, auditActionCategory };`,
  )();

  for (const [category, key] of Object.entries(AUDIT_CATEGORY_LABELS)) {
    assert.ok(
      englishMessages[key]?.trim(),
      `Missing English label for category ${category}: ${key}`,
    );
    assert.ok(
      arabicMessages[key]?.trim(),
      `Missing Arabic label for category ${category}: ${key}`,
    );
  }

  const expectedCategories = {
    "team.member_updated": "team",
    "invitation.created": "invitation",
    "support.access_approved": "support",
    "settings.updated": "settings",
    "privacy.export_requested": "privacy",
    "connection.reauth_requested": "connection",
    "connection.meta_number_released": "connection",
    "waha.session_started": "connection",
    "meta_signup.started": "connection",
    "group_workspace.ticket_linked": "group",
    "client_routing.updated": "routing",
    "routing.updated": "routing",
    "rule.published": "rule",
    "bot_flow.updated": "bot",
    "conversation.created": "bot",
    "bot_action.created": "plugin",
    "case.linked": "case",
    "delivery.retry_scheduled": "delivery",
    "review.resolved": "review",
    "zammad.sync_updated": "workspaceIntegration",
    "audit.exported": "audit",
    "workspace_email.route_pinned": "workspace",
    "unknown.updated": "workspace",
    "__proto__.test": "workspace",
    "": "workspace",
  };
  for (const [action, expected] of Object.entries(expectedCategories)) {
    assert.equal(
      auditActionCategory(action),
      expected,
      `Expected ${action} to map to ${expected}`,
    );
  }
  assert.equal(auditActionCategory(null), "workspace");
  assert.equal(auditActionCategory(undefined), "workspace");

  // 3. Category filter dropdown, combined filtering, and one-click Clear filters in no-matches Empty state.
  assert.match(
    auditSource,
    /<label className="filter-select">\s*<span className="sr-only">\{t\("auditLog\.areaLabel"\)\}<\/span>\s*<select value=\{activeCategory\}/u,
  );
  assert.match(
    auditSource,
    /<option value="all">\{t\("auditLog\.allAreas"\)\}<\/option>/u,
  );
  assert.match(auditSource, /availableCategories\.map\(\(category\) =>/u);
  assert.match(
    auditSource,
    /activeCategory === "all" \|\| auditActionCategory\(row\.action\) === activeCategory/u,
  );
  assert.match(
    auditSource,
    /const clearFilters = \(\) => \{\s*setQuery\(""\);\s*setCategoryFilter\("all"\);\s*\};/u,
  );
  assert.match(
    auditSource,
    /action=\{entries\.length && hasActiveFilters \? <Button onClick=\{clearFilters\}>\{t\("common\.actions\.clearFilters"\)\}<\/Button> : undefined\}/u,
  );

  // 4. Every row keeps its exact timestamp under a day heading (SSR-safe + localized EN/AR).
  assert.match(auditSource, /\bexactTime\b/u);
  assert.match(
    auditSource,
    /const exactTimestamp = exactTime\(row\.created_at, locale, ""\);/u,
  );
  assert.match(
    auditSource,
    /\{exactTimestamp \? <time dateTime=\{new Date\(String\(row\.created_at\)\)\.toISOString\(\)\} title=\{exactTimestamp\}>\{formatDateTime\(String\(row\.created_at\), locale, \{ timeStyle: "short" \}\)\}<\/time> : null\}/u,
  );
  const dayFn = parsed.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "auditDay",
  );
  assert.ok(dayFn, "auditDay must be defined in Audit.tsx");
  const auditDay = new Function(
    "formatDateTime",
    `${ts.transpileModule(dayFn.getText(parsed), { compilerOptions }).outputText};return auditDay;`,
  )(formatDateTime);
  setDisplayTimeZone(null);
  try {
    // No day is claimed before the reader's zone is known, or for an unreadable time.
    assert.equal(auditDay("2026-12-07T22:30:00.000Z"), "");
    setDisplayTimeZone("Asia/Riyadh");
    assert.equal(auditDay("2026-12-07T22:30:00.000Z"), "12/08/2026");
    assert.equal(auditDay(Date.parse("2026-12-07T22:30:00.000Z")), "12/08/2026");
    assert.equal(auditDay("invalid"), "");
    assert.equal(auditDay(null), "");
  } finally {
    setDisplayTimeZone(undefined);
  }
  // Raw references exist only for auditors and stay folded.
  for (const name of ["personReference", "recordReference", "detailReference"])
    assert.match(auditSource, new RegExp(`${name}: showDiagnostics && `, "u"));
  assert.match(
    auditSource,
    /references\.length \? <details className=\{styles\.technical\}>/u,
  );
  setDisplayTimeZone(null);
  try {
    assert.equal(formatDateTime("2026-12-07T12:04:00.000Z", "en"), "");
    setDisplayTimeZone("Asia/Riyadh");
    const enExact = formatDateTime("2026-12-07T12:04:00.000Z", "en");
    const arExact = formatDateTime("2026-12-07T12:04:00.000Z", "ar");
    assert.match(enExact, /Dec 7, 2026/u);
    assert.match(arExact, /٢٠٢٦/u);
    assert.notEqual(enExact, arExact);
  } finally {
    setDisplayTimeZone(undefined);
  }

  // 5. A1.5 polish: decorative audit status glyphs carry aria-hidden="true".
  assert.match(auditSource, /<span aria-hidden="true">✓<\/span>/u);
  assert.match(auditSource, /<span aria-hidden="true">!<\/span>/u);
  assert.doesNotMatch(auditSource, /<span>(?:◫|✓|!)<\/span>/u);
});
