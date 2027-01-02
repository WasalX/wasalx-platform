import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";
import typescript from "typescript";
import {
  dashboardCovers,
  dashboardScope,
  scopeDashboard,
} from "../lib/dashboard-scope.ts";
import { TENANT_VIEW_TITLES } from "../lib/tenant-view-titles.ts";

const data = {
  tenant: { id: "synthetic-tenant" },
  connections: [{ id: "c1" }],
  groups: [{ id: "g1", enabled: true, name: "Synthetic group" }],
  rules: [{ id: "r1" }],
  deliveries: ["DELIVERED", "READ", "FAILED_RETRYABLE", "OUTCOME_UNKNOWN"].map(
    (state, index) => ({ id: `d${index}`, state }),
  ),
  audit: Array.from({ length: 6 }, (_, id) => ({ id })),
};
const ids = (rows) => rows.map(({ id }) => id);
const transformBridge = (url) => {
  const source = readFileSync(new URL(url), "utf8");
  try {
    return stripTypeScriptTypes(source, { mode: "transform" });
  } catch (error) {
    if (error?.code !== "ERR_INVALID_ARG_VALUE") throw error;
    return typescript.transpileModule(source, {
      compilerOptions: {
        module: typescript.ModuleKind.ESNext,
        target: typescript.ScriptTarget.ES2022,
      },
    }).outputText;
  }
};

test("a page or refresh leaves out the rows its view does not read", () => {
  const shell = scopeDashboard(data, "shell");
  assert.deepEqual([shell.groups, shell.rules, shell.audit], [[], [], []]);
  // The navigation still counts every problem.
  assert.deepEqual(ids(shell.deliveries), ["d0", "d2", "d3"]);
  assert.deepEqual(shell.connections, data.connections);

  const home = scopeDashboard(data, "home");
  assert.deepEqual(home.groups, [{ id: "g1", enabled: true }]);
  assert.equal(home.audit.length, 4);
  const lists = scopeDashboard(data, "lists");
  assert.deepEqual(ids(lists.deliveries), ["d0", "d2", "d3"]);
  assert.deepEqual(
    [lists.groups, lists.rules, lists.audit],
    [data.groups, data.rules, data.audit],
  );
  assert.deepEqual(scopeDashboard(data, "full"), { ...data, scope: "full" });
});

test("a view shows its rows only when they were loaded", () => {
  for (const view of ["audit", "connections", "groups", "library", "rules"])
    assert.equal(dashboardScope(view), "lists", view);
  assert.equal(dashboardScope("deliveries"), "full");
  assert.equal(dashboardCovers("lists", "full"), false);
  assert.equal(dashboardScope("inbox"), "shell");
  // An address without a view, or with an unknown one, can open Home.
  for (const view of [undefined, null, "", "overview", "unknown"])
    assert.equal(dashboardScope(view), "home");
  for (const view of Object.keys(TENANT_VIEW_TITLES))
    if (view !== "overview")
      assert.notEqual(dashboardScope(view), "home", `${view} needs a scope`);
  assert.equal(dashboardCovers("shell", "home"), false);
  assert.equal(dashboardCovers("home", "full"), false);
  assert.equal(dashboardCovers("full", "shell"), true);
  assert.equal(dashboardCovers(undefined, "full"), true);
});

test("the server asks only for what the open view needs", async (t) => {
  const bridge = new URL("../lib/control-plane-data.ts", import.meta.url).href;
  const stubs = {
    "next/headers":
      'export const cookies = async () => ({ get: () => ({ value: "synthetic-session" }) });',
    "./portal-session-store.ts":
      'export const loadStoredPortalSession = async () => ({ accessToken: "synthetic-access", tenantId: "synthetic-tenant", role: globalThis.dashboardScopeRole });',
    "@wasalx/observability":
      "export const traceCarrierHeaders = () => ({}); export const withSpan = (_name, _options, run) => run({ setAttribute() {} });",
  };
  const hooks = registerHooks({
    load: (url, context, next) =>
      url === bridge
        ? {
            format: "module",
            shortCircuit: true,
            source: transformBridge(url),
          }
        : next(url, context),
    resolve: (specifier, context, next) => {
      if (context.parentURL !== bridge) return next(specifier, context);
      if (stubs[specifier])
        return {
          url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
          shortCircuit: true,
        };
      return next(
        specifier.startsWith(".") && !specifier.endsWith(".ts")
          ? `${specifier}.ts`
          : specifier,
        context,
      );
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.dashboardScopeRole;
    delete process.env.CONTROL_API_URL;
  });
  process.env.CONTROL_API_URL = "http://control.invalid";
  const asked = [];
  let deliveryQuery;
  let auditQuery;
  let groupQuery;
  let lastData;
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname, search, searchParams } = new URL(url);
    asked.push(pathname.replace("/v1/", ""));
    if (pathname === "/v1/deliveries") deliveryQuery = search;
    if (pathname === "/v1/audit-events") auditQuery = search;
    if (pathname === "/v1/groups") groupQuery = search;
    if (pathname === "/v1/groups" && searchParams.get("projection") === "summary")
      return Response.json([
        { id: "enabled-1", enabled: true },
        { id: "disabled-1", enabled: false },
        { id: "enabled-2", enabled: true },
      ]);
    if (pathname === "/v1/workspace/presentation")
      return Response.json({ accent_color: "#AABBCC", default_theme: "DARK" });
    return Response.json(/health$/u.test(pathname) ? {} : []);
  });
  const { getDashboardData } = await import(bridge);
  const read = async (role, scope) => {
    globalThis.dashboardScopeRole = role;
    asked.length = 0;
    auditQuery = undefined;
    groupQuery = undefined;
    lastData = await getDashboardData(scope);
    return asked.toSorted();
  };
  const always = [
    "connections",
    "deliveries",
    "health",
    "workspace/presentation",
  ];
  const everything = [...always, "audit-events", "groups", "rule-sets"];
  assert.deepEqual(await read("tenant_owner", "shell"), always);
  assert.equal(lastData.tenant.accent, "#AABBCC");
  assert.equal(lastData.tenant.default_theme, "DARK");
  assert.equal(deliveryQuery, "?attention=true&limit=5");
  assert.deepEqual(await read("tenant_owner", "lists"), everything.toSorted());
  assert.equal(deliveryQuery, "?attention=true&limit=5");
  assert.deepEqual(
    await read("tenant_owner", "home"),
    [...always, "groups"].toSorted(),
  );
  assert.equal(auditQuery, undefined, "owners with ticket access do not request home audit activity");
  assert.equal(groupQuery, "?limit=200&projection=summary");
  assert.deepEqual(lastData.groups, [
    { id: "enabled-1", enabled: true },
    { id: "disabled-1", enabled: false },
    { id: "enabled-2", enabled: true },
  ]);
  assert.equal(lastData.groups.filter(({ enabled }) => enabled).length, 2);
  assert.deepEqual(
    await read("agent", "home"),
    [...always, "groups"].toSorted(),
  );
  assert.deepEqual(lastData.audit, []);
  assert.deepEqual(
    await read("auditor", "home"),
    [...always, "audit-events", "groups"].toSorted(),
  );
  assert.equal(auditQuery, "?routine=exclude&limit=4");
  assert.equal(groupQuery, "?limit=200&projection=summary");
  await read("tenant_owner", "lists");
  assert.equal(
    groupQuery,
    "?limit=200",
    "normal group views retain the full projection",
  );
  assert.deepEqual(
    await read("tenant_owner", undefined),
    everything.toSorted(),
  );
  assert.equal(deliveryQuery, "", "the message list reads every message");
  assert.equal(auditQuery, "?routine=exclude", "full dashboard reads the default audit page");
});
