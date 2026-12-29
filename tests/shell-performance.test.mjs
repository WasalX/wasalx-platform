import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  isWorkingWorkspace,
  shouldPollShellWaiting,
  workspaceHealthForReads,
} from "../app/shell-waiting.ts";
import {
  chunkKeysForTenantView,
  createChunkPrefetcher,
  createDashboardScopeCache,
  createWorkspaceFeaturesCache,
  dashboardScopeCache,
  invalidateShellCaches,
  runParallelShellRefresh,
  workspaceFeaturesCache,
} from "../app/view-prefetch.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("shell waiting refresh avoids repeated 503s for an unlinked workspace", () => {
  assert.equal(isWorkingWorkspace("none"), false);
  assert.equal(isWorkingWorkspace("stale"), false);
  assert.equal(isWorkingWorkspace("attention"), false);
  assert.equal(isWorkingWorkspace("working"), true);
  assert.equal(
    shouldPollShellWaiting({
      canReadInbox: false,
      view: "automation",
      workspaceHealth: "working",
    }),
    false,
  );
  assert.equal(
    shouldPollShellWaiting({
      canReadInbox: true,
      view: "overview",
      workspaceHealth: "working",
    }),
    false,
  );
  assert.equal(
    shouldPollShellWaiting({
      canReadInbox: true,
      view: "automation",
      workspaceHealth: "none",
    }),
    false,
  );
  assert.equal(
    shouldPollShellWaiting({
      canReadInbox: true,
      view: "settings",
      workspaceHealth: "attention",
    }),
    false,
  );
  assert.equal(
    shouldPollShellWaiting({
      canReadInbox: true,
      view: "automation",
      workspaceHealth: "working",
    }),
    true,
  );
  // Inbox retains its request and the existing 503 error surface.
  assert.equal(
    shouldPollShellWaiting({
      canReadInbox: true,
      view: "inbox",
      workspaceHealth: "none",
    }),
    true,
  );
});

test("help-desk read health keeps fixtures and stale working instances readable", () => {
  assert.equal(
    workspaceHealthForReads({ runtime: "FIXTURE", workspaceHealth: "none" }),
    "working",
  );
  assert.equal(
    workspaceHealthForReads({
      runtime: "CONTROL_PLANE",
      workspaceHealth: "none",
    }),
    "none",
  );
  assert.equal(
    workspaceHealthForReads({
      runtime: "CONTROL_PLANE",
      workspaceHealth: "stale",
    }),
    "working",
  );
  assert.equal(
    workspaceHealthForReads({
      runtime: "FIXTURE",
      workspaceHealth: "attention",
    }),
    "attention",
  );
});

test("all automatic help-desk reads use the working-health gate", async () => {
  const [app, home, reports, bot, numberSources, groups, routing] =
    await Promise.all([
      read("app/WasalXApp.tsx"),
      read("app/Home.tsx"),
      read("app/Reports.tsx"),
      read("app/BotAutomation.tsx"),
      read("app/number/number-sources.ts"),
      read("app/Groups.tsx"),
      read("app/ClientRouting.tsx"),
    ]);
  assert.match(app, /!isWorkingWorkspace\(workspaceHealth\)/u);
  assert.match(home, /workspaceHealth === "working" \? execute : undefined/u);
  assert.match(reports, /workspaceHealth !== "working"/u);
  assert.match(bot, /workspaceHealth === "working"/u);
  assert.match(numberSources, /enabled && workspaceHealth === "working"/u);
  assert.match(groups, /!teamIdsPresent \|\| workspaceHealth !== "working"/u);
  assert.match(routing, /workspaceHealth === "working"\s*\?/u);
});

function makeDashboard(tenantId, role, scope, marker = "v1") {
  return {
    scope,
    tenant: { id: tenantId, role, name: `${tenantId}-${marker}` },
    connections: [],
    groups: [],
    rules: [],
    deliveries: [],
    audit: [],
  };
}

test("chunkKeysForTenantView maps every view and settings tab accurately", () => {
  assert.deepEqual(chunkKeysForTenantView("overview"), []);
  assert.deepEqual(chunkKeysForTenantView("inbox"), ["inbox"]);
  assert.deepEqual(chunkKeysForTenantView("deliveries"), ["deliveries"]);
  assert.deepEqual(chunkKeysForTenantView("automation"), ["automation"]);
  assert.deepEqual(chunkKeysForTenantView("plugins"), ["automation"]);
  assert.deepEqual(chunkKeysForTenantView("team"), ["team"]);
  assert.deepEqual(chunkKeysForTenantView("team", "teams"), [
    "team",
    "supportTeams",
  ]);
  assert.deepEqual(chunkKeysForTenantView("support"), ["team"]);
  assert.deepEqual(chunkKeysForTenantView("settings"), ["settings"]);
  assert.deepEqual(chunkKeysForTenantView("settings", "general"), ["settings"]);
  assert.deepEqual(chunkKeysForTenantView("settings", "mailboxes"), [
    "settings",
    "mailboxes",
  ]);
  for (const tab of [
    "hours",
    "targets",
    "replies",
    "tags",
    "rating",
    "developer",
  ]) {
    assert.deepEqual(chunkKeysForTenantView("settings", tab), [tab]);
  }
  assert.deepEqual(chunkKeysForTenantView("unknown-view"), []);
});

test("chunk prefetcher deduplicates shared chunks and retries after failure", async () => {
  const calls = [];
  let shouldFail = false;
  const loader = (name) => () => {
    calls.push(name);
    if (shouldFail) return Promise.reject(new Error("transient chunk error"));
    return Promise.resolve({ loaded: name });
  };
  const prefetcher = createChunkPrefetcher({
    inbox: loader("inbox"),
    automation: loader("automation"),
    team: loader("team"),
    supportTeams: loader("supportTeams"),
    settings: loader("settings"),
    mailboxes: loader("mailboxes"),
  });

  // Repeated hovers on the same view deduplicate to one call.
  assert.equal(prefetcher.prefetchView("inbox"), 1);
  assert.equal(prefetcher.prefetchView("inbox"), 0);
  assert.equal(prefetcher.prefetchView("inbox"), 0);

  // Views sharing a module chunk (automation + plugins, team + support) deduplicate.
  assert.equal(prefetcher.prefetchView("automation"), 1);
  assert.equal(prefetcher.prefetchView("plugins"), 0);
  assert.equal(prefetcher.prefetchView("team"), 1);
  assert.equal(prefetcher.prefetchView("support"), 0);
  assert.equal(prefetcher.prefetchView("team", "teams"), 1);
  assert.deepEqual(calls, ["inbox", "automation", "team", "supportTeams"]);

  // Transient chunk rejection removes the key so a subsequent hover retries cleanly.
  shouldFail = true;
  assert.equal(prefetcher.prefetchView("settings"), 1);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(prefetcher.has("settings"), false);

  shouldFail = false;
  assert.equal(prefetcher.prefetchView("settings", "mailboxes"), 2);
  assert.equal(prefetcher.has("settings"), true);
  assert.equal(prefetcher.has("mailboxes"), true);
  assert.deepEqual(calls, [
    "inbox",
    "automation",
    "team",
    "supportTeams",
    "settings",
    "settings",
    "mailboxes",
  ]);
});

test("dashboard SWR cache handles scope coverage, TTL revalidation, tenant isolation, and fail-closed fencing", async () => {
  const cache = createDashboardScopeCache(10_000);
  const scopeA = "tenant-a:user-1:tenant_owner:session-1";
  const scopeB = "tenant-b:user-1:tenant_owner:session-2";
  const scopeAgent = "tenant-a:user-1:agent:session-3";
  const t0 = 1_000_000;

  // Fail-closed identity guard rejects mismatched tenant or role writes.
  assert.equal(
    cache.write(
      scopeA,
      makeDashboard("tenant-b", "tenant_owner", "full"),
      { tenantId: "tenant-a", role: "tenant_owner" },
      t0,
    ),
    false,
  );
  assert.equal(
    cache.write(
      scopeA,
      makeDashboard("tenant-a", "agent", "full"),
      { tenantId: "tenant-a", role: "tenant_owner" },
      t0,
    ),
    false,
  );
  assert.equal(cache.size(), 0);

  // Valid write for scopeA covers narrower scopes (lists, home, shell) within TTL.
  const fullData = makeDashboard("tenant-a", "tenant_owner", "full", "v1");
  assert.equal(
    cache.write(
      scopeA,
      fullData,
      { tenantId: "tenant-a", role: "tenant_owner" },
      t0,
    ),
    true,
  );
  const freshHit = cache.read(scopeA, "lists", t0 + 5_000);
  assert.ok(freshHit);
  assert.equal(freshHit.fresh, true);
  assert.equal(freshHit.scope, "full");
  assert.equal(freshHit.data, fullData);

  // Strict cross-tenant and cross-role isolation: zero leakage.
  assert.equal(cache.read(scopeB, "home", t0 + 5_000), null);
  assert.equal(cache.read(scopeAgent, "home", t0 + 5_000), null);

  // After TTL expires, stale hit is returned with fresh=false so callers revalidate immediately.
  const staleHit = cache.read(scopeA, "lists", t0 + 15_000);
  assert.ok(staleHit);
  assert.equal(staleHit.fresh, false);
  assert.equal(staleHit.data, fullData);

  // Home scope does not cover lists or full.
  cache.invalidate(scopeA);
  assert.equal(cache.read(scopeA, "home", t0), null);
  cache.write(
    scopeA,
    makeDashboard("tenant-a", "tenant_owner", "home"),
    { tenantId: "tenant-a", role: "tenant_owner" },
    t0,
  );
  assert.ok(cache.read(scopeA, "home", t0));
  assert.ok(cache.read(scopeA, "shell", t0));
  assert.equal(cache.read(scopeA, "lists", t0), null);
  assert.equal(cache.read(scopeA, "full", t0), null);

  // Prefetch deduplicates concurrent calls, exposes pending(), and aborts/drops writes on invalidate().
  const inflight = deferred();
  let fetchCalls = 0;
  let capturedSignal = null;
  const p1 = cache.prefetch(
    scopeA,
    "full",
    (signal) => {
      fetchCalls += 1;
      capturedSignal = signal;
      return inflight.promise;
    },
    { tenantId: "tenant-a", role: "tenant_owner" },
    t0,
  );
  const p2 = cache.prefetch(
    scopeA,
    "full",
    () => {
      fetchCalls += 1;
      return Promise.resolve(null);
    },
    { tenantId: "tenant-a", role: "tenant_owner" },
    t0,
  );
  assert.equal(fetchCalls, 1);
  assert.equal(cache.pending(scopeA, "lists"), p1);

  // Invalidating before settlement aborts the signal and prevents stale write.
  cache.invalidate();
  assert.equal(capturedSignal.aborted, true);
  assert.equal(cache.pending(scopeA, "lists"), null);
  inflight.resolve(makeDashboard("tenant-a", "tenant_owner", "full", "stale"));
  assert.equal(await p1, null);
  assert.equal(await p2, null);
  assert.equal(cache.read(scopeA, "full", t0), null);
});

test("workspace features SWR cache deduplicates reads, revalidates after TTL, and isolates tenants", async () => {
  const cache = createWorkspaceFeaturesCache(30_000);
  const scopeA = "tenant-a:user-1";
  const scopeB = "tenant-b:user-2";
  const t0 = 5_000_000;

  let calls = 0;
  const pending = deferred();
  const f1 = cache.fetch(
    scopeA,
    () => {
      calls += 1;
      return pending.promise;
    },
    t0,
  );
  const f2 = cache.fetch(
    scopeA,
    () => {
      calls += 1;
      return Promise.resolve({ "routing.customer": true });
    },
    t0,
  );
  assert.equal(calls, 1);
  pending.resolve({ "routing.customer": false });
  assert.deepEqual(await f1, { "routing.customer": false });
  assert.deepEqual(await f2, { "routing.customer": false });

  // Fresh hit for scopeA, isolated from scopeB.
  const hit = cache.read(scopeA, t0 + 10_000);
  assert.ok(hit);
  assert.equal(hit.fresh, true);
  assert.equal(hit.features["routing.customer"], false);
  assert.equal(cache.read(scopeB, t0 + 10_000), null);

  // Stale hit after TTL.
  const stale = cache.read(scopeA, t0 + 35_000);
  assert.ok(stale);
  assert.equal(stale.fresh, false);

  // Global invalidation wipes both dashboard and features caches.
  dashboardScopeCache.write(
    scopeA,
    makeDashboard("tenant-a", "tenant_owner", "home"),
  );
  workspaceFeaturesCache.write(scopeA, { "automation.plugin-actions": true });
  invalidateShellCaches();
  assert.equal(dashboardScopeCache.size(), 0);
  assert.equal(workspaceFeaturesCache.size(), 0);
});

test("runParallelShellRefresh fails closed on unverified access and runs dashboard + reviews concurrently", async () => {
  let dashboardCalls = 0;
  let reviewCalls = 0;

  // Fail-closed: unverified workspace never starts dashboard or review reads.
  const denied = await runParallelShellRefresh({
    verifyAccess: async () => false,
    loadDashboard: async () => {
      dashboardCalls += 1;
      return true;
    },
    loadOpenReviews: async () => {
      reviewCalls += 1;
    },
  });
  assert.deepEqual(denied, { verified: false, dashboardOk: false });
  assert.equal(dashboardCalls, 0);
  assert.equal(reviewCalls, 0);

  // Parallel execution: both reads start before either settles.
  const dashboardDeferred = deferred();
  const reviewsDeferred = deferred();
  const events = [];

  const running = runParallelShellRefresh({
    verifyAccess: async () => {
      events.push("verify");
      return true;
    },
    loadDashboard: () => {
      events.push("dashboard:start");
      return dashboardDeferred.promise.then((ok) => {
        events.push("dashboard:end");
        return ok;
      });
    },
    loadOpenReviews: () => {
      events.push("reviews:start");
      return reviewsDeferred.promise.then(() => {
        events.push("reviews:end");
      });
    },
  });

  // Flush microtasks so verify resolves and both concurrent reads start.
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ["verify", "dashboard:start", "reviews:start"]);

  reviewsDeferred.resolve();
  dashboardDeferred.resolve(true);
  const result = await running;
  assert.deepEqual(result, { verified: true, dashboardOk: true });
  assert.equal(events.includes("reviews:end"), true);
  assert.equal(events.includes("dashboard:end"), true);
});

test("shell wires hover/focus/touch prefetching, memoization, and literal lazy imports", async () => {
  const [app, nav, quickJump, home] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/ShellNavigation.tsx"),
    read("app/QuickJumpDialog.tsx"),
    read("app/Home.tsx"),
  ]);

  // WasalXApp keeps literal lazy(() => import(...)) calls for SSR lazy-view-styles plugin.
  for (const mod of [
    "./InboxWorkspace",
    "./Deliveries",
    "./CaseLifecycle",
    "./Connections",
    "./Groups",
    "./Rules",
    "./BotAutomation",
    "./ClientRouting",
    "./TeamAccess",
    "./Audit",
    "./Reports",
    "./TenantSettings",
    "./QuickJumpDialog",
  ]) {
    assert.ok(
      app.includes(`import("${mod}")`),
      `WasalXApp.tsx keeps literal dynamic import("${mod}")`,
    );
  }

  // Parallel refresh + cache invalidation hooks present in WasalXApp.
  assert.match(
    app,
    /const reviewsRefresh = loadOpenReviews\(signal\);\s*if \(await loadDashboard\(signal\)\) await reviewsRefresh;/u,
  );
  assert.match(app, /invalidateShellCaches\(/u);
  assert.match(app, /dashboardScopeCache\.prefetch\(/u);
  assert.match(app, /onPrefetch=\{handlePrefetchView\}/u);

  // Navigation components are memoized and prefetch on hover/focus/touch.
  for (const name of [
    "PlacesNavigation",
    "SectionTabs",
    "SettingsNavigation",
  ]) {
    assert.match(
      nav,
      new RegExp(`export const ${name} = memo\\(function ${name}\\(`, "u"),
    );
  }
  assert.match(nav, /onMouseEnter=\{warm\}/u);
  assert.match(nav, /onFocus=\{warm\}/u);
  assert.match(nav, /onTouchStart=\{warm\}/u);

  // QuickJumpDialog prefetches on hover/focus/touch and keyboard selection.
  assert.match(quickJump, /prefetchTenantView\(/u);
  assert.match(
    quickJump,
    /onMouseEnter=\{\(\) => prefetchCommand\(command\)\}/u,
  );
  assert.match(quickJump, /onFocus=\{\(\) => prefetchCommand\(command\)\}/u);
  assert.match(
    quickJump,
    /onTouchStart=\{\(\) => prefetchCommand\(command\)\}/u,
  );

  // HomeOverview and HomeScreen are memoized.
  assert.match(
    home,
    /export const HomeOverview = memo\(function HomeOverview\(/u,
  );
  assert.match(home, /export const HomeScreen = memo\(function HomeScreen\(/u);
});
