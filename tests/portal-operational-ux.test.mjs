import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canAccessSettingsTab, settingsSectionOf } from "../app/places.ts";
import { readBotsSource } from "./helpers/bots-source.mjs";
import { sourceText } from "./helpers/css-source.mjs";
import ts from "typescript";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import { createElement, lazy, Suspense } from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { setPagesClientAssets } from "vinext/server/pages-client-assets";
import { lazyViewStyles } from "../build/lazy-view-styles-vite-plugin.ts";
import { withLazyViewStyles } from "../build/lazy-view-styles.ts";
import { readCustomersSource } from "./helpers/customers-source.mjs";
import { auditArea } from "../packages/core/src/audit-areas.ts";

const root = new URL("../", import.meta.url);
const read = async (path) => sourceText(path, await readFile(new URL(path, root), "utf8"));
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
// Prettier may wrap a long entry onto the next line, so allow any whitespace after the colon.
const dictionaryEntry = (key, copy) => new RegExp(`${escapeRegExp(JSON.stringify(key))}:\\s*${escapeRegExp(JSON.stringify(copy))}`, "u");
const assertDictionaryCopy = (dictionary, key, copy) => {
  assert.match(dictionary, dictionaryEntry(key, copy), `${key} must keep its English copy`);
};
const assertLocalizedCopy = (source, dictionary, key, copy) => {
  assert.ok(source.includes(`t("${key}"`), `${key} must be rendered through t()`);
  assertDictionaryCopy(dictionary, key, copy);
};

test("operator data refreshes automatically while visible and preserves manual recovery", async () => {
  const [hook, shell, cases, bots, routing, dashboard, platform, english, arabic, operatorUi] = await Promise.all([
    read("app/use-visible-refresh.ts"),
    readTenantPortalSource(),
    read("app/CaseLifecycle.tsx"),
    readBotsSource(),
    readCustomersSource(),
    read("app/api/dashboard/route.ts"),
    read("app/platform/PlatformConsole.tsx"),
    read("lib/i18n/messages/en/platform.ts"),
    read("lib/i18n/messages/ar/platform.ts"),
    read("lib/operator-ui.ts"),
  ]);
  assert.match(hook, /document\s*\.visibilityState\s*!==\s*"visible"/u);
  assert.match(hook, /\bintervalMs\s*=\s*30_000\b/u);
  assert.match(hook, /window\s*\.setInterval\(\s*schedule\s*,\s*intervalMs\s*,?\s*\)/u);
  assert.match(hook, /document\s*\.addEventListener\(\s*"visibilitychange"\s*,\s*schedule\s*,?\s*\)/u);
  assert.match(hook, /window\s*\.addEventListener\(\s*"focus"\s*,\s*schedule\s*,?\s*\)/u);
  assert.match(hook, /window\s*\.addEventListener\(\s*"pageshow"\s*,\s*restore\s*,?\s*\)/u);
  assert.match(hook, /requestAnimationFrame\(run\)/u);
  assert.match(hook, /const controller = new AbortController\(\)/u);
  assert.match(hook, /latest\.current\(controller\.signal\)/u);
  assert.match(hook, /active\?\.abort\(\)/u);
  assert.match(hook, /window\.clearInterval\(timer\)/u);
  assert.match(hook, /document\s*\.removeEventListener\(\s*"visibilitychange"\s*,\s*schedule\s*,?\s*\)/u);
  assert.match(hook, /window\s*\.removeEventListener\(\s*"focus"\s*,\s*schedule\s*,?\s*\)/u);
  assert.match(hook, /window\s*\.removeEventListener\(\s*"pageshow"\s*,\s*restore\s*,?\s*\)/u);
  assert.match(hook, /\[\s*enabled\s*,\s*intervalMs\s*,?\s*\]/u);
  assert.match(cases, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)/u);
  assert.match(cases, /fetch\(\s*"\/api\/cases\?limit=200"\s*,\s*\{\s*cache:\s*"no-store"\s*,\s*signal\s*,?\s*\}\s*,?\s*\)/u);
  assert.match(cases, /loadFence\.current\.isCurrent\(request\)/u);
  assert.match(bots, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*!saving\s*,?\s*\)/u);
  assert.match(bots, /fetch\(\s*"\/api\/bot-flows\/actions\/catalog\?limit=50"\s*,\s*\{\s*cache:\s*"no-store"\s*,\s*signal\s*,?\s*\}\s*,?\s*\)/u);
  assert.match(bots, /loadFence\.current\.isCurrent\(request\)/u);
  assert.match(routing, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*!loading\s*&&\s*!busy/u);
  for(const helper of ["routingData","routingSourceData","routingCatalogData","routingIntegrationData"]){assert.match(routing,new RegExp(`${helper}[\\s\\S]*signal\\?: AbortSignal`))}
  assert.match(routing, /refreshFence\.current\.isCurrent\(request\)/u);
  assert.match(routing, /current === previous \? activeId : current/u);
  assert.match(routing, /const \[hasLoaded, setHasLoaded\] = useState\(false\)/u);
  assert.match(routing, /if \(error && !hasLoaded\)/u);
  // Later errors retain New draft; open/busy/loading or missing detail prevents premature editing.
  assert.match(routing, /const editBlocked =\s*editor !== null \|\| busy \|\| loading \|\| Boolean\(selected && !definition\);/u);
  // Both ways into the editor, the page buttons and a row, share that one gate.
  assert.equal([...routing.matchAll(/disabled=\{editBlocked\}/gu)].length, 3);
  assert.match(routing, /canWrite && !editBlocked\s*\?\s*\(id\) => void newDraft\(\{ id \}\)\s*:\s*null/u);
  assert.match(routing, /connected: "common\.status\.connected"/u);
  assert.match(dashboard, /authenticatePortalRequest\(request\)/u);
  assert.match(dashboard, /"cache-control": "private, no-store"/u);
  assert.equal(shell.match(/\buseVisibleRefresh\s*\(/gu)?.length, 18);
  assert.match(shell, /useVisibleRefresh\(refresh, phase !== "connected" && !signedOut, 2_000\)/u, "linking a phone polls only until it is connected");
  assert.match(shell, /const loadDashboard = useCallback\(async \(signal\?: AbortSignal\)[\s\S]{0,300}fetch\("\/api\/dashboard", \{ cache: "no-store", signal, headers: \{ \[DASHBOARD_VIEW_HEADER\]: dashboardView\.current \} \}\)/u);
  assert.match(shell, /shouldPauseAutomaticRefresh\(\)[\s\S]{0,200}loadDashboard\(signal\)/u);
  for (const fence of ["workspaceLoadFence", "openReviewsLoadFence", "dashboardLoadFence"]) {
    assert.match(shell, new RegExp(String.raw`\bconst\s+${fence}\s*=\s*useRef\(\s*createLatestRequestFence\(\s*\)\s*,?\s*\)`, "u"));
  }
  assert.match(shell,/installShellFetch\(window, \{\s*tenantId: String\(initialData\.tenant\.id\),\s*role,/u);
  assert.match(shell,/result\.data\.tenant\?\.id/u);
  assert.match(shell,/tenant\.workspace\.loadFailed/u);
  assert.doesNotMatch(shell,/setWorkspaces\(\[\]\)/u);
  assert.match(operatorUi, /\[data-unsaved="true"\], dialog\[open\] form, \[contenteditable="true"\]/u);
  assert.doesNotMatch(operatorUi, /querySelector\("form,/u);
  assert.doesNotMatch(shell, /useVisibleRefresh\(async \(signal\) => \{[\s\S]{0,500}router\.refresh\(\)/u);
  assert.doesNotMatch(shell, /router\.refresh\(\)/u);
  assert.match(shell, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*loadCatalog\(\s*signal\s*,\s*true\s*,?\s*\)\s*,?\s*\)/u);
  assert.match(shell, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*refresh\(\s*signal\s*,?\s*\)\s*,\s*!actionPending\s*&&\s*!authorizationPending\s*&&\s*!metaReconnectPending\s*&&\s*!metaNumberReleasePending\s*&&\s*!disconnecting\s*&&\s*\(\s*dirtyDrafts\.size\s*===\s*0\s*\|\|\s*\(\s*dirtyDrafts\.size\s*===\s*1\s*&&\s*dirtyDrafts\.has\(\s*"reconnect"\s*,?\s*\)\s*\)\s*\)/u);
  assert.match(shell, /lifecycleTransitionPending \? 2_000 : 30_000/u);
  assert.match(shell, /authorizationState\(authorizationHealthState, t\)/u);
  assert.doesNotMatch(shell, /setInterval\(\(\) => void refresh\(\), 5_000\)/u);
  assert.match(shell, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*loadReviews\(\s*signal\s*,?\s*\)\s*,\s*mode\s*===\s*"review"\s*&&\s*canReadReview\s*&&\s*selectedReviewId\s*===\s*null\s*,?\s*\)/u);
  assert.match(shell, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*deciding\s*===\s*null\s*,?\s*\)/u);
  assert.match(shell, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*showsPeople\s*&&\s*!inviteOpen\s*&&\s*editing\s*===\s*null\s*&&\s*invitationId\s*===\s*null\s*&&\s*busy\s*===\s*null\s*,?\s*\)/u);
  assert.match(shell, /reviewLoadFence\.current\.isCurrent\(request\)/u);
  assert.match(shell, /!isPrivateDemo && !dirty && !saving/u);
  assert.match(shell, /!isPrivateDemo\s*&&\s*!dirty\s*&&\s*busy\s*===\s*null\s*&&\s*!holdOpen\s*&&\s*!requestType\s*&&\s*!releaseHold\s*&&\s*!retryRequest\s*&&\s*!detailId/u);
  assert.match(operatorUi, /root\.querySelector\('\[data-unsaved="true"\]'\)/u);
  assert.match(shell, /data-unsaved=\{\s*dirty\s*\|\|\s*undefined\s*\}/u);
  assert.match(routing, /data-unsaved=\{\s*dirty\s*\|\|\s*undefined\s*\}/u);
  assert.match(bots, /data-unsaved=\{\s*dirty\s*\|\|\s*undefined\s*\}/u);
  assert.match(shell, /\(next !== view \|\| sectionChanged\) && !confirmUnsavedNavigation/u);
  assert.match(shell, /useVisibleRefresh\(\s*\(signal\)\s*=>\s*loadHistory\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*!historyDirty\s*&&\s*!historySaving\s*,?\s*\)/u);
  assert.match(shell, /useVisibleRefresh\(\s*(?:signal|\(\s*signal\s*\))\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*!dirty\s*&&\s*!saving\s*,?\s*\)/u);
  assert.match(shell, /fetch\(\s*"\/api\/group-workspace\/settings"\s*,\s*\{\s*cache:\s*"no-store"\s*,\s*signal\s*,?\s*\}\s*,?\s*\)/u);
  assert.match(shell, /loadError\s+instanceof\s+DOMException\s*&&\s*loadError\.name\s*===\s*"AbortError"/u);
  // The address alone decides the Settings section; every earlier section still opens, and Privacy only for roles that may read it.
  assert.doesNotMatch(shell, /SETTINGS_SECTION_STORAGE_KEY|wasalx:settings-section/u);
  assert.match(shell, /"general",\s*"security",\s*\.\.\.\(canReadPrivacy \? \(\["privacy"\] as const\) : \[\]\)/u);
  assert.match(shell, /identity: "security",\s*groupHistory: "privacy"/u);
  assert.match(shell, /settingsSections\.includes\(section\)\s*\?\s*section\s*:\s*"general"/u);
  assert.equal(canAccessSettingsTab("privacy", "supervisor", false), false);
  assert.equal(canAccessSettingsTab("privacy", "auditor", false), true);
  assert.equal(settingsSectionOf("settings", "privacy", "supervisor", false), "general");
  assert.match(shell, /function\s+InviteDialog[\s\S]*?useDialogCloseGuard\(\s*close\s*,\s*saving\s*,?\s*\)[\s\S]*?onChangeCapture=\{\s*closeGuard\.markDirty\s*\}/u);
  assert.match(shell, /function\s+MemberPanel[\s\S]*?useDialogCloseGuard\(\s*close\s*,\s*saving\s*,?\s*\)[\s\S]*?onChangeCapture=\{\s*closeGuard\.markDirty\s*\}/u);
  assert.match(shell, /states\.map\(\(value\) => \(?\s*<option key=\{value\} value=\{value\}>\s*\{t\(`channels\.state\.\$\{value\}`\)\}/u);
  assert.match(platform, /useVisibleRefresh\(async \(signal\) =>/u);
  assertLocalizedCopy(platform, english, "platform.feedback.refreshFailed", "Background refresh failed. WasalX will retry automatically.");
  assert.match(arabic, /"platform\.feedback\.refreshFailed":/u);
  assert.doesNotMatch(shell, /tenant\.connection\.refreshState/u);
  assert.doesNotMatch(cases, /\{t\("cases\.refresh"\)\}/u);
});

test("overview metric titles carry no empty info marks", async () => {
  const [app, styles] = await Promise.all([read("app/WasalXApp.tsx"), read("app/globals.css")]);
  assert.doesNotMatch(app, /className="info"/u, "an info mark without a description offers nothing");
  assert.doesNotMatch(styles, /(?:^|\})\s*\.info\s*\{/mu, "the unused info mark style is removed");
  assert.match(await read("app/Home.tsx"), /<dt>\{tile\.label\}<\/dt>/u);
});

test("visible refresh preserves slow requests, coalesces foreground events and recovers after cancellation or failure", async () => {
  const source = await read("app/use-visible-refresh.ts");
  const emitted = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText.replace(/^import .*;\n/gmu, "").replace("export function useVisibleRefresh", "function useVisibleRefresh");
  const effects = [];
  const frames = new Map();
  let nextFrame = 0, tick;
  const browser = new EventTarget();
  browser.requestAnimationFrame = (callback) => { frames.set(++nextFrame, callback); return nextFrame; };
  browser.cancelAnimationFrame = (frame) => frames.delete(frame);
  browser.setInterval = (callback) => { tick = callback; return 1; };
  browser.clearInterval = () => { tick = null; };
  const document = new EventTarget();
  document.visibilityState = "visible";
  const useVisibleRefresh = new Function("useEffect", "useRef", "window", "document", `${emitted}\nreturn useVisibleRefresh;`)(
    (effect) => effects.push(effect), (current) => ({ current }), browser, document,
  );
  const requests = [];
  let fail = false;
  useVisibleRefresh((signal) => {
    if (fail) throw new Error("refresh failed synchronously");
    return new Promise((resolve) => requests.push({ signal, resolve }));
  }, true, 2_000);
  const cleanups = effects.map((effect) => effect());
  const drain = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const flushFrame = async () => {
    for (const [frame, callback] of frames) { frames.delete(frame); callback(); }
    await drain();
  };

  tick(); await flushFrame();
  assert.equal(requests.length, 1);
  tick(); await flushFrame();
  assert.equal(requests[0].signal.aborted, false);
  requests[0].resolve(); await drain(); await flushFrame();
  assert.equal(requests.length, 1, "polling during a pending request does not queue another request");

  tick(); await flushFrame();
  browser.dispatchEvent(new Event("focus"));
  browser.dispatchEvent(new Event("focus"));
  await flushFrame();
  assert.equal(requests.length, 2, "foreground events wait for the current request");
  assert.equal(requests[1].signal.aborted, false);
  requests[1].resolve(); await drain(); await flushFrame();
  assert.equal(requests.length, 3, "the queued focus refresh starts without another polling tick");
  requests[2].resolve(); await drain(); await flushFrame();
  assert.equal(requests.length, 3, "multiple foreground events coalesce into one refresh");

  tick(); await flushFrame();
  browser.dispatchEvent(new Event("focus"));
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(requests[3].signal.aborted, true);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange")); await flushFrame();
  assert.equal(requests.length, 5, "returning to the tab starts fresh work");
  requests[3].resolve(); await drain();
  tick(); await flushFrame();
  assert.equal(requests.length, 5, "settling an aborted request cannot clear a newer pending request");
  requests[4].resolve(); await drain(); await flushFrame();
  assert.equal(requests.length, 5, "hiding the tab clears the queued focus refresh");

  fail = true; tick(); await flushFrame();
  fail = false; tick(); await flushFrame();
  assert.equal(requests.length, 6, "a synchronous callback error does not stop future polling");
  browser.dispatchEvent(new Event("focus"));
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(requests[5].signal.aborted, true);
  assert.equal(tick, null);
  requests[5].resolve(); await drain();
  browser.dispatchEvent(new Event("focus"));
  assert.equal(frames.size, 0);
});

test("group searches and routing qualification status fence superseded requests", async () => {
  const [groups, routing] = await Promise.all([readTenantPortalSource(), readCustomersSource()]);
  assert.match(groups, /const connectionIds = connections\.map/u);
  assert.match(groups, /!controller\.signal\.aborted && filterFence\.isCurrent\(request\)/u);
  assert.match(groups, /pageFence\.invalidate\(\s*\);\s*pageController\s*\.current\s*\?\.abort\(\s*\)/u);
  assert.match(groups, /!controller\.signal\.aborted && groupPageFence\.current\.isCurrent\(request\)/u);
  assert.match(groups, /const bulkSelectionTooLarge = selected\.size > 100/u);
  assert.match(groups, /disabled=\{bulkSelectionTooLarge\} onClick=\{\(\) => setBulkAction\(false\)\}/u);
  assert.match(groups, /disabled=\{\s*bulkSelectionTooLarge\s*\|\|\s*selectedActivationCodes\.length\s*>\s*0\s*\}/u);
  assert.match(groups, /t\("tenant\.group\.bulk\.limit", \{ count: formatNumber\(100, locale\) \}\)/u);
  assert.match(routing, /if \(qualificationVersion\.current !== versionId \|\| signal\?\.aborted\) return/u);
  assert.match(routing, /qualificationVersion\.current === versionId &&\s*qualificationFence\.current\.isCurrent\(request\)/u);
  assert.match(routing, /useVisibleRefresh\(\s*\(signal\) => loadSources\(signal\),\s*sourceStates\.length > 0,\s*sourceJobsPending \? 3_000 : 30_000,?\s*\)/u);
  assert.match(routing, /selected\?\.state === "DRAFT",\s*qualificationJobsPending \? 3_000 : 30_000/u);
  assert.doesNotMatch(routing, /\bif\s*\(\s*document\s*\.visibilityState\s*===\s*"visible"\s*\)\s*void\s+loadQualifications/u);
});

test("a group page settling after a filter change cannot alter the new rows, errors, or loading state", async () => {
  const source = await readTenantPortalSource();
  const ast = ts.createSourceFile("WasalXApp.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const groups = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "Groups");
  let pageLoader;
  const findPageLoader = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "loadOlder") pageLoader = node.initializer.getText(ast);
    ts.forEachChild(node, findPageLoader);
  };
  findPageLoader(groups);
  assert.ok(pageLoader);
  const emitted = ts.transpileModule(`const loadOlder = ${pageLoader};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  const { createLatestRequestFence } = await import("../lib/operator-ui.ts");

  for (const outcome of ["success", "failure"]) {
    const requests = [];
    const fence = { current: createLatestRequestFence() };
    const controller = { current: null };
    const writes = [];
    let rows = [{ id: "new-first" }];
    const scope = {
      visibleGroupCount: 50, filtered: [], loadingOlder: false, remoteFilter: true,
      filteredRows: [{ id: "old-first" }], allRows: [], rows: [], query: "old", connectionFilter: "all",
      GROUP_DISPLAY_PAGE_SIZE: 50, groupPageFence: fence, groupPageController: controller,
      fetch: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
      apiError: async () => "unavailable", t: (key) => key,
      isAbortError: (problem) => problem?.name === "AbortError",
      setLoadingOlder: (value) => writes.push(["loading", value]),
      setOlderError: (value) => writes.push(["error", value]),
      setFilteredRows: (update) => { rows = update(rows); writes.push(["rows", rows]); },
      setFilterPageAvailable: (value) => writes.push(["more", value]),
      setVisibleGroupCount: (update) => writes.push(["visible", update(50)]),
      setOlderRows: () => assert.fail("remote pages must not write the unfiltered list"),
      setOlderPageAvailable: () => assert.fail("remote pages must not write the unfiltered cursor"),
    };
    const load = () => new Function(...Object.keys(scope), `${emitted}\nreturn loadOlder;`)(...Object.values(scope))();
    const previous = load();
    // The Groups effect invalidates and aborts when its filter or first page changes.
    fence.current.invalidate(); controller.current.abort();
    scope.query = "new"; scope.filteredRows = [{ id: "new-first" }];
    const current = load();
    assert.match(requests[1].url, /q=new/u);
    assert.equal(requests[0].options.signal.aborted, true);
    requests[1].resolve(Response.json([{ id: "new-second" }])); await current;
    assert.deepEqual(rows, [{ id: "new-first" }, { id: "new-second" }]);
    const settledWrites = [...writes];
    if (outcome === "success") requests[0].resolve(Response.json([{ id: "old-second" }]));
    else requests[0].reject(new Error("old page failed"));
    await previous;
    assert.deepEqual(writes, settledWrites, `stale ${outcome} must not affect the current view`);
    assert.deepEqual(rows, [{ id: "new-first" }, { id: "new-second" }]);
  }
});

test("stale tenant data is labeled without claiming an empty workspace", async () => {
  const [source, english, arabic] = await Promise.all([
    readTenantPortalSource(),
    read("lib/i18n/messages/en/tenant.ts"),
    read("lib/i18n/messages/ar/tenant.ts"),
  ]);
  assertLocalizedCopy(source, english, "tenant.data.refreshFailed", "Could not refresh. You may see older information.");
  assertDictionaryCopy(arabic, "tenant.data.refreshFailed", "تعذر التحديث. قد ترى معلومات أقدم.");
  assert.match(source, /items\.length\s*\?\s*\(?\s*<WideTable>[\s\S]{0,2000}:\s*error\s*\?\s*null\s*:\s*\(?\s*<Empty\s+title=\{\s*t\(\s*"tenant\.deliveries\.review\.emptyTitle"\s*,?\s*\)\s*\}/u);
  assert.match(source, /error && rows === null \? \([\s\S]{0,2600}\{!open\.length && !pages\.cursor \? \([\s\S]{0,160}title=\{t\("people\.support\.none"\)\}/u);
  assert.match(source, /error && versions === null \? null : items\.length/u);
});

test("primary navigation exposes bypass and current-page semantics", async () => {
  const [source, styles, messages] = await Promise.all([
    readTenantPortalSource(),
    read("app/globals.css"),
    read("lib/i18n/messages/en/tenant.ts"),
  ]);
  assert.match(source, /href="#main-content">\{t\("tenant\.accessibility\.skipToContent"\)\}<\/a>/u);
  assertDictionaryCopy(messages, "tenant.accessibility.skipToContent", "Skip to main content");
  assert.match(source, /<main\s+id="main-content"\s+className=\{styles\.main\}\s+tabIndex=\{-1\}\s*>/u);
  assert.match(source, /aria-current=\{current === place\.id \? "page" : undefined\}/u);
  assert.match(styles, /\.skip-link:focus\{transform:none\}/u);
});

test("tenant shell fails closed on expiry and keeps every place reachable at each width", async () => {
  const [source, styles, english, arabic] = await Promise.all([
    readTenantPortalSource(),
    read("app/globals.css"),
    read("lib/i18n/messages/en/tenant.ts"),
    read("lib/i18n/messages/ar/tenant.ts"),
  ]);

  assert.match(source, /onUnauthorized: \(\) => window\.dispatchEvent\(new CustomEvent\(SESSION_EXPIRED_EVENT/u);
  assert.match(source, /if \(expiredSessionReturnTo\) \{[\s\S]*<SessionExpired/u);
  assert.match(source, /window\s*\.addEventListener\(\s*"pagehide"\s*,\s*maskShell\s*,?\s*\)/u);
  assert.match(source, /window\s*\.addEventListener\(\s*"pageshow"\s*,\s*restore\s*,?\s*\)/u);
  assert.match(source, /workspaceLoadFence\.current\.invalidate\(\)/u);
  assert.match(source, /\bif\s*\(\s*!\s*\(?\s*await\s+\(accessCheck\.current\?\?verifyWorkspaces\(\s*signal\s*,?\s*\)\s*\)\s*\)\s*return;[\s\S]{0,100}\bif\s*\(\s*await\s+loadDashboard\(\s*signal\s*,?\s*\)\s*\)/u);
  assert.match(source, /data-shell-validation=\{shellValidationState\}/u);
  assert.match(source, /inert=\{\s*shellValidationState\s*!==\s*"ready"\s*\|\|\s*undefined\s*\}/u);
  assert.match(styles, /\[data-shell-validation="checking"\]>\.app-shell/u);
  assert.match(source, /href=\{`\/auth\/login\?return_to=\$\{encodeURIComponent\(returnTo\)\}`\}/u);
  const frame = await read("app/Shell.module.css");
  assert.match(frame, /@media \(width <= 900px\) \{[\s\S]*?\.places \{\s*position: fixed;[^}]*inset-block-end: 0;[^}]*grid-auto-flow: column;/u);
  // The bar leaves only where the screen has its own way back.
  assert.match(frame, /\.shell:has\(:global\(\[data-phone-immersive\]\)\) \.places,\s*\.shell\[data-settings="section"\] \.places,\s*\.shell\[data-place="account"\] \.places,\s*\.shell\[data-settings="section"\] \.tools \{\s*display: none;/u);
  assert.match(source, /className=\{styles\.back\} aria-label=\{t\("shell\.back"\)\}[^>]*onClick=\{\(\) => navigate\(settingsPlace \? "settings" : landing\)\}/u);
  assert.match(source, /className=\{styles\.back\} aria-label=\{t\("shell\.back"\)\}[^>]*onClick=\{closeAccount\}/u);
  for (const dictionary of [english, arabic]) {
    assert.match(dictionary, /"tenant\.session\.expiredTitle":/u);
    assert.match(dictionary, /"tenant\.workspace\.verifyingAccess":/u);
    assert.match(dictionary, /"tenant\.workspace\.verificationFailed":/u);
  }
});

test("operator attention stays deduplicated and diagnostics remain role restricted", async () => {
  const [source, operatorUi] = await Promise.all([readTenantPortalSource(), read("lib/operator-ui.ts")]);
  assert.match(source, /function unmatchedReviews\(data: DashboardData\)/u);
  // Home, its number in the navigation and the notifications share this one list.
  assert.match(source, /const reviews = unmatchedReviews\(data\);/u);
  for (const file of ["app/Home.tsx", "app/NotificationCenter.tsx"])
    assert.match(await read(file), /const items = attentionItems\(data, \{/u);
  assert.match(source, /String\(connection\.state\)\.toUpperCase\(\) !== "REVOKED"/u);
  assert.match(source, /showDiagnostics=\{role === "auditor"\}/u);
  assert.match(source, /visibleReviewMetadata\(\s*detail\?\.safe_metadata\s*,\s*showDiagnostics\s*,\s*detail\?\.state\s*,?\s*\)/u);
  assert.match(operatorUi, /PUBLIC_REVIEW_METADATA_KEYS\.has\(key\)/u);
  assert.match(source, /groupDestination\(row\.zammad_group, t, teamNames\)/u);
  assert.match(source, /groupHasRule\(row\) \? [^:]*: <Tag>\{t\("tenant\.group\.destinationNotConfigured"\)\}/u);
  assert.match(source, /function groupHasRule[\s\S]*?"Not configured"/u);
});

test("operational BFF routes are authorized, bounded, and recover partial work", async () => {
  const [audit, auditPage, support, decision, bulk, content, bridge] = await Promise.all([
    read("app/api/audit/export/route.ts"),
    read("app/api/audit/route.ts"),
    read("app/api/support-access/route.ts"),
    read("app/api/support-access/_decision.ts"),
    read("app/api/groups/bulk-toggle/route.ts"),
    read("app/api/deliveries/[id]/content/route.ts"),
    read("lib/control-plane-data.ts"),
  ]);

  assert.match(audit, /authenticatePortalRequest\(request, "audit:export"\)/u);
  assert.match(audit, /private, no-store/u);
  assert.match(audit, /content-disposition/u);
  assert.match(audit, /limit < 1 \|\| limit > 10_000/u);
  assert.match(auditPage, /authenticatePortalRequest\(request, "audit:read"\)/u);
  assert.match(auditPage, /createdAt && id \? auditCursor\(createdAt, id\) : undefined/u);
  assert.match(auditPage, /private, no-store/u);
  assert.match(support, /authenticatePortalRequest\(request, "support:read"\)/u);
  assert.match(decision, /authenticatePortalRequest\(request, "support:approve"\)/u);
  assert.match(decision, /"approve" \| "deny" \| "revoke"/u);
  assert.match(bulk, /Promise\.allSettled/u);
  assert.doesNotMatch(bulk,/result\.reason(?:\?\.)?\.message|result\.reason\.message/u);
  assert.match(bulk, /\bcode\s*:\s*"VALIDATION_ERROR"/u);
  assert.match(bulk, /\bcode\s*:\s*"CONFLICT"/u);
  assert.match(bulk,/SAFE_GROUP_CODES\.has\(result\.reason\.code\)[\s\S]*"SERVICE_UNAVAILABLE"/u);
  assert.match(bulk, /status: succeeded === ids\.length \? 200 : 207/u);
  assert.match(bulk, /body\.ids\.length > 100/u);
  assert.match(content, /authenticatePortalRequest\(request, "delivery:content:read"\)/u);
  assert.match(content, /body\.purpose !== "OPERATIONAL_REVIEW"/u);
  assert.match(content, /body\.confirmation !== "REVEAL"/u);
  assert.match(bridge, /if \(init\.body !== undefined\) headers\.set\("content-type", "application\/json"\)/u);
  assert.match(bridge, /else headers\.delete\("content-type"\)/u);
});

test("audit history loads every retained page and keeps system identifiers out of normal copy", async () => {
  const [source, english, arabic] = await Promise.all([
    readTenantPortalSource(),
    read("lib/i18n/messages/en/tenant.ts"),
    read("lib/i18n/messages/ar/tenant.ts"),
  ]);
  assert.match(source, /cursorId: String\(last\.id\)/u);
  assert.match(source, /fetch\(`\/api\/audit\?\$\{query\}`/u);
  assert.match(source, /const actorType = String\(row\.actor_type \?\? ""\)/u);
  assert.match(source, /"WORKSPACE_USER", "WORKSPACE_AGENT", "PLATFORM_OPERATOR"/u);
  assert.match(source, /t\("tenant\.audit\.actor\.automation"\)/u);
  assert.match(source, /action === "bot_action\.qualification_queued"[\s\S]{0,120}tenant\.audit\.action\.pluginActionTested/u);
  assertDictionaryCopy(english, "tenant.audit.action.pluginActionTested", "tested an action");
  for (const [action, area] of [
    ["client_routing.activated", "routing"], ["review.resolved", "review"], ["waha.session_started", "connection"],
    ["zammad.package_installed", "workspaceIntegration"], ["workspace_email.route_pinned", "workspaceIntegration"],
    ["bot_action.created", "plugin"], ["bot_flow.created", "bot"], ["unknown.updated", "workspace"],
  ]) assert.equal(auditArea(action), area, `${action} must render as a public audit category`);
  assertDictionaryCopy(english, "tenant.audit.loadOlder", "Load older activity");
  for (const dictionary of [english, arabic]) {
    assert.match(dictionary, /"tenant\.audit\.actor\.automation":/u);
    assert.match(dictionary, /"tenant\.audit\.errors\.loadOlder":/u);
    assert.match(dictionary, /"tenant\.audit\.category\.routing":/u);
    assert.match(dictionary, /"tenant\.audit\.category\.review":/u);
    assert.match(dictionary, /"tenant\.audit\.category\.workspaceIntegration":/u);
    assert.match(dictionary, /"tenant\.audit\.actor\.member":/u);
    assert.match(dictionary, /"tenant\.audit\.actor\.agent":/u);
    assert.match(dictionary, /"tenant\.audit\.actor\.support":/u);
  }
});

test("fixture exposes complete safe operational evidence without listing message bodies", async () => {
  const previousBackend = process.env.PORTAL_DATA_BACKEND;
  const previousRole = process.env.PORTAL_FIXTURE_ROLE;
  process.env.PORTAL_DATA_BACKEND = "fixture";
  process.env.PORTAL_FIXTURE_ROLE = "tenant_owner";
  try {
    const fixture = await import(`../lib/fixture-data.ts?portal-ops=${Date.now()}`);
    const dashboard = await fixture.getDashboardData();
    assert.equal(dashboard.tenant.runtime, "FIXTURE");
    for (const role of ["tenant_owner", "tenant_admin", "supervisor", "agent", "auditor"]) {
      process.env.PORTAL_FIXTURE_ROLE = role;
      assert.equal((await fixture.getDashboardData()).tenant.role, role);
    }
    assert.ok(dashboard.deliveries.every((row) => row.excerpt === "Message content redacted"));
    assert.ok(dashboard.deliveries.every((row) => !("message_body" in row)));
    assert.equal(dashboard.deliveries.find((row) => row.state === "FAILED_TERMINAL")?.manual_retry_allowed, false);

    const detail = await fixture.getDeliveryDetail("16000000-0000-4000-8000-000000000003");
    assert.equal(detail.ticket_number, "#10380");
    assert.ok(Array.isArray(detail.delivery_attempts) && detail.delivery_attempts.length > 0);
    assert.ok(!("message_body" in detail));

    const reviewReasons = new Set((await fixture.getReviewItems()).map((row) => row.reason_code));
    assert.deepEqual(reviewReasons, new Set([
      "IDENTIFIER_LIMIT_EXCEEDED",
      "OUTBOUND_MEDIA_REJECTED",
      "PROVIDER_OUTCOME_UNKNOWN",
      "GROUP_ACTION_OUTCOME_UNKNOWN",
    ]));
    assert.equal((await fixture.getCases()).length, 4);
    assert.ok((await fixture.getTeamAccess()).members.length >= 5);
    assert.equal((await fixture.getWorkspaceSettings()).default_theme, "DARK");
    assert.deepEqual(
      new Set((await fixture.getSupportAccessRequests()).map((row) => row.state)),
      new Set(["PENDING", "APPROVED"]),
    );
    assert.deepEqual(
      new Set((await fixture.getRuleSetVersions()).map((row) => row.state)),
      new Set(["RETIRED", "ACTIVE", "DRAFT"]),
    );
  } finally {
    if (previousBackend === undefined) delete process.env.PORTAL_DATA_BACKEND;
    else process.env.PORTAL_DATA_BACKEND = previousBackend;
    if (previousRole === undefined) delete process.env.PORTAL_FIXTURE_ROLE;
    else process.env.PORTAL_FIXTURE_ROLE = previousRole;
  }
});

test("fixture support, delivery, and rule governance transitions fail closed", async () => {
  const previousBackend = process.env.PORTAL_DATA_BACKEND;
  const previousRole = process.env.PORTAL_FIXTURE_ROLE;
  process.env.PORTAL_DATA_BACKEND = "fixture";
  process.env.PORTAL_FIXTURE_ROLE = "tenant_owner";
  try {
    const fixture = await import(`../lib/fixture-data.ts?portal-transitions=${Date.now()}`);
    const support = await fixture.getSupportAccessRequests();
    const pending = support.find((row) => row.state === "PENDING");
    assert.ok(pending);
    const approved = await fixture.decideSupportAccess(
      pending.id,
      "approve",
      { expectedVersion: pending.version, durationSeconds: 600 },
      "Maya Al-Salem",
    );
    assert.equal(approved.state, "APPROVED");
    const revoked = await fixture.decideSupportAccess(
      approved.id,
      "revoke",
      { expectedVersion: approved.version, reason: "Investigation complete" },
      "Maya Al-Salem",
    );
    assert.equal(revoked.state, "REVOKED");
    await assert.rejects(
      () => fixture.decideSupportAccess(revoked.id, "revoke", { expectedVersion: revoked.version, reason: "Again" }, "Maya Al-Salem"),
      (error) => error?.status === 409,
    );

    await assert.rejects(
      () => fixture.retryDelivery("16000000-0000-4000-8000-000000000004", "Maya Al-Salem"),
      (error) => error?.status === 400 && /not retryable/u.test(error.message),
    );
    await fixture.retryDelivery("16000000-0000-4000-8000-000000000003", "Maya Al-Salem");
    assert.equal((await fixture.getDeliveryDetail("16000000-0000-4000-8000-000000000003")).state, "QUEUED");

    const versions = await fixture.getRuleSetVersions();
    const active = versions.find((row) => row.state === "ACTIVE");
    const draft = versions.find((row) => row.state === "DRAFT");
    const retired = versions.find((row) => row.state === "RETIRED");
    assert.ok(active && draft && retired);
    assert.equal((await fixture.getRuleSetReadiness(draft.id)).ready, true);
    const comparison = await fixture.compareRuleSetVersions(retired.id, active.id);
    assert.deepEqual(comparison.summary, { added: 1, removed: 0, changed: 2, unchanged: 0 });
    const changedRules = comparison.changes.filter((change) => change.kind === "CHANGED");
    assert.ok(changedRules.every((change) => change.fieldDiffs.length > 0));
    assert.ok(changedRules.every((change) => change.fieldDiffs.some((field) => field.key === "savedExamples")));
    const equivalentSnapshots = await fixture.compareRuleSetVersions(active.id, draft.id);
    assert.deepEqual(equivalentSnapshots.summary, { added: 0, removed: 0, changed: 0, unchanged: 3 });
    const activated = await fixture.activateRuleSetVersion(draft.id, {
      expectedRevision: draft.revision,
      expectedActiveRuleSetId: active.id,
      expectedActiveRevision: active.revision,
    }, "Maya Al-Salem");
    assert.equal(activated.result.state, "ACTIVE");
    const rolledBack = await fixture.rollbackRuleSetVersion(retired.id, {
      expectedSourceRevision: retired.revision,
      expectedActiveRuleSetId: draft.id,
      expectedActiveRevision: draft.revision,
    }, "Maya Al-Salem");
    assert.equal(rolledBack.result.state, "ACTIVE");
    assert.equal(rolledBack.result.rollbackSourceRuleSetId, retired.id);

    const activeRuleCount = (await fixture.getDashboardData()).rules.length;
    const createdId = await fixture.createRule({
      name: "Return authorization",
      matcherType: "prefix_length",
      pattern: "\\bRET\\d{7}\\b",
      prefix: "RET",
      digitLength: 7,
      priority: 10,
      enabled: true,
      savedExamples: [{
        name: "Check of the new rule",
        message: "Return RET1234567",
        expectedMatches: ["RET1234567"],
      }],
    }, "Maya Al-Salem");
    const created = (await fixture.getRuleSetVersions()).find((row) => row.id === createdId);
    assert.equal(created?.state, "DRAFT");
    assert.equal(created?.rules?.[0]?.savedExamples?.[0]?.expectedMatches?.[0], "RET1234567");
    assert.equal((await fixture.getDashboardData()).rules.length, activeRuleCount, "a draft must not leak into the active dashboard projection");
  } finally {
    if (previousBackend === undefined) delete process.env.PORTAL_DATA_BACKEND;
    else process.env.PORTAL_DATA_BACKEND = previousBackend;
    if (previousRole === undefined) delete process.env.PORTAL_FIXTURE_ROLE;
    else process.env.PORTAL_FIXTURE_ROLE = previousRole;
  }
});

test("rule comparison exposes every material field change and ignores snapshot-only IDs", async () => {
  const { describeRuleChange } = await import("../lib/rule-version-diff.ts");
  const fields = describeRuleChange({
    before: {
      id: "rule-v2", name: "Shipment reference", matcherType: "prefix_length",
      pattern: "ABC[0-9]{7}", matcherOptions: { prefix: "ABC", digitLength: 7 },
      priority: 2, enabled: true,
      savedExamples: [{ name: "Positive", message: "ABC1234567", expectedMatches: ["ABC1234567"] }],
    },
    after: {
      id: "rule-v3", name: "Shipment identifier", matcherType: "starts_with",
      pattern: "SHIP-", matcherOptions: {}, priority: 1, enabled: false,
      savedExamples: [{ name: "Positive", message: "SHIP-42", expectedMatches: ["SHIP-42"] }],
    },
  });
  assert.deepEqual(fields.map((field) => field.key), [
    "name", "matcherType", "pattern", "matcherOptions", "priority", "enabled", "savedExamples",
  ]);
  assert.match(fields.find((field) => field.key === "priority")?.summary ?? "", /Priority 2 → 1/u);
  assert.match(fields.find((field) => field.key === "enabled")?.summary ?? "", /State Enabled → Disabled/u);
  assert.match(fields.find((field) => field.key === "savedExamples")?.summary ?? "", /content updated: Positive/u);
  assert.deepEqual(describeRuleChange({
    before: { id: "rule-v3", name: "Same", matcherType: "exact_length", pattern: "[0-9]{10}", matcherOptions: { digitLength: 10, prefix: null }, priority: 1, enabled: true, savedExamples: [] },
    after: { id: "rule-v4", name: "Same", matcherType: "exact_length", pattern: "[0-9]{10}", matcherOptions: { digitLength: 10 }, priority: 1, enabled: true, savedExamples: [] },
  }), []);
});

test("portal UX has no dead operational controls and keeps sensitive content fail-closed", async () => {
  const [app, css, page, rulesRoute, messages, people] = await Promise.all([
    readTenantPortalSource(),
    read("app/globals.css"),
    read("app/app/page.tsx"),
    read("app/api/rules/route.ts"),
    read("lib/i18n/messages/en/tenant.ts"),
    read("lib/i18n/messages/en/people.ts"),
  ]);

  assert.match(app, /fetch\(`\/api\/audit\/export\?\$\{query\}`/u);
  assert.match(app, /response\.blob\(\)/u);
  assertLocalizedCopy(app, people, "people.support.neverSeesList", "Messages, files, participants, passwords and keys");
  assertLocalizedCopy(app, people, "people.support.ownerOnly", "Only an owner can allow, deny or end this.");
  assertLocalizedCopy(app, messages, "tenant.support.actions.approveEllipsis", "Allow…");
  assert.match(app, /setAction\("approve"\)/u);
  assert.match(app, /setAction\("deny"\)/u);
  assert.match(app, /setAction\("revoke"\)/u);
  assert.match(app, /fetch\("\/api\/groups\/bulk-toggle"/u);
  assert.match(app, /result\.failed/u);
  const homeMessages = await read("lib/i18n/messages/en/home.ts");
  assertLocalizedCopy(app, homeMessages, "home.notices.title", "Notifications");
  assertDictionaryCopy(homeMessages, "home.notices.count", "{count} notifications");
  assertDictionaryCopy(homeMessages, "home.notices.count.one", "1 notification");

  assert.doesNotMatch(app, /row\.excerpt/u);
  assertLocalizedCopy(app, messages, "tenant.deliveries.contentRedacted", "Message hidden");
  assertDictionaryCopy(messages, "tenant.deliveries.automaticRetry", "WasalX will try again by itself when it is safe to send.");
  assert.match(app, /deliveryRetriesAutomatically\(\s*row\.state\s*,?\s*\)\s*\?\s*"tenant\.deliveries\.automaticRetry"\s*:\s*"tenant\.errors\.deliveryReview"/u);
  assert.match(app, /deliveryRetriesAutomatically\(\s*detail\.state\s*,?\s*\)\s*\?\s*"tenant\.deliveries\.automaticRetry"\s*:\s*"tenant\.errors\.deliveryReview"/u);
  assert.match(app, /\[\s*\[\s*"disconnected"\s*,\s*"stopped"\s*,\s*"logged_out"\s*,?\s*\]\s*,\s*"common\.status\.disconnected"/u);
  assert.match(app, /\[\s*\[\s*"awaiting_auth"\s*,\s*"scan_qr_code"\s*,\s*"pairing_code_required"\s*,\s*"passkey_required"\s*,\s*"passkey_confirmation_required"\s*,\s*"action"\s*,?\s*\]\s*,\s*"tenant\.status\.actionRequired"/u);
  assert.match(app, /\[\s*\[\s*"connecting"\s*,\s*"starting"\s*,?\s*\]\s*,\s*"tenant\.status\.connecting"/u);
  assert.match(app, /\[\s*\[\s*"degraded"\s*,?\s*\]\s*,\s*"tenant\.status\.degraded"/u);
  assert.match(app, /\bpurpose:\s*"OPERATIONAL_REVIEW"\s*,\s*confirmation:\s*"REVEAL"/u);
  assert.match(app, /String\(row\.state\) === "FAILED_TERMINAL" &&\s*row\.manual_retry_allowed === true/u);
  assert.match(app, /inspect \? \(?\s*<IconButton\s+className=\{deliveryStyles\.open\}/u);
  assert.match(app, /inspect\(String\(row\.id\)\)/u);

  assert.match(app, /safeTestCurrent/u);
  // Publish stays on and names what is missing (#1516); an untried rule is still never sent.
  assert.match(app, /publishing && !safeTestCurrent\s*\? t\("tenant\.rules\.errors\.testBeforeSave"\)/u);
  assert.match(app, /if \(saving \|\| rejects\("publish"\)\) return;\s*setSaving\(true\);/u);
  assert.match(app, /\bsavedExamples:\s*\[tested\]/u);
  assert.match(app, /t\(\s*rows\.length\s*\? "tenant\.rules\.activeSet"\s*: "tenant\.rules\.noActiveSet",?\s*\)/u);
  assertDictionaryCopy(messages, "tenant.rules.activeSet", "Rules in use");
  assertDictionaryCopy(messages, "tenant.rules.noActiveSet", "No rules in use");
  assertLocalizedCopy(app, messages, "tenant.rules.noActiveSetBody", "Create and publish a rule, then choose it in a group's settings.");
  assert.doesNotMatch(app, /Production · version 3/u);
  assert.match(app, /RuleGovernanceDialog/u);
  assert.match(app, /\/api\/rule-sets\/compare/u);
  assert.match(app, /describeRuleChange\(change\)/u);
  assert.match(app, /fields\s*\.map\(\s*\(\s*field\s*\)\s*=>\s*\(?\s*<li\s+key=\{\s*field\.key\s*\}\s*>\s*<bdi>\s*\{\s*field\.summary\s*\}\s*<\/bdi>\s*<\/li>\s*\)?\s*,?\s*\)/u);
  assert.match(app, /t\(\s*kind === "UNCHANGED" &&\s*change\.kind === "CHANGED"\s*\? "tenant\.rules\.comparison\.noMaterialChanges"/u);
  assertDictionaryCopy(messages, "tenant.rules.comparison.noMaterialChanges", "Nothing changed");
  assert.match(css, /\.rule-change-evidence li\{[^}]*overflow-wrap:anywhere/u);
  assert.match(app, /expectedActiveRuleSetId/u);
  assert.match(app, /onClick=\{\(\) => openEditor\(rule\)\}\s*>\s*<bdi>\{rule\.name\}<\/bdi>/u, "every rule opens by its own name");
  assert.match(rulesRoute, /import type \{ TriggerRule \}/u);
  assert.doesNotMatch(rulesRoute, /withAdvancedMatcher|re2-wasm/u);
  assert.match(rulesRoute, /request\.headers\.get\("idempotency-key"\)/u);
  assert.match(rulesRoute, /Advanced expression creation requires the managed service/u);

  assert.match(app, /window\.history\[replace \? "replaceState" : "pushState"\]/u);
  assert.match(app, /useLayoutEffect\(\(\) => \{\s*const restore = \(event\?: PopStateEvent\) => \{/u);
  assert.match(app, /ref=\{pageHeadingRef\} tabIndex=\{-1\}/u);
  assert.match(app, /if \(sectionChanged \|\| \(event && next !== view\)\) focusPageHeading\(\)/u);
  assert.match(app, /if \(viewChanged \|\| sectionChanged \|\| accountOpen\) focusPageHeading\(\)/u);
  assert.match(app, /<Audit\s+rows=\{liveData\.audit\}\s+showDiagnostics=\{role === "auditor"\}\s+canExport=\{canExportAudit\}/u);
  assert.match(app, /action: friendlyAuditAction\(action, t\)/u);
  assert.doesNotMatch(app, /action: showDiagnostics \? label\(action\)/u);
  assert.match(app, /"WORKSPACE_USER", "WORKSPACE_AGENT"/u);
  assert.match(app, /\{canExport \? <PageActions><Button onClick=\{openExport\}>/u);
  assert.match(app, /\{canExport && exportOpen \? <ModalDialog/u);
  assert.match(app, /if \(tenantRole\) return <TenantWasalXApp/u);
  assert.doesNotMatch(app, /user\.role\s*\?\?\s*"tenant_owner"|isTenantRole\(\s*user\.role\s*,?\s*\)\s*\?\s*user\.role\s*:\s*"tenant_owner"/u);
  assert.match(app, /useState\(\s*\(\s*\)\s*=>\s*visibleNavigation\s*\.some\(\s*\(\s*\[\s*id\s*,?\s*\]\s*\)\s*=>\s*id\s*===\s*initialView\s*,?\s*\)\s*\?\s*initialView!\s*:\s*landing\s*,?\s*\)/u);
  assert.match(page, /initialView=\{initialView\}/u);
  assert.match(page, /role: String\(dashboard\.tenant\.role \?\? ""\)/u);
  assert.match(app, /href=\{`\/app\?\$\{query\}`\}/u);
  assert.match(app, /event\s*\.metaKey\s+\|\|\s+event\s*\.ctrlKey\s+\|\|\s+event\s*\.shiftKey\s+\|\|\s+event\s*\.altKey/u);
  assert.match(app, /<LocaleSwitcher\s+className=\{`top-locale-switcher /u);
  assert.match(await read("app/Shell.module.css"), /\.language button\[aria-pressed="true"\] \{\s*background: var\(--wx-color-surface\);/u);
  assert.match(app, /fetch\("\/api\/dashboard", \{ cache: "no-store"/u);
  assert.doesNotMatch(app, /useVisibleRefresh\(\(\) => \{[\s\S]{0,300}router\.refresh\(\)/u);
  assert.match(app, /window\.addEventListener\("popstate"/u);
  assert.match(app, /const title = TENANT_VIEW_TITLES\[view\]/u);
  assert.match(app, /const sectionTitle = place === "settings" \? t\(`shell\.settings\.\$\{settingsSection\}`\) : t\(title\[0\]\)/u);
  assert.doesNotMatch(app, /<title>\{`\$\{pageTitle\} · WasalX`\}<\/title>/u);
  assert.doesNotMatch(app, /<title>/u);
  assert.match(app, /data-application-ready=\{\s*shellHydrated && shellValidationState === "ready" \? "true" : "false"\s*\}/u);
  assert.doesNotMatch(app, /MutationObserver/u);
  assert.match(app, /document\.title = `\$\{documentTitle\} · WasalX`/u);
  assert.match(app, /if \(!tenantRole\) document\.title = `\$\{t\("tenant\.boundary\.error\.heading"\)\} · WasalX`/u);
  assert.match(page, /translate\(tenantViewTitle\(requested\)\[0\]\)/u);
  assertDictionaryCopy(await read("lib/i18n/messages/en/shell.ts"), "shell.view.overview", "Overview");
  assert.match(app, /useShellTheme\(\s*"tenant"/u);
  assert.match(app, /onThemeChange=\{chooseTheme\}/u, "an explicit theme, or following the device, is stored");
  assert.match(app, /className="button primary icon-action connect-number-action"[\s\S]*aria-label=\{t\("tenant\.connections\.connect"\)\}/u);
  assertDictionaryCopy(messages, "tenant.connections.connect", "Connect a number");
  assert.match(app, /const isDuplicateIdentityRejection/u);
  assert.match(app, /titleKey: "tenant\.connection\.guidance\.duplicateRemoved\.title"/u);
  assert.match(app, /bodyKey: "tenant\.connection\.guidance\.duplicateRemoved\.body"/u);
  assert.match(app, /\{t\(guidance\.titleKey\)\}/u);
  assert.match(app, /\{t\(guidance\.bodyKey\)\}/u);
  assertDictionaryCopy(messages, "tenant.connection.guidance.duplicateRemoved.title", "Duplicate number removed");
  assertDictionaryCopy(messages, "tenant.connection.guidance.duplicateRemoved.body", "Use the first one. It still works.");
  assertLocalizedCopy(app, messages, "tenant.connection.lifecycle.duplicateDisabled", "This is a duplicate. Use the number that already works.");
  assert.match(app, /updated=\{reconcileConnection\}/u);
  assert.match(app, /setDetail\(nextDetail\);\s*updated\(nextDetail\);/u);
  assert.match(app, /!isDuplicateIdentityRejection\((?:connection|row)\.action_reason\)/u);
  assert.match(app, /!isDuplicateIdentityRejection\(c\.action_reason\)/u);
  assert.match(app, /!isDuplicateIdentityRejection\(row\.action_reason\)/u);
  assert.doesNotMatch(css, /\.top-actions>\.connect-number-action|\.connect-number-action-label\{display:none\}/u);
  assert.match(css, /@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),input:where\(:not\(\[type="hidden"\]\):not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)\),select,textarea[^}]*min-block-size:44px/u);
  assert.match(css, /@media\(any-pointer:coarse\).*\.modal-head>button.*min-inline-size:44px/su);
  assert.match(css, /th,td small,\.support-layout [^\n]+font-size:var\(--wx-font-size-2\)/u);
  assert.doesNotMatch(css, /font-size:(?:9|10|11)px|font:(?:500|550|600|650) (?:9|10|11)px|font:9px/u);
  assert.doesNotMatch(css, /\.top-actions>\.button\.primary\{display:none\}/u);
});

test("tenant dialogs share one keyboard-focus contract without weakening confirmations", async () => {
  const [app, modal, css, tokens, messages] = await Promise.all([
    readTenantPortalSource(),
    read("app/ModalDialog.tsx"),
    read("app/globals.css"),
    read("app/design-system/tokens.css"),
    read("lib/i18n/messages/en/tenant.ts"),
  ]);
  assert.equal((app.match(/<dialog\b/gu) ?? []).length, 0, "tenant surfaces must delegate native dialog behavior");
  assert.equal((modal.match(/<dialog\b/gu) ?? []).length, 1, "only ModalDialog may render a native dialog");
  assert.equal((app.match(/<(?:ModalDialog|RecordPage)\b/gu) ?? []).length, 35, "every tenant dialog surface must use ModalDialog, directly or as a record page");
  assert.match(await read("app/RecordPage.tsx"), /<ModalDialog\s+\{\.\.\.props\}/u);
  for (const accessibleName of [
    'aria-labelledby="invite-member-title"',
    'aria-labelledby="rule-order-title"',
    'aria-labelledby="rule-history-title"',
    'aria-labelledby="reveal-message-title"',
    'aria-labelledby="delivery-detail-title"',
    'aria-labelledby="review-detail-title"',
  ]) {
    assert.ok(app.includes(accessibleName), `${accessibleName} must remain exposed by a managed dialog`);
  }
  assert.match(app, /aria-label=\{t\("tenant\.deliveries\.review\.deliveryOutcome\.retryLabel"\)\}/u);
  assertDictionaryCopy(messages, "tenant.deliveries.review.deliveryOutcome.retryLabel", "Confirm sending again");
  assert.match(modal, /export function ModalDialog/u);
  assert.match(app, /data-modal-initial-focus/u);
  assert.match(modal, /modal\.showModal\(\)/u);
  assert.match(modal, /onCancel=\{\(event\) => \{/u);
  assert.match(modal, /if \(event\.defaultPrevented\) return;/u);
  assert.match(modal, /onClose=\{/u);
  assert.match(modal, /close\(\);/u);
  assert.match(modal, /modal\.addEventListener\("keydown", retainFocus\)/u);
  assert.match(modal, /modal\.removeEventListener\("keydown", retainFocus\)/u);
  assert.match(modal, /event\.key === "Escape"[\s\S]*closeRef\.current\(\)/u);
  assert.doesNotMatch(modal, /document\.addEventListener\("keydown"/u);
  assert.match(modal, /restoreIsolation = isolateSiblings\(modal, document\.body\)/u);
  assert.match(modal, /closedby: "closerequest"/u);
  assert.match(modal, /\.modal-actions \.secondary:not\(:disabled\)/u);
  assert.doesNotMatch(modal, /fallbackLightDismiss/u);
  assert.match(modal, /previousFocus\?\.isConnected[\s\S]{0,100}document\.querySelector<HTMLElement>\("main h1"\)/u);
  assert.match(modal, /if \(target\?\.isConnected\) target\.focus\(\{ preventScroll: true \}\)/u);
  assert.match(modal, /export function InlineConfirmation/u);
  assert.match(modal, /data-inline-confirm-initial-focus/u);
  assert.match(modal, /confirmation\.closest\("dialog"\) \?\? document\.body/u);
  assert.match(modal, /sibling\.inert = true/u);
  assert.match(modal, /aria-modal="true"[\s\S]*role="alertdialog"/u);
  assert.match(modal, /busy\?: boolean/u);
  assert.match(modal, /aria-busy=\{busy \|\| undefined\}/u);
  assert.match(modal, /if \(!busyRef\.current\) cancelRef\.current\(\)/u);
  assert.match(modal, /document\.activeElement instanceof HTMLButtonElement[\s\S]{0,100}document\.activeElement\.disabled/u);
  for (const busyConfirmation of ["operating", "pending", "saving"]) {
    assert.match(app, new RegExp(`<InlineConfirmation\\s[^>]*?busy=\\{${busyConfirmation}\\}`));
  }
  assert.match(app, /\bconst\s+loadFence\s*=\s*useRef\(\s*createLatestRequestFence\(\s*\)\s*,?\s*\);[\s\S]{0,600}\/api\/deliveries/u);
  assert.match(app, /\bconst\s+loadFence\s*=\s*useRef\(\s*createLatestRequestFence\(\s*\)\s*,?\s*\);[\s\S]{0,600}\/api\/reviews/u);
  assert.match(app, /<InlineConfirmation/gu);
  assert.match(css, /\.modal-backdrop\{[^}]*border:0;[^}]*background:transparent/u);
  assert.match(css, /\.modal-backdrop:not\(\[open\]\)\{display:none\}/u);
  assert.match(await read("app/groups/GroupSetup.tsx"), /<RecordPage\s+close=\{requestClose\}/u);
  assert.match(await read("app/RecordPage.module.css"), /\.frame[^{]*\[open\] \{[^}]*padding-inline-start: var\(--record-start\);[^}]*background: transparent;/u, "a record page leaves the menu in view");
  assert.match(css, /\.modal-backdrop::backdrop\{[^}]*background:var\(--overlay\)/u);
  assert.match(tokens, /--wx-color-overlay: light-dark\(rgb\(24 24 27 \/ 32%\), rgb\(0 0 0 \/ 60%\)\)/u);
  assert.match(css, /\.theme-dark \.modal\{border-color:var\(--border-strong\)\}/u);
  assert.match(css, /\.modal\{[^}]*box-shadow:var\(--shadow\)/u);
  assert.match(css, /@media\(forced-colors:active\)\{\.modal\{border-color:CanvasText;box-shadow:none\}/u);
  assert.match(app, /\bresolutionCode:\s*"DELIVERY_RETRY_REQUESTED"\s*,\s*confirmation:\s*actionRetryConfirmation\b/u);
  assert.match(app, /setConfirmActionRetry\(\s*false\s*,?\s*\);\s*window\s*\.requestAnimationFrame\(\s*\(\s*\)\s*=>\s*actionRetryTrigger\s*\.current\s*\?\.focus\(\s*\)\s*,?\s*\)/u);
  assert.match(app, /\bpurpose:\s*"OPERATIONAL_REVIEW"\s*,\s*confirmation:\s*"REVEAL"/u);
});

test("tenant identity and provider visuals stay bidi-safe and token-driven", async () => {
  const [app, cases, css] = await Promise.all([
    readTenantPortalSource(),
    read("app/CaseLifecycle.tsx"),
    read("app/globals.css"),
  ]);
  assert.match(app, /<b dir="auto" title=\{user\.displayName\}>\{user\.displayName\}<\/b>/u);
  assert.match(cases, /<bdi dir="auto">\{row\.group_name\}<\/bdi>/u);
  for (const token of [
    "--wx-color-brand-start",
    "--wx-color-brand-end",
    "--wx-color-provider-waha",
    "--wx-color-qr-surface",
  ]) assert.ok(css.includes(`var(${token})`), `${token} must drive its tenant surface`);
  assert.doesNotMatch(css, /#a595ff|#6650db|#22a06b|border:8px solid #fff/u);
});

test("dense operational tables are contained inside their own mobile scrollers", async () => {
  const css = await read("app/globals.css");
  const frame = await read("app/Shell.module.css");
  assert.match(frame, /\n\.content \{[^}]*min-inline-size: 0;[^}]*overflow-x: clip;/u);
  assert.match(frame, /\n\.content > \* \{\s*min-inline-size: 0;\s*max-inline-size: 100%;/u);
  assert.match(css, /\.panel\{min-width:0;max-width:100%[;}]/u);
  assert.match(css, /\.table-scroll\{position:relative;width:100%;min-width:0;max-width:100%;padding-inline:var\(--wx-space-2\);overflow-x:auto;overflow-y:hidden;overscroll-behavior-inline:contain\}/u);
  assert.match(css, /\.table-scroll:focus-visible\{/u);
  assert.match(css, /\.table-scroll-cue\{/u);
});

test("large tenant workspaces load only when their route is selected", async () => {
  const [source, sharedUi] = await Promise.all([read("app/WasalXApp.tsx"), read("app/tenant-ui.tsx")]);
  const portal = readTenantPortalSource();
  const viewModules = ["BotAutomation", "ClientRouting", "CaseLifecycle", "InboxWorkspace", "SupportTeams", "MailboxAdministration",
    "WorkspaceAccess", "NativeRoutingSync", "MetaCostUsage", "MetaSignup", "MetaNumberRelease", "MetaTemplatePreparation", "MetaLegacyMigration",
    "MetaCoexistence", "MetaBillingDiagnostics", "MetaCustomerPaymentPolicy", "MetaRouting", "MetaSavedAccessActivation",
    "Connections", "ConnectionDetail", "Groups", "TenantSettings", "Rules", "Deliveries", "Audit", "TeamAccess"];
  for (const moduleName of viewModules) {
    assert.match(portal, new RegExp(`lazy\\(async \\(\\) => \\([\\s\\S]*import\\(\\"\\.\\.?/${moduleName}\\"\\)`));
    // The shell and its shared helpers are first-load; a static import there pulls the view back in.
    for (const firstLoad of [source, sharedUi]) {
      assert.doesNotMatch(firstLoad, new RegExp(`^import [^;]* from "\\./${moduleName}";`, "mu"), `${moduleName} must stay out of the first-load bundle`);
    }
  }
  assert.doesNotMatch(source, /import \{ CaseLifecycle \} from "\.\/CaseLifecycle"/u);
  assert.doesNotMatch(source, /import \{ BotAutomation, PluginCatalog \} from "\.\/BotAutomation"/u);
  assert.match(source, /const SupportAccess = lazy\(async \(\) => \(\{ default: \(await import\("\.\/TeamAccess"\)\)\.SupportAccess \}\)\);/u);
  assert.doesNotMatch(source, /^import [^;]* from "\.\/(?:ModalDialog|list-paging)";/mu);
  // Only on-demand dialogs use the close guard.
  for (const firstLoad of [source, sharedUi]) assert.doesNotMatch(firstLoad, /^import [^;]* from "\.\/dialog-close-guard";/mu);
  // vinext links a lazy module's stylesheet only once its chunk loads, so the
  // Connections Meta cost panel stays in first load to paint styled (#1429).
  assert.match(source, /^import \{ MetaCostDisclosure \} from "\.\/MetaCostDisclosure";$/mu);
  assert.match(source, /<Suspense fallback=\{<WorkspaceLoading \/>\}>/u);
});

test("tenant readiness waits for shell hydration and the primary view commit", async () => {
  const source = await read("app/WasalXApp.tsx");
  assert.match(
    source,
    /data-application-ready=\{\s*shellHydrated && shellValidationState === "ready" \? "true" : "false"\s*\}/u,
    "the server-rendered shell cannot advertise client readiness",
  );
  assert.match(
    source,
    /<Suspense fallback=\{<WorkspaceLoading \/>\}>\s*\{children\}\s*<WorkspaceViewReady view=\{view\} \/>\s*<\/Suspense>/u,
    "the readiness marker must commit with the primary view",
  );
  assert.match(
    source,
    /\[shellHydrated, setShellHydrated\] = useState\(false\);\s*useEffect\(\(\) => \{[\s\S]*?setShellHydrated\(true\)/u,
    "the shell publishes readiness after the first client commit",
  );
  const ast = ts.createSourceFile("WasalXApp.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const marker = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "WorkspaceViewReady")?.body?.getText(ast);
  assert.ok(marker, "the primary view owns its readiness lifecycle");
  assert.match(
    marker,
    /useLayoutEffect\(\s*\(\s*\)\s*=>\s*\{\s*const\s+main\s*=\s*document\.getElementById\(\s*"main-content"\s*,?\s*\);[\s\S]*?main\.dataset\.workspaceViewReady\s*=\s*view;\s*return\s+\(\s*\)\s*=>\s*\{[\s\S]*?delete\s+main\.dataset\.workspaceViewReady;/u,
    "the main landmark becomes ready on view commit and clears on cleanup",
  );
  assert.match(
    marker,
    /return null;/u,
    "the readiness marker leaves the settings and mailbox grids adjacent",
  );
});

test("shared shell stays truthful, bounded, and operable on mobile", async () => {
  const [source, css, messages] = await Promise.all([
    readTenantPortalSource(),
    read("app/globals.css"),
    read("lib/i18n/messages/en/tenant.ts"),
  ]);
  assert.match(source, /const transportReady =/u);
  assert.match(source, /const inboundReady =/u);
  const guidance = source.match(/const guidanceState = ([\s\S]*?);/u)?.[1];
  assert.ok(guidance);
  const evaluate = new Function("state", "transportReady", "routingHeld", "detail", "inboundReady", `return (${guidance});`);
  for (const [state, transport, held, reason, inbound, expected] of [
    ["WORKING", false, true, "CONFIGURATION_REQUIRED", false, "VERIFYING"],
    ["WORKING", true, true, "CONFIGURATION_REQUIRED", true, "META_ROUTING_REQUIRED"],
    ["WORKING", true, true, "NEGATIVE_PENDING", true, "META_ROUTING_HELD"],
    ["WORKING", true, false, null, false, "AWAITING_INBOUND"],
    ["WORKING", true, false, null, true, "WORKING"],
    ["FAILED", false, true, "CONFIGURATION_REQUIRED", false, "FAILED"],
  ]) assert.equal(evaluate(state, transport, held, { meta_routing_reason: reason }, inbound), expected);
  assertDictionaryCopy(messages, "tenant.connection.guidance.verifying.title", "Checking the number");
  assertDictionaryCopy(messages, "tenant.setup.providers.metaTitle", "One-to-one with customers");
  assertDictionaryCopy(messages, "tenant.setup.providers.metaBody", "Official WhatsApp");
  assert.doesNotMatch(messages, /groups when eligible/u);
  assert.doesNotMatch(source, /mobileNavigationOpen|sidebarPinned/u, "places are always visible, so no drawer has to trap focus");
  assert.match(css, /\.workspace-identity>b\{[^}]*-webkit-line-clamp:2;[^}]*overflow-wrap:anywhere;/u);
  assert.match(css, /\.operational-drawer-body>\*\{flex-shrink:0\}/u);
  assert.match(await read("app/Shell.module.css"), /\.tabs a\s*\{[^}]*white-space:\s*nowrap/u);
  assert.match(css, /\.modal-backdrop\[open\]\{display:grid;place-items:safe center\}/u);
  assert.match(await read("app/RecordPage.module.css"), /\.sheet[^{]* \{[^}]*inline-size: 100%;[^}]*block-size: 100%;[^}]*max-block-size: 100%;/u);
  assert.match(css, /\.routing-combobox-options\{position:relative/u);
});

test("deliveries distinguish first use from an empty filter",async()=>{
  const [source,messages]=await Promise.all([readTenantPortalSource(),read("lib/i18n/messages/en/tenant.ts")]);
  assert.match(source,/filtered\.length \? <DeliveryTable[\s\S]*title=\{t\(rows\.length \? "tenant\.deliveries\.empty\.filteredTitle" : "tenant\.deliveries\.empty\.title"\)/u);
  assertDictionaryCopy(messages,"tenant.deliveries.empty.title","No messages sent yet");
  assertDictionaryCopy(messages,"tenant.deliveries.empty.filteredTitle","No messages match");
});

test("workflow assignment health includes every operational state",async()=>{
  const source=await readBotsSource();
  assert.match(source,/failed: "automation\.status\.failed"/u);
  assert.match(source,/normalized\.includes\("action_required"\) \|\|\s*normalized\.includes\("degraded"\)/u);
});

test("routing does not claim no active version while older pages remain",async()=>{
  const source=await readCustomersSource();
  assert.match(source,/const active = versions\.find\(\(row\) => row\.state === "ACTIVE"\) \?\? null;/u);
  assert.match(source,/hasLoaded && !error && !versionCursor && !active \?/u);
  // Nor does it call a draft waiting, or count its changes, against a live version it has not loaded.
  assert.match(source,/\(active\s*\?\s*Number\(row\.version\) > Number\(active\.version\)\s*:\s*!versionCursor\)/u);
});

test("runtime modes and rule governance projections cannot masquerade as production", async () => {
  const [app, bridge, vite, backend, messages] = await Promise.all([
    readTenantPortalSource(),
    read("lib/control-plane-data.ts"),
    read("vite.config.ts"),
    read("lib/backend.ts"),
    read("lib/i18n/messages/en/tenant.ts"),
  ]);

  assertLocalizedCopy(app, messages, "tenant.environment.previewReadOnly", "Sample workspace · read only");
  assertLocalizedCopy(app, messages, "tenant.preview.title", "Read-only sample workspace");
  assert.match(app, /const canConfigure = !isPrivateDemo/u);
  assert.match(app, /const canReadCases = !isPrivateDemo/u);
  assert.match(app, /canInspect=\{!isPrivateDemo\}/u);
  assert.doesNotMatch(app, /Hosted workspace/u);
  assert.match(bridge, /ruleSets\.filter\(\(set\) => set\.state === "ACTIVE"\)/u);
  assert.match(bridge, /rule\.matcherType \?\? rule\.matcher_type/u);
  assert.match(bridge, /rule\.matcherOptions \?\? rule\.matcher_options/u);
  assert.match(bridge, /savedExamples: input\.savedExamples \?\? \[\]/u);
  assert.match(bridge, /headers: \{ "idempotency-key": idempotencyKey \}/u);
  assert.match(vite, /nodejs_compat_populate_process_env/u);
  for (const name of [
    "PORTAL_DATA_BACKEND",
    "PORTAL_FIXTURE_ROLE",
    "CONTROL_API_URL",
    "PORTAL_PUBLIC_ORIGIN",
    "PORTAL_COOKIE_SECURE",
  ]) assert.match(vite, new RegExp(`\\["${name}"`, "u"));
  assert.match(backend, /"d1"\s*\|\s*"fixture"\s*\|\s*"control-plane"/u);
});

test("group commands are configured through the governed rule form without raw JSON",async()=>{
  const [app,styles,en,ar]=await Promise.all([readTenantPortalSource(),read("app/globals.css"),read("lib/i18n/messages/en/tenant.ts"),read("lib/i18n/messages/ar/tenant.ts")]);
  assert.match(app, /fetch\(\s*"\/api\/bot-flows\/actions"\s*,\s*\{\s*cache:\s*"no-store"\s*,?\s*\}\s*,?\s*\)/u);
  assert.match(app, /\bgroupCommand:\s*\{\s*actionId:\s*form\.actionId\s*,\s*input:\s*Object\.fromEntries/u);
  assert.match(app, /hasBotActionCapability\(\s*row\s*,\s*"GROUP_COMMAND"\s*,?\s*\)/u);
  assert.doesNotMatch(app, /row\.kind\s*===\s*"HTTP_JSON"\s*&&\s*row\.http_method\s*===\s*"GET"/u);
  assert.match(app,/tenant\.rules\.command\.successReply/u);
  assert.match(app,/fetch\(\s*`\/api\/groups\?limit=200&after=/u);
  assert.match(app,/testGroupNameCounts\.get\(name\)[\s\S]{0,240}tenant\.rules\.tester\.groupOptionDetailed/u);
  assertDictionaryCopy(en,"tenant.rules.tester.groupOptionDetailed","{name} · {connection} · {members} members");
  assert.match(styles,/\.rule-command-input\{display:grid/u);
  for(const key of ["tenant.rules.command.title","tenant.rules.command.enable","tenant.rules.command.action","tenant.rules.command.successReply","tenant.rules.command.failureReply"]){assert.match(en,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"));assert.match(ar,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"))}
});

test("plugins are a reusable workspace surface and direct flows expose a visual canvas",async()=>{
  const [app,bots,canvas,styles,en,ar]=await Promise.all([readTenantPortalSource(),readBotsSource(),read("app/WorkflowCanvas.tsx"),read("app/globals.css"),read("lib/i18n/messages/en/automation.ts"),read("lib/i18n/messages/ar/automation.ts")]);
  assert.match(app,/\["plugins", "shell\.view\.plugins"/u);
  assert.match(app,/view === "plugins"[\s\S]*<PluginCatalog/u);
  assert.match(app,/view === "routing"[\s\S]*<ClientRouting/u);
  assert.match(bots,/export function PluginCatalog/u);
  assert.match(bots,/function groupActions\(rows: Row\[\]\)/u);
  assert.match(bots,/actionKey: row\.id \? originalKey : `\$\{pluginKey\}\.\$\{actionKey\}`/u);
  assert.match(bots,/fetch\(\s*"\/api\/bot-flows\/actions\/credential"/u);
  assert.match(bots,/fetch\("\/api\/client-routing\/integrations"/u);
  assert.match(bots,/plugins\.form\.connectedAccount/u);
  assert.match(bots,/href="\/app\?view=connections"/u);
  assert.match(bots,/type="password"/u);
  assert.doesNotMatch(bots,/placeholder="secret:\/\//u);
  assert.match(bots,/definition: value,[\s\S]*<WorkflowCanvas\s+\{\.\.\.shared\}[\s\S]*setDefinition=\{setValue\}/u);
  assert.match(bots, /scrollIntoView\(\s*\{\s*behavior:\s*"auto"\s*,\s*block:\s*"nearest"\s*,?\s*\}\s*,?\s*\)/u);
  assert.match(bots,/id="bot-flow-error"[\s\S]*role="alert"/u);
  assert.match(canvas,/change\.dragging !== true/u);
  assert.match(canvas,/onNodeDragStop=\{finishNodeDrag\}/u);
  assert.match(bots,/setPresentation\(\(current\) => \{[\s\S]*\.\.\.current\.nodePositions, \[nodeId\]: position/u);
  assert.match(bots,/automationDraftKey\("flow", recoveryScope, recoveryKey\)/u);
  assert.match(canvas,/<ReactFlow[\s\S]*nodesConnectable[\s\S]*nodesDraggable[\s\S]*nodesFocusable/u);
  assert.match(canvas, /<MiniMap\s+pannable\s+zoomable/u);
  assert.match(canvas,/reconnectWorkflowNode/u);
  assert.match(bots,/className=\{`plugin-list \$\{styles\.list\}`\}/u);
  assert.match(styles,/\.workflow-canvas/u);
  for(const key of ["plugins.catalog.title","plugins.form.pluginKey","bot.canvas.region"]){assert.match(en,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"));assert.match(ar,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"))}
});

test("Connections manages shared OAuth data-service bindings",async()=>{
  const [app,routing,visibleRefresh,bots,callback,enTenant,arTenant,enAutomation,arAutomation]=await Promise.all([
    readTenantPortalSource(),
    readCustomersSource(),
    read("app/use-visible-refresh.ts"),
    readBotsSource(),
    read("app/api/client-routing/oauth/notion/callback/route.ts"),
    read("lib/i18n/messages/en/tenant.ts"),
    read("lib/i18n/messages/ar/tenant.ts"),
    read("lib/i18n/messages/en/automation.ts"),
    read("lib/i18n/messages/ar/automation.ts"),
  ]);
  assert.match(app,/const ConnectedDataServices = lazy\(async \(\) => \(\{\s*default: \(await import\("\.\/customers\/ConnectedDataServices"\)\)\s*\.ConnectedDataServices,?\s*\}\)\)/u);
  assert.match(app, /<ConnectedDataServices\s+canWrite=\{\s*canConfigure\s*\}\s+mutationHeaders=\{\s*mutationHeaders\s*\}\s*\/>/u);
  assert.match(routing,/export function ConnectedDataServices/u);
  assert.match(routing, /Promise\.all\(\s*\[\s*routingCapabilitiesData\(\s*requestError\s*,\s*controller\.signal\s*,?\s*\),\s*routingIntegrationData\(\s*requestError\s*,\s*controller\.signal\s*,?\s*\)/u);
  assert.match(routing, /\bconst\s+sequence\s*=\s*\+\+loadSequence\.current;[\s\S]*loadController\s*\.current\s*\?\.abort\(\s*\);[\s\S]*sequence\s*===\s*loadSequence\.current/u);
  assert.match(routing, /sourceSignal\s*\?\.addEventListener\(\s*"abort"\s*,\s*abortFromSource\s*,\s*\{\s*once:\s*true\s*,?\s*\}\s*,?\s*\)/u);
  assert.match(routing, /\bif\s*\(\s*!isCurrent\(\s*\)\s*\)\s*return;[\s\S]*setNotionOAuthEnabled/u);
  assert.match(routing, /routingCapabilitiesData\(\s*requestError:\s*\(\s*status:\s*number\s*\)\s*=>\s*string\s*,\s*signal\?:\s*AbortSignal\s*,?\s*\)[\s\S]*cache:\s*"no-store"\s*,\s*signal\s*,/u);
  assert.match(routing, /routingIntegrationData\(\s*requestError:\s*\(\s*status:\s*number\s*\)\s*=>\s*string\s*,\s*signal\?:\s*AbortSignal\s*,?\s*\)[\s\S]*cache:\s*"no-store"\s*,\s*signal\b/u);
  assert.match(routing, /useVisibleRefresh\(\s*\(\s*signal\s*\)\s*=>\s*load\(\s*true\s*,\s*signal\s*,?\s*\)\s*,\s*!loading\s*&&\s*!refreshing\s*&&\s*!connecting\s*,?\s*\)/u);
  assert.match(visibleRefresh, /\bif\s*\(\s*document\s*\.visibilityState\s*!==\s*"visible"\s*\)\s*\{[^{}]*?\bactive\s*\?\.abort\(\s*\)/u);
  assert.match(routing,/fetch\(\s*"\/api\/client-routing\/integrations\/notion\/start"/u);
  assert.match(routing, /row\.id\s*===\s*hint\.integrationId\s*&&\s*row\.state\s*===\s*"CONNECTED"/u);
  assert.match(routing, /window\s*\.sessionStorage\s*\.setItem\(\s*pendingDataConnectionKey\s*,\s*integrationId\s*,?\s*\)/u);
  assert.match(routing,/<ul className="data-connection-list">/u);
  assert.match(routing,/<bdi>\{integration\.display_name\}<\/bdi>/u);
  assert.match(routing,/routing\.integrations\.emptyReadOnly/u);
  assert.doesNotMatch(routing,/className="panel routing-integrations"/u);
  assert.match(routing,/integrations=\{integrations\}/u);
  assert.match(bots, /href="\/app\?view=connections"\s+target="_blank"\s+rel="noopener noreferrer"/u);
  assert.match(bots,/plugins\.form\.opensInNewTab/u);
  assert.match(callback, /destination\s*\.searchParams\s*\.set\(\s*"view"\s*,\s*"connections"\s*,?\s*\)/u);
  assert.match(callback, /destination\s*\.searchParams\s*\.set\(\s*"routingIntegration"\s*,\s*"refresh"\s*,?\s*\)/u);
  for(const key of ["tenant.connections.messagingTitle","tenant.connections.connect"]){
    assert.match(enTenant,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"));
    assert.match(arTenant,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"));
  }
  for(const key of ["plugins.form.opensInNewTab","routing.integrations.loading","routing.integrations.connectedWorkspace","routing.integrations.refresh","routing.integrations.reconnect","routing.integrations.recoveryConnecting","routing.integrations.recoveryRevoked","routing.integrations.emptyReadOnly","routing.errors.integrationStatus","routing.errors.integrationNotReady"]){
    assert.match(enAutomation,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"));
    assert.match(arAutomation,new RegExp(`"${key.replaceAll(".","\\.")}":`,"u"));
  }
  assert.doesNotMatch(enAutomation,/Data workspace connections are not configured in this deployment/u);
  assert.doesNotMatch(arAutomation,/not configured in this deployment/u);
});

test("lazy slots in panels, drawers and dialogs use a compact, accurately labelled loading state", async () => {
  const source = readTenantPortalSource();
  const [english, arabic] = await Promise.all([
    read("lib/i18n/messages/en/tenant.ts"),
    read("lib/i18n/messages/ar/tenant.ts"),
  ]);
  assert.equal(
    [...source.matchAll(/<Suspense fallback=\{<WorkspaceLoading \/>\}>/gu)].length,
    1,
    "WorkspaceLoading is only for the shared primary-view boundary",
  );
  const views = [
    ...source.matchAll(/<WorkspaceView view=\{view\}>\s*<(\w+)/gu),
  ].map((match) => match[1]);
  assert.deepEqual(views, [
    "HomeOverview",
    "Connections",
    "Reports",
    "AutomationLibrary",
    "Groups",
    "Rules",
    "BotAutomation",
    "PluginCatalog",
    "ClientRouting",
    "InboxWorkspace",
    "CaseLifecycle",
    "Deliveries",
    "TeamAccess",
    "Billing",
    "SupportAccess",
    "Audit",
    "Releases",
    "SetupScreen",
    "Developer",
    "Settings",
  ]);
  const wrapped = (fallback) => [...source.matchAll(new RegExp(String.raw`<Suspense fallback=\{<${fallback}(?: quiet=\{!metaSectionLoaded\})? />\}>\s*(?:\{[^<]*)?<(\w+)`, "gu"))].map((match) => match[1]);
  const slots = wrapped("SectionLoading");
  for (const slot of ["MetaCostUsage", "SupportTeams", "MailboxAdministration", "ConnectedDataServices", "MetaNumberRelease", "MetaSignup", "NativeRoutingSync", "WorkspaceAccess"]) {
    assert.ok(slots.includes(slot), `${slot} must load with the compact SectionLoading state`);
  }
  assert.equal(slots.filter((slot) => slot === "MetaSignup").length, 2, "the reconnect section and the add-connection dialog both stay compact");
  assert.match(source, /function SectionLoading\(\{ quiet = false \}: \{ quiet\?: boolean \}\) \{[\s\S]*?className="review-loading compact" role=\{quiet \? undefined : "status"\}>[\s\S]*?t\("tenant\.loading\.section"\)/u);
  assert.match(source, /function WorkspaceLoading\(\) \{[\s\S]*?className="review-loading workspace-loading" role="status">[\s\S]*?t\("tenant\.loading\.workspace"\)/u);
  for (const name of ["WorkspaceLoading", "SectionLoading"]) {
    const body = source.slice(source.indexOf(`function ${name}(`), source.indexOf("\n}\n", source.indexOf(`function ${name}(`)));
    assert.doesNotMatch(body, /aria-busy|aria-live/u, `${name} is one plain status region; busy hides its announcement`);
  }
  // A revoked Meta connection loads number release beside the Meta section; only the Meta section announces,
  // unless the Meta section code is already cached and its slot does not suspend (#325).
  assert.deepEqual([...source.matchAll(/<Suspense fallback=\{<SectionLoading quiet=\{!metaSectionLoaded\} \/>\}>\s*<(\w+)/gu)].map((match) => match[1]), ["MetaNumberRelease"]);
  assert.match(source, /\blet\s+metaSectionLoaded\s*=\s*false;\s*const\s+MetaTemplatePreparation\s*=\s*lazy\(\s*async\s+\(\s*\)\s*=>\s*\{\s*const\s+\{\s*MetaTemplatePreparation:\s*loaded\s*,?\s*\}\s*=\s*await\s+import\(\s*"\.\/MetaTemplatePreparation"\s*,?\s*\);\s*metaSectionLoaded\s*=\s*true;/u);
  // One boundary holds every fold of the official number. Templates have a tab of their own, and only the open tab is exposed, so one section announces.
  const official = source.match(/\{official \? \(\s*<div data-number-account hidden=\{tab !== "account"\}>\s*<Card [^>]*>\s*<h3 [^>]*>\{t\("number\.official\.title"\)\}<\/h3>\s*(?:\{revoked \? <p [^>]*>\{t\("number\.official\.revokedNote"\)\}<\/p> : null\}\s*)?<Suspense fallback=\{<SectionLoading \/>\}>\s*(<Fold id="access"[\s\S]*?)<\/Suspense>\s*<\/Card>/u)?.[1];
  assert.ok(official, "the official number folds share one compact loading state");
  assert.match(official, /<Fold id="move" /u);
  assert.match(source, /<div className=\{styles\.templates\}(?: data-number-templates)? hidden=\{tab !== "templates"\}>\s*(?:\{revoked \? <p [^>]*>\{t\("number\.official\.revokedNote"\)\}<\/p> : null\}\s*)?<Suspense fallback=\{<SectionLoading \/>\}>\s*\{!sessionExpired \? <MessageTemplates [^\n]*\s*\{!sessionExpired(?: && !revoked)? \? <MetaTemplatePreparation/u);
  // Skeleton loaders keep aria-busy on the skeleton and announce through one plain status inside it (#325).
  const skeletons = [readTenantPortalSource(), ...await Promise.all([readBotsSource(), readCustomersSource(), read("app/CaseLifecycle.tsx"), read("app/NativeRoutingSync.tsx")])].join("\n");
  assert.deepEqual([...skeletons.matchAll(/<\w+ [^>]*role="status"[^>]*>/gu)].map((match) => match[0]).filter((tag) => tag.includes("aria-busy")), [], "a live region is never busy");
  const statuses = [...skeletons.matchAll(/<\w+\s+className=(?:"[^"]*"|\{[^}]*\})\s+aria-busy="true"\s*>\s*<p\s+className="sr-only"\s+role="status"\s+aria-label=\{t\("([\w.]+)"\)\}\s*>\s*\{t\("\1"\)\}\s*<\/p>/gu)].map((match) => match[1]);
  assert.deepEqual(statuses, ["tenant.settings.loading", "tenant.privacy.loading", "tenant.privacy.detail.loading", "tenant.team.loading", "bot.loading", "bot.flows.loadingDetail", "bot.conversations.loadingExecution", "plugins.loading", "bot.canvas.loading", "routing.loading", "routing.detail.loading", "cases.loading"]);
  assert.match(skeletons, /className="panel bot-loading"\s+aria-busy="true"\s*>\s*<p className="sr-only" role="status" aria-label=\{t\("bot\.loading"\)\}>/u);
  assert.match(skeletons, /className="panel bot-loading" aria-busy="true">\s*<p className="sr-only" role="status" aria-label=\{t\("routing\.loading"\)\}>\s*\{t\("routing\.loading"\)\}\s*<\/p>/u);
  assert.match(skeletons, /className=\{styles\.skeleton\} aria-busy="true"><p className="sr-only" role="status" aria-label=\{t\("cases\.loading"\)\}>\{t\("cases\.loading"\)\}<\/p>/u);
  assert.match(skeletons, /className="data-connections-loading" role="status">\s*\{t\("routing\.integrations\.loading"\)\}/u);
  assert.match(skeletons, /aria-labelledby=\{titleId\}>/u);
  assert.doesNotMatch(await read("app/NativeRoutingSync.tsx"), /aria-busy/u, "NativeRoutingSync announces via role=status without wrapping it in aria-busy");
  assert.match(skeletons, /<div role="status">\s*<b>\{t\(displayState \? `nativeRouting\.state/u);
  // Queue defaults inline editor preserves WCAG 2.4.3 focus on open, cancel, and save (#1531).
  const nativeRoutingSource = await read("app/NativeRoutingSync.tsx");
  assert.match(nativeRoutingSource, /<h2 id=\{titleId\} ref=\{heading\} tabIndex=\{-1\}>/u);
  assert.match(nativeRoutingSource, /<h3 ref=\{editorHeading\} tabIndex=\{-1\}>/u);
  assert.match(nativeRoutingSource, /ref=\{editButton\}/u);
  assert.match(nativeRoutingSource, /if \(editorOpen\) editorHeading\.current\?\.focus\(\);/u);
  assert.match(nativeRoutingSource, /\(editButton\.current \?\? heading\.current\)\?\.focus\(\);/u);
  assert.match(nativeRoutingSource, /if \(input\.action === "SAVE_DEFAULTS"\) closeEditor\(\);/u);
  assert.match(nativeRoutingSource, /onClick=\{closeEditor\}>\{t\("automation\.common\.cancel"\)\}/u);
  // Release simulations wait for the busy container, never a busy live region (#338).
  for (const simulation of ["simulation-remaining-quality", "simulation-shared-readonly", "simulation-routing-quality"]) {
    const script = await read(`scripts/release/${simulation}.mjs`);
    assert.doesNotMatch(script, /\[role=status\]\[aria-busy=true\]/u, `${simulation} waits for a busy live region`);
    assert.match(script, /\[aria-busy=true\]:has\(> \[role=status\]\)/u, `${simulation} waits for the busy loader`);
  }
  assert.match(english, /"tenant\.loading\.section":\s*"Loading this section…"/u);
  assert.match(arabic, /"tenant\.loading\.section":\s*"جارٍ تحميل هذا القسم…"/u);
});

test("decorative arrows follow the reading direction and stay hidden from screen readers", async () => {
  const [styles, ...sources] = await Promise.all([
    read("app/globals.css"),
    readTenantPortalSource(),
    readBotsSource(),
    read("app/platform/MetaTransitionOperator.tsx"),
  ]);
  assert.match(styles, /\.reading-arrow\{display:inline-block;vertical-align:-\.125em\}\n\.reading-arrow svg\{display:block;inline-size:1em;block-size:1em\}\n\[dir="rtl"\] \.reading-arrow svg\{transform:scaleX\(-1\)\}/u);
  for (const source of sources) {
    // Arrows are the icon set's drawn arrow (#326), never a text character that changes with the font.
    assert.doesNotMatch(source, /[\u2190\u2192]/u, "no text arrows");
    const arrows = source.split('className="reading-arrow"').length - 1;
    assert.ok(arrows > 0);
    assert.equal([...source.matchAll(/<span\s+className="reading-arrow"\s+aria-hidden="true"\s*>\s*<MarketingIcon\s+name="arrow"\s*\/>\s*<\/span>/gu)].length, arrows, "every arrow is a mirrored, aria-hidden drawn reading-arrow");
  }
});

const lazyRoot = "/repo";
const lazyContext = {
  resolve: async (specifier) => ({
    id: `${lazyRoot}/app/${specifier.slice(2)}.tsx?v=1`,
  }),
  error: (message) => {
    throw new Error(message);
  },
};
const lazyTransform = (code, id) => {
  const plugin = lazyViewStyles();
  plugin.configResolved({ root: lazyRoot });
  return plugin.transform.handler.call(lazyContext, code, id);
};

test("the lazy view style step runs only in the SSR build", () => {
  const plugin = lazyViewStyles();
  assert.equal(plugin.apply, "build");
  assert.equal(plugin.applyToEnvironment({ name: "ssr" }), true);
  assert.equal(plugin.applyToEnvironment({ name: "client" }), false);
  assert.equal(plugin.applyToEnvironment({ name: "rsc" }), false);
});

test("SSR wraps each React.lazy call in app code with its client manifest module ids (#1464)", async () => {
  const code = [
    'import { lazy as load, useState } from "react";',
    'const Cases = load(async () => ({ default: (await import("./CaseLifecycle")).CaseLifecycle }));',
    'const Canvas = load(() => import("./nested/WorkflowCanvas").then((module) => ({ default: module.WorkflowCanvas })));',
    'const later = () => import("./NotAView");',
    "",
  ].join("\n");
  const { code: output } = await lazyTransform(code, `${lazyRoot}/app/Shell.tsx`);
  assert.ok(
    output.includes(
      'const Cases = __withLazyViewStyles(load(async () => ({ default: (await import("./CaseLifecycle")).CaseLifecycle })), ["app/CaseLifecycle.tsx"]);',
    ),
  );
  assert.ok(
    output.includes(
      'const Canvas = __withLazyViewStyles(load(() => import("./nested/WorkflowCanvas").then((module) => ({ default: module.WorkflowCanvas }))), ["app/nested/WorkflowCanvas.tsx"]);',
    ),
  );
  assert.ok(output.includes('const later = () => import("./NotAView");'));
  assert.match(
    output,
    /\nimport \{ withLazyViewStyles as __withLazyViewStyles \} from "[^"]*\/build\/lazy-view-styles\.ts";\n$/u,
  );
});

test("SSR leaves code outside app, without React.lazy, or without lazy imports untouched", async () => {
  const lazyCode =
    'import { lazy } from "react";\nconst View = lazy(async () => ({ default: (await import("./View")).View }));\n';
  assert.equal(await lazyTransform(lazyCode, `${lazyRoot}/lib/view.tsx`), null);
  assert.equal(await lazyTransform(lazyCode, "\0virtual:app/view.tsx"), null);
  assert.equal(
    await lazyTransform(
      'import { lazy } from "other";\nconst View = lazy(() => import("./View"));\n',
      `${lazyRoot}/app/a.tsx`,
    ),
    null,
  );
  assert.equal(
    await lazyTransform(
      'import { lazy } from "react";\nconst View = lazy(load);\n',
      `${lazyRoot}/app/b.tsx`,
    ),
    null,
  );
});

test("SSR fails the build when a lazy import resolves outside the project", async () => {
  const outside = {
    ...lazyContext,
    resolve: async () => ({ id: "/elsewhere/View.tsx" }),
  };
  const plugin = lazyViewStyles();
  plugin.configResolved({ root: lazyRoot });
  await assert.rejects(
    plugin.transform.handler.call(
      outside,
      'import { lazy } from "react";\nconst View = lazy(() => import("./View"));\n',
      `${lazyRoot}/app/c.tsx`,
    ),
    /Cannot resolve lazy import "\.\/View" in app\/c\.tsx inside the project root\./u,
  );
});

test("rendering a wrapped view hoists only its client stylesheets", async () => {
  setPagesClientAssets({
    dynamicPreloads: {
      "app/CaseLifecycle.tsx": [
        "/_next/static/chunks/CaseLifecycle-a.js",
        "/_next/static/css/CaseLifecycle-a.css",
      ],
      "app/Other.tsx": ["/_next/static/css/Other-b.css"],
    },
  });
  try {
    const View = withLazyViewStyles(
      lazy(async () => ({
        default: () => createElement("section", null, "cases"),
      })),
      ["app/CaseLifecycle.tsx"],
    );
    const { prelude } = await prerenderToNodeStream(
      createElement(
        "html",
        null,
        createElement("head"),
        createElement(
          "body",
          null,
          createElement(Suspense, { fallback: "loading" }, createElement(View)),
        ),
      ),
    );
    let markup = "";
    for await (const chunk of prelude) markup += chunk;
    const links = markup.match(/<link[^>]*>/gu) ?? [];
    const stylesheet = links.filter((link) =>
      link.includes('href="/_next/static/css/CaseLifecycle-a.css"'),
    );
    assert.equal(stylesheet.length, 1, markup);
    assert.match(stylesheet[0], /rel="stylesheet"/u);
    assert.match(stylesheet[0], /data-precedence="dynamic"/u);
    assert.ok(
      markup.indexOf("CaseLifecycle-a.css") < markup.indexOf("</head>"),
      markup,
    );
    assert.ok(markup.includes("<section>cases</section>"), markup);
    assert.ok(!markup.includes("CaseLifecycle-a.js"), markup);
    assert.ok(!markup.includes("Other-b.css"), markup);
  } finally {
    setPagesClientAssets({});
  }
});
