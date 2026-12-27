import { formatDateTime } from "../lib/i18n/format.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ScrollRegion as ScrollRegionComponent } from "../app/tenant-ui.tsx";

import {
  confirmUnsavedNavigation,
  createLatestRequestFence,
  operatorFailureMessage,
  operatorResponseFailure,
  parseReviewSummary,
  readReviewSummaryResponse,
  refreshReviewSummary,
  shouldPauseAutomaticRefresh,
  unmatchedReviewItems,
  visibleReviewMetadata,
  type ReviewSummary,
} from "../lib/operator-ui.ts";

test("coded operator failures preserve localized structured reauthentication", async () => {
  const failure = await operatorResponseFailure(
    new Response(JSON.stringify({ code: "REAUTHENTICATION_REQUIRED" }), { status: 403 }),
    "fallback",
    "en",
  );
  assert.equal(failure.code, "REAUTHENTICATION_REQUIRED");
  assert.notEqual(failure.message, "fallback");

  const arabic = await operatorResponseFailure(
    new Response(JSON.stringify({ code: "REAUTHENTICATION_REQUIRED" }), { status: 403 }),
    "fallback",
    "ar",
  );
  assert.equal(arabic.code, "REAUTHENTICATION_REQUIRED");
  assert.notEqual(arabic.message, failure.message);
});

test("same-document navigation confirms only when an unsaved surface is present", () => {
  const calls: string[] = [];
  const clean = { querySelector: () => null } as unknown as Pick<Document, "querySelector">;
  const dirty = { querySelector: () => ({}) } as unknown as Pick<Document, "querySelector">;
  const confirm = (message: string) => { calls.push(message); return false; };
  assert.equal(confirmUnsavedNavigation("leave?", clean, confirm), true);
  assert.equal(confirmUnsavedNavigation("leave?", dirty, confirm), false);
  assert.deepEqual(calls, ["leave?"]);
});

test("automatic refresh pauses only for active editing surfaces", () => {
  const selectors: string[] = [];
  const cleanForm = {
    querySelector: (selector: string) => { selectors.push(selector); return null; },
  } as unknown as Pick<Document, "querySelector">;
  const activeEditor = {
    querySelector: () => ({}),
  } as unknown as Pick<Document, "querySelector">;
  assert.equal(shouldPauseAutomaticRefresh(cleanForm), false);
  assert.equal(shouldPauseAutomaticRefresh(activeEditor), true);
  assert.deepEqual(selectors, [
    '[data-unsaved="true"], dialog[open] form, [contenteditable="true"]',
  ]);
});

test("latest-request fence rejects a result after inputs change", async () => {
  const fence = createLatestRequestFence();
  const first = fence.begin();
  const deferred = Promise.resolve("old result");
  fence.invalidate();
  assert.equal(fence.isCurrent(first), false);
  assert.equal(await deferred, "old result");
  const second = fence.begin();
  assert.equal(fence.isCurrent(second), true);
});

test("ordinary review evidence is explicitly allowlisted while diagnostics remain available", () => {
  const metadata = {
    reference_count: 3,
    media_type: "image/jpeg",
    retry_requires_confirmation: true,
    error_codes: ["provider-secret-code"],
    provider_status: "opaque-provider-state",
    action_key: "shipment.update",
    reprocess_error_code: "INTERNAL_FAILURE",
  };
  assert.deepEqual(visibleReviewMetadata(metadata, false), [
    ["reference_count", 3],
    ["media_type", "image/jpeg"],
    ["retry_requires_confirmation", true],
  ]);
  assert.deepEqual(visibleReviewMetadata(metadata, true), Object.entries(metadata));
});

test("review notification dedupe prefers the friendly ticket number", () => {
  const failed = [{ ticket_number: "#91022" }];
  const reviews = [
    { id: "same", zammad_ticket_id: "22", ticket_number: "91022" },
    { id: "other", zammad_ticket_id: "23", ticket_number: "91023" },
    { id: "ticketless" },
  ];
  assert.deepEqual(unmatchedReviewItems(failed, reviews).map((row) => row.id), ["other", "ticketless"]);
});

type ScrollRegionProps = Parameters<typeof ScrollRegionComponent>[0];

// @ts-expect-error A scroll region needs an accessible name.
const unnamed: ScrollRegionProps = { className: "wrap" };
// @ts-expect-error A scroll region takes its name from one source.
const twoNames: ScrollRegionProps = { "aria-label": "Rates", "aria-labelledby": "rates-title" };
void unnamed; void twoNames;

test("ScrollRegion renders a named region that keyboard users can focus", async () => {
  const source = await readFile(new URL("../app/tenant-ui.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("tenant-ui.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "ScrollRegion");
  assert.ok(declaration, "tenant-ui exports the shared ScrollRegion");
  const compiled = ts.transpileModule(declaration.getText(ast).replace(/^export /u, ""), { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText;
  const ScrollRegion = new Function("React", `${compiled};return ScrollRegion;`)(React) as typeof ScrollRegionComponent;
  const render = (props: ScrollRegionProps) => renderToStaticMarkup(React.createElement(ScrollRegion, props, "rows"));

  const labelled = render({ "aria-label": "Rates", className: "wrap" });
  assert.match(labelled, /^<div [^>]*role="region"[^>]*>rows<\/div>$/u);
  assert.match(labelled, /tabindex="0"/u);
  assert.match(labelled, /aria-label="Rates"/u);
  assert.match(labelled, /class="wrap"/u);
  const byHeading = render({ "aria-labelledby": "drawer-title" });
  assert.match(byHeading, /aria-labelledby="drawer-title"/u);
  assert.match(byHeading, /role="region"/u);
  // Callers cannot turn the region into something unfocusable or unnamed by role.
  const overridden = render({ "aria-label": "Rates", ...({ role: "presentation", tabIndex: -1 } as object) });
  assert.match(overridden, /role="region"/u);
  assert.match(overridden, /tabindex="0"/u);
});

test("cost usage preserves both period edits queued in one render", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-03T00:00:00Z") });
  const source = await readFile(new URL("../app/MetaCostUsage.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("MetaCostUsage.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "MetaCostUsage");
  assert.ok(declaration, "The cost usage component is available");
  const compiled = ts.transpileModule(declaration.getText(ast).replace(/^export /u, ""), { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText;
  const load = (name: string) => {
    const helper = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(helper, `${name} is available`);
    return new Function(`${ts.transpileModule(helper.getText(ast).replace(/^export /u, ""), {}).outputText};return ${name};`)();
  };
  // The period fields are the shared NativeDateField (#1445); here it renders its label and the plain native input.
  const NativeDateField = ({ label, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { label: React.ReactNode }) =>
    React.createElement("label", null, label, React.createElement("input", props));
  const CostUsage: typeof import("../app/MetaCostUsage.tsx").MetaCostUsage = new Function(
    "React", "useState", "useRef", "useEffect", "useCallback", "useI18n", "useVisibleRefresh", "styles", "NativeDateField", "utcMonth", "formatDateTime",
    `${compiled};return MetaCostUsage;`,
  )(React, React.useState, React.useRef, React.useEffect, React.useCallback, () => ({ t: (key: string) => key, locale: "en" }), () => {}, {}, NativeDateField, load("utcMonth"), formatDateTime);

  const from = "2026-10-01T00:00";
  const to = "2026-11-01T00:00";
  type Field = React.InputHTMLAttributes<HTMLInputElement> & { children?: React.ReactNode };
  function periodFields(children: React.ReactNode): React.ReactElement<Field>[] {
    return React.Children.toArray(children).flatMap(node => {
      if (!React.isValidElement<Field>(node)) return [];
      return node.type === NativeDateField && node.props.type === "datetime-local" ? [node] : periodFields(node.props.children);
    });
  }
  function EditPeriod() {
    const [edited, setEdited] = React.useState(false);
    const content = CostUsage({ open: true, canExport: false });
    if (!edited) {
      // Dispatch both handlers from the same render before React applies the queued state.
      const [start, end] = periodFields(content);
      assert.ok(start?.props.onChange && end?.props.onChange);
      const event = (value: string) => ({ target: { value }, currentTarget: { value } }) as React.ChangeEvent<HTMLInputElement>;
      start.props.onChange(event(from));
      end.props.onChange(event(to));
      setEdited(true);
    }
    return content;
  }

  const html = renderToStaticMarkup(React.createElement(EditPeriod));
  assert.doesNotMatch(html, /cost\.invalidPeriod/u, "Both edits should form a valid period for the cost request");
  assert.ok(html.includes(`value="${from}"`) && html.includes(`value="${to}"`), "Both date inputs should retain their edited values");
  assert.match(html, /<option value="custom" selected="">/u, "Edited dates are not shown as a listed month");
  assert.doesNotMatch(html, /hidden=""/u, "The exact dates stay visible while they are in use");

  const utcMonth = load("utcMonth");
  assert.deepEqual(utcMonth(new Date("2026-12-31T23:30:00-05:00"), 0), { from: "2027-01-01T00:00", to: "2027-02-01T00:00" }, "Months follow UTC");
  assert.deepEqual(utcMonth(new Date("2026-01-31T12:00:00Z"), 2), { from: "2025-11-01T00:00", to: "2025-12-01T00:00" });

  // Each purpose and traffic source keeps its own exact amounts; none are added together or lost.
  const total = (purpose: string, evidenceMode: string, amount: string | null) => ({ purpose, evidenceMode, amount });
  const groups = load("costSummaries")({
    coverage: [{ purpose: "UPSTREAM_REFERENCE", evidence_mode: "LIVE", delivered: 2 }],
    totals: [total("UPSTREAM_REFERENCE", "LIVE", "12345678901234567890.12"), total("UPSTREAM_REFERENCE", "LIVE", null), total("CUSTOMER_TARIFF", "LIVE", "0.01")],
  }) as { purpose: string; counts: unknown; totals: { amount: string | null }[] }[];
  assert.deepEqual(groups.map(group => [group.purpose, group.counts !== null, group.totals.map(item => item.amount)]), [
    ["UPSTREAM_REFERENCE", true, ["12345678901234567890.12", null]],
    ["CUSTOMER_TARIFF", false, ["0.01"]],
  ]);
});

test("the template list groups languages under one name and searches names and text", async () => {
  const source = await readFile(new URL("../app/MetaTemplateList.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("MetaTemplateList.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const helper = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "groupTemplates");
  assert.ok(helper);
  const groupTemplates = new Function(`${ts.transpileModule(helper.getText(ast).replace(/^export /u, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText};return groupTemplates;`)() as
    typeof import("../app/MetaTemplateList.tsx").groupTemplates;
  const templates = [
    { id: "1", name: "appointment_reminder", language: "en_US", body: "Your appointment is tomorrow", variables: 0 },
    { id: "2", name: "follow_up", language: "en_US", body: "Do you still need help?", variables: 0 },
    { id: "3", name: "appointment_reminder", language: "ar", body: "موعدك غدًا", variables: 0 },
  ];
  const found = (query: string) => groupTemplates(templates, query).map(group => [group.name, group.versions.map(item => item.id)]);
  assert.deepEqual(found(""), [["appointment_reminder", ["1", "3"]], ["follow_up", ["2"]]]);
  assert.deepEqual(found("Follow Up"), [["follow_up", ["2"]]]);
  assert.deepEqual(found("موعدك"), [["appointment_reminder", ["1", "3"]]]);
  assert.deepEqual(found("nothing"), []);
});

type ElementProps = Record<string, unknown> & { children?: React.ReactNode };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("parseReviewSummary accepts only non-negative safe integers", () => {
  assert.deepEqual(parseReviewSummary({ open: 0, attention: 0 }), { open: 0, attention: 0 });
  assert.deepEqual(parseReviewSummary({ open: 105, attention: 101 }), { open: 105, attention: 101 });
  assert.deepEqual(
    parseReviewSummary({ open: Number.MAX_SAFE_INTEGER, attention: 0 }),
    { open: Number.MAX_SAFE_INTEGER, attention: 0 },
  );
  const normalizedZero = parseReviewSummary({ open: -0, attention: -0 });
  assert.ok(normalizedZero !== null);
  assert.equal(Object.is(normalizedZero.open, 0), true);
  assert.equal(Object.is(normalizedZero.attention, 0), true);

  for (const invalid of [
    null,
    undefined,
    0,
    "1",
    true,
    [1, 2],
    {},
    { open: 1 },
    { attention: 1 },
    { open: -1, attention: 0 },
    { open: 0, attention: -1 },
    { open: 1.5, attention: 0 },
    { open: 0, attention: 2.25 },
    { open: Number.NaN, attention: 0 },
    { open: Number.POSITIVE_INFINITY, attention: 0 },
    { open: Number.MAX_SAFE_INTEGER + 1, attention: 0 },
    { open: 0, attention: Number.MAX_SAFE_INTEGER + 1 },
    { open: "2", attention: 1 },
    { open: 2, attention: "1" },
    { open: null, attention: 0 },
  ]) {
    assert.equal(parseReviewSummary(invalid), null, `expected invalid summary to fail closed: ${String(invalid)}`);
  }
});

test("readReviewSummaryResponse fails closed on non-OK, malformed JSON, and invalid shapes", async () => {
  assert.deepEqual(
    await readReviewSummaryResponse(new Response(JSON.stringify({ open: 4, attention: 2 }), { status: 200 })),
    { open: 4, attention: 2 },
  );
  assert.equal(
    await readReviewSummaryResponse(new Response(JSON.stringify({ open: 4, attention: 2 }), { status: 403 })),
    null,
  );
  assert.equal(
    await readReviewSummaryResponse(new Response(JSON.stringify({ open: 4, attention: 2 }), { status: 500 })),
    null,
  );
  assert.equal(
    await readReviewSummaryResponse(new Response("{not-json", { status: 200 })),
    null,
  );
  assert.equal(
    await readReviewSummaryResponse(new Response(JSON.stringify({ open: -2, attention: 1 }), { status: 200 })),
    null,
  );
});

test("refreshReviewSummary clears stale state on 403, non-OK, invalid payload, and rejection", async () => {
  const fence = createLatestRequestFence();
  const requests: Array<{ input: string; cache: string | undefined }> = [];
  let current: ReviewSummary | null = { open: 105, attention: 103 };

  const runCase = async (responder: () => Promise<Response>) => {
    current = { open: 105, attention: 103 };
    const result = await refreshReviewSummary({
      fence,
      fetcher: async (input, init) => {
        requests.push({ input, cache: init?.cache });
        return responder();
      },
      apply: (summary) => {
        current = summary;
      },
    });
    assert.equal(result, null);
    assert.equal(current, null);
  };

  await runCase(async () => new Response(JSON.stringify({ error: "Role lacks review:read" }), { status: 403 }));
  await runCase(async () => new Response("server error", { status: 500 }));
  await runCase(async () => new Response(JSON.stringify({ open: -1, attention: 0 }), { status: 200 }));
  await runCase(async () => new Response("{bad-json", { status: 200 }));
  await runCase(async () => {
    throw new Error("network unavailable");
  });

  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.input, "/api/reviews/summary");
    assert.equal(request.cache, "no-store");
  }
});

test("refreshReviewSummary fences out-of-order responses and skips post-unmount updates", async () => {
  const fence = createLatestRequestFence();
  const applied: Array<ReviewSummary | null> = [];
  const record = (summary: ReviewSummary | null) => {
    applied.push(summary);
  };
  const first = deferred<Response>();
  const second = deferred<Response>();

  const firstRun = refreshReviewSummary({
    fence,
    fetcher: async () => first.promise,
    apply: record,
  });
  const secondRun = refreshReviewSummary({
    fence,
    fetcher: async () => second.promise,
    apply: record,
  });

  second.resolve(new Response(JSON.stringify({ open: 9, attention: 4 }), { status: 200 }));
  assert.deepEqual(await secondRun, { open: 9, attention: 4 });

  // An older response arriving later must not overwrite the newer summary.
  first.resolve(new Response(JSON.stringify({ open: 105, attention: 103 }), { status: 200 }));
  assert.equal(await firstRun, undefined);
  assert.deepEqual([...applied], [{ open: 9, attention: 4 }]);

  // An older response arriving after a newer 403 clear must not restore stale counts.
  const stale = deferred<Response>();
  const denied = deferred<Response>();
  const staleRun = refreshReviewSummary({
    fence,
    fetcher: async () => stale.promise,
    apply: record,
  });
  const deniedRun = refreshReviewSummary({
    fence,
    fetcher: async () => denied.promise,
    apply: record,
  });

  denied.resolve(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
  assert.equal(await deniedRun, null);
  stale.resolve(new Response(JSON.stringify({ open: 88, attention: 80 }), { status: 200 }));
  assert.equal(await staleRun, undefined);
  assert.deepEqual([...applied], [{ open: 9, attention: 4 }, null]);

  // Invalidating the shared fence on unmount suppresses both late resolutions and late rejections.
  const afterUnmountResolve = deferred<Response>();
  const resolveRun = refreshReviewSummary({
    fence,
    fetcher: async () => afterUnmountResolve.promise,
    apply: record,
  });
  fence.invalidate();
  afterUnmountResolve.resolve(new Response(JSON.stringify({ open: 12, attention: 7 }), { status: 200 }));
  assert.equal(await resolveRun, undefined);

  const afterUnmountReject = deferred<Response>();
  const rejectRun = refreshReviewSummary({
    fence,
    fetcher: async () => afterUnmountReject.promise,
    apply: record,
  });
  fence.invalidate();
  afterUnmountReject.reject(new Error("late failure"));
  assert.equal(await rejectRun, undefined);

  // AbortError also leaves state untouched.
  const abortedRun = refreshReviewSummary({
    fence,
    fetcher: async () => {
      throw new DOMException("Aborted", "AbortError");
    },
    apply: record,
  });
  assert.equal(await abortedRun, undefined);
  assert.deepEqual([...applied], [{ open: 9, attention: 4 }, null]);
});

test("WasalXApp and Deliveries wire shared review summary fencing and fail-closed revocation", async () => {
  const [shell, deliveries] = await Promise.all([
    readFile(new URL("../app/WasalXApp.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/Deliveries.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(shell, /readReviewSummaryResponse\(summaryResponse\)/u);
  assert.match(
    shell,
    /const handleReviewsLoaded = useCallback\([\s\S]{0,400}refreshReviewSummary\(\{\s*fence: openReviewsLoadFence\.current,\s*apply: setReviewSummary,\s*\}\)/u,
  );
  assert.doesNotMatch(shell, /Number\.isSafeInteger\(summary\./u);
  assert.match(
    shell,
    /const handleReviewsDenied = useCallback\(\(\) => \{\s*openReviewsLoadFence\.current\.invalidate\(\);\s*setOpenReviews\(\[\]\);\s*setReviewSummary\(null\);\s*setReviewQueueAvailable\(false\);\s*\}, \[\]\);/u,
  );
  assert.match(shell, /reviewsDenied=\{handleReviewsDenied\}/u);
  assert.match(shell, /return \(\) => \{ active = false; controller\.abort\(\);fence\.invalidate\(\) \};/u);
  assert.match(deliveries, /if \(reviewsDenied\) reviewsDenied\(\);/u);
  assert.match(deliveries, /reviewError && !reviews\?\.length \? 0 : openReviewCount \?\?/u);
});

function findElements(node: React.ReactNode, predicate: (el: React.ReactElement<ElementProps>) => boolean): React.ReactElement<ElementProps>[] {
  return React.Children.toArray(node).flatMap(child => {
    if (!React.isValidElement<ElementProps>(child)) return [];
    return [...(predicate(child) ? [child] : []), ...findElements(child.props.children, predicate)];
  });
}

function textContent(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  return React.isValidElement<ElementProps>(node) ? textContent(node.props.children) : "";
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function mountWorkspaceAccess(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  observationHooks?: {
    beginNativeObservationRead?: () => number;
    completeNativeObservationRead?: (request: number, members: unknown[] | null) => void;
  },
) {
  const source = await readFile(new URL("../app/WorkspaceAccess.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("WorkspaceAccess.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declarations = ast.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isExpressionStatement(node));
  const compiled = ts.transpileModule(
    declarations.map(node => node.getText(ast).replace(/^export /u, "")).join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } },
  ).outputText;
  const states: unknown[] = [], refs: Array<{ current: unknown }> = [], callbacks: Array<{ fn: unknown; deps?: unknown[] }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: () => void }> = [], timers = new Map<number, () => void>();
  const pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }> = [];
  let nextTimer = 1, stateIndex = 0, refIndex = 0, callbackIndex = 0, effectIndex = 0, mounted = true;
  const sameDeps = (prev?: unknown[], next?: unknown[]) =>
    Boolean(prev && next && prev.length === next.length && next.every((dep, i) => Object.is(dep, prev[i])));
  const hookState = <T,>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const index = stateIndex++;
    if (!(index in states)) states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [states[index] as T, (next: T | ((prev: T) => T)) => {
      if (!mounted) throw new Error("State updated after unmount");
      states[index] = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next;
    }];
  };
  const hookRef = <T,>(initial: T): { current: T } => {
    const index = refIndex++;
    if (!(index in refs)) refs[index] = { current: initial };
    return refs[index] as { current: T };
  };
  const hookCallback = <T,>(fn: T, deps?: unknown[]): T => {
    const index = callbackIndex++;
    if (!callbacks[index] || !sameDeps(callbacks[index].deps, deps)) callbacks[index] = { fn, deps };
    return callbacks[index].fn as T;
  };
  const hookEffect = (create: () => void | (() => void), deps?: unknown[]) => {
    const index = effectIndex++;
    if (!effects[index] || !sameDeps(effects[index].deps, deps)) pendingEffects.push({ index, create, deps });
  };
  const ModalDialog = ({ children }: { children?: React.ReactNode; close: () => void }) => React.createElement(React.Fragment, null, children);
  const fakeWindow = {
    setTimeout(fn: () => void) { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  const WorkspaceAccess = new Function(
    "React", "useCallback", "useEffect", "useRef", "useState", "useI18n", "ModalDialog", "useVisibleRefresh",
    "operatorFailureMessage", "createLatestRequestFence", "operatorResponseFailure", "NativeAccountStatus", "window", "fetch",
    `${compiled};return WorkspaceAccess;`,
  )(
    React, hookCallback, hookEffect, hookRef, hookState, () => ({ t: (key: string) => key }), ModalDialog, () => {},
    operatorFailureMessage, createLatestRequestFence, operatorResponseFailure, () => null, fakeWindow, fetchImpl,
  ) as (props: Record<string, unknown>) => React.ReactElement<ElementProps>;
  const props = {
    members: [
      { user_id: "10000000-0000-4000-8000-00000000000a", display_name: "Member A", email: "member-a@example.test" },
      { user_id: "20000000-0000-4000-8000-00000000000b", display_name: "Member B", email: "member-b@example.test" },
    ],
    owner: true, mutationHeaders: {}, nativeObservations: {}, nativeObservationUnavailable: false,
    beginNativeObservationRead: observationHooks?.beginNativeObservationRead ?? (() => 1),
    completeNativeObservationRead: observationHooks?.completeNativeObservationRead ?? (() => {}),
  };
  const render = () => {
    stateIndex = 0; refIndex = 0; callbackIndex = 0; effectIndex = 0; pendingEffects.length = 0;
    const tree = WorkspaceAccess(props);
    for (const entry of pendingEffects) {
      effects[entry.index]?.cleanup?.();
      const cleanup = entry.create();
      effects[entry.index] = { deps: entry.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
    }
    return tree;
  };
  const flushTimers = () => { for (const [id, fn] of [...timers.entries()]) { timers.delete(id); fn(); } };
  const unmount = () => { mounted = false; for (const effect of effects) effect?.cleanup?.(); };
  return { render, flushTimers, unmount, ModalDialog };
}

test("WorkspaceAccess fences candidate pagination across member switches, disables Apply while paging, and aborts on close/unmount", async () => {
  const memberAId = "10000000-0000-4000-8000-00000000000a";
  const memberBId = "20000000-0000-4000-8000-00000000000b";
  const memberAPage2 = deferred<Response>(), memberAErr = deferred<Response>(), membersPage2 = deferred<Response>();
  let memberAPage2Signal: AbortSignal | undefined, membersPage2Signal: AbortSignal | undefined, page2Calls = 0;
  const candidateRequests: string[] = [], posts: string[] = [];

  const harness = await mountWorkspaceAccess(async (url, init) => {
    if (init?.method === "POST") { posts.push(String(init.body ?? "")); return jsonResponse({}); }
    const parsed = new URL(url, "https://portal.example.test");
    const userId = parsed.searchParams.get("userId"), cursor = parsed.searchParams.get("cursor");
    if (!userId && !cursor) {
      return jsonResponse({
        enabled: true, next_cursor: "list-1",
        members: [
          { user_id: memberAId, revision: 1, sync_state: "ADOPTION_REQUIRED", member_state: "ACTIVE" },
          { user_id: memberBId, revision: 1, sync_state: "ADOPTION_REQUIRED", member_state: "ACTIVE" },
        ],
      });
    }
    if (!userId && cursor === "list-1") { membersPage2Signal = init?.signal ?? undefined; return membersPage2.promise; }
    candidateRequests.push(`${userId}:${cursor ?? "first"}`);
    if (userId === memberAId && !cursor) return jsonResponse({ candidates: [{ id: "1", name: "Account A1", email: "a1@example.test", active: true }], next_cursor: "1" });
    if (userId === memberAId && cursor === "1") {
      page2Calls += 1;
      if (page2Calls === 1) { memberAPage2Signal = init?.signal ?? undefined; return memberAPage2.promise; }
      return memberAErr.promise;
    }
    if (userId === memberBId && !cursor) return jsonResponse({ candidates: [{ id: "101", name: "Account B1", email: "b1@example.test", active: true }], next_cursor: "b1" });
    if (userId === memberBId && cursor === "b1") return jsonResponse({ candidates: [{ id: "102", name: "Account B2", email: "b2@example.test", active: true }], next_cursor: null });
    throw new Error(`Unexpected request: ${url}`);
  });

  harness.render(); harness.flushTimers(); await flushMicrotasks();
  let tree = harness.render();
  const buttonByText = (label: string) => findElements(tree, el => el.type === "button" && textContent(el) === label)[0]!;
  const reviewFor = (email: string) => {
    const row = findElements(tree, el => el.type === "li" && el.props.className === "team-invite" && textContent(el).includes(email))[0]!;
    return findElements(row, el => el.type === "button" && textContent(el) === "tenant.workspaceAccess.review")[0]!;
  };
  const optionValues = () => {
    const select = findElements(tree, el => el.type === "select" && el.props.id === "workspace-account")[0]!;
    return findElements(select, el => el.type === "option" && el.props.value !== "").map(el => String(el.props.value));
  };

  (reviewFor("member-a@example.test").props.onClick as () => void)();
  await flushMicrotasks(); tree = harness.render();
  assert.deepEqual(optionValues(), ["1"]);
  (findElements(tree, el => el.type === "select" && el.props.id === "workspace-account")[0]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "1" } });
  (findElements(tree, el => el.type === "input" && el.props.type === "checkbox")[0]!.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
  tree = harness.render();
  assert.equal(buttonByText("tenant.workspaceAccess.apply").props.disabled, false);

  (buttonByText("tenant.workspaceAccess.loadMoreCandidates").props.onClick as () => void)();
  tree = harness.render();
  assert.equal(buttonByText("tenant.workspaceAccess.apply").props.disabled, true, "Apply is disabled while loadingMoreCandidates is true");
  assert.equal(memberAPage2Signal?.aborted, false);
  (findElements(tree, el => el.type === "form")[0]!.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
  await flushMicrotasks();
  assert.deepEqual(posts, [], "Form submit does not dispatch mutate while loadingMoreCandidates is true");

  (buttonByText("tenant.team.actions.cancel").props.onClick as () => void)();
  tree = harness.render();
  assert.equal(memberAPage2Signal?.aborted, true, "Closing Member A aborts in-flight candidate pagination");
  assert.equal(findElements(tree, el => el.type === harness.ModalDialog).length, 0);

  (reviewFor("member-b@example.test").props.onClick as () => void)();
  await flushMicrotasks(); tree = harness.render();
  assert.deepEqual(optionValues(), ["101"]);

  // Late response from Member A must not contaminate Member B's candidates or cursor.
  memberAPage2.resolve(jsonResponse({ candidates: [{ id: "2", name: "Account A2", email: "a2@example.test", active: true }], next_cursor: "2" }));
  await flushMicrotasks(); tree = harness.render();
  assert.deepEqual(optionValues(), ["101"]);
  assert.equal(findElements(tree, el => el.props.role === "alert").length, 0);

  (buttonByText("tenant.workspaceAccess.loadMoreCandidates").props.onClick as () => void)();
  await flushMicrotasks(); tree = harness.render();
  assert.deepEqual(optionValues(), ["101", "102"]);
  assert.ok(candidateRequests.includes(`${memberBId}:b1`) && !candidateRequests.includes(`${memberBId}:2`));

  // Late error from Member A after closing/switching must not surface an alert or leave loadingMoreCandidates stuck.
  (buttonByText("tenant.team.actions.cancel").props.onClick as () => void)();
  tree = harness.render();
  (reviewFor("member-a@example.test").props.onClick as () => void)();
  await flushMicrotasks(); tree = harness.render();
  (buttonByText("tenant.workspaceAccess.loadMoreCandidates").props.onClick as () => void)();
  tree = harness.render();
  (buttonByText("tenant.team.actions.cancel").props.onClick as () => void)();
  tree = harness.render();
  (reviewFor("member-b@example.test").props.onClick as () => void)();
  await flushMicrotasks(); tree = harness.render();
  memberAErr.reject(new Error("late failure"));
  await flushMicrotasks(); tree = harness.render();
  assert.equal(findElements(tree, el => el.props.role === "alert").length, 0);
  (findElements(tree, el => el.type === "select" && el.props.id === "workspace-account")[0]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "101" } });
  (findElements(tree, el => el.type === "input" && el.props.type === "checkbox")[0]!.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
  tree = harness.render();
  assert.equal(buttonByText("tenant.workspaceAccess.apply").props.disabled, false);

  // Unmount aborts in-flight status-list pagination and ignores late responses.
  (buttonByText("tenant.team.actions.cancel").props.onClick as () => void)();
  tree = harness.render();
  (buttonByText("tenant.workspaceAccess.loadMore").props.onClick as () => void)();
  tree = harness.render();
  assert.equal(membersPage2Signal?.aborted, false);
  harness.unmount();
  assert.equal(membersPage2Signal?.aborted, true);
  membersPage2.resolve(jsonResponse({ enabled: true, members: [], next_cursor: null }));
  await flushMicrotasks();

  // Unmount aborts an in-flight initial review candidate fetch and skips post-unmount state updates.
  const reviewDeferred = deferred<Response>();
  let reviewSignal: AbortSignal | undefined;
  const second = await mountWorkspaceAccess(async (url, init) => {
    if (!new URL(url, "https://portal.example.test").searchParams.get("userId")) {
      return jsonResponse({ enabled: true, members: [{ user_id: memberAId, revision: 1, sync_state: "ADOPTION_REQUIRED", member_state: "ACTIVE" }], next_cursor: null });
    }
    reviewSignal = init?.signal ?? undefined;
    return reviewDeferred.promise;
  });
  second.render(); second.flushTimers(); await flushMicrotasks();
  tree = second.render();
  (reviewFor("member-a@example.test").props.onClick as () => void)();
  assert.equal(reviewSignal?.aborted, false);
  second.unmount();
  assert.equal(reviewSignal?.aborted, true);
  reviewDeferred.resolve(jsonResponse({ candidates: [{ id: "1", name: "Account A1", email: "a1@example.test", active: true }], next_cursor: null }));
  await flushMicrotasks();
});

test("WorkspaceAccess overlapping reloads keep the earlier request un-aborted, fence its late response, and abort on unmount", async () => {
  const memberAId = "10000000-0000-4000-8000-00000000000a";
  const reload1 = deferred<Response>();
  const reload3 = deferred<Response>();
  let reload1Signal: AbortSignal | undefined;
  let reload3Signal: AbortSignal | undefined;
  let listCalls = 0;
  let nextObservationRequest = 0;
  const observations: Array<{ request: number; states: Array<string | undefined> }> = [];

  const harness = await mountWorkspaceAccess(
    async (url, init) => {
      assert.equal(new URL(url, "https://portal.example.test").pathname, "/api/team/workspace-access");
      listCalls += 1;
      if (listCalls === 1) {
        return jsonResponse({
          enabled: true, next_cursor: null,
          members: [{ user_id: memberAId, revision: 7, applied_revision: 7, native_user_id: "21", sync_state: "READY", member_state: "ACTIVE", nativeObservation: { state: "VERIFIED", revision: 7, nativeUserId: "21" } }],
        });
      }
      if (listCalls === 2) {
        reload1Signal = init?.signal ?? undefined;
        return reload1.promise;
      }
      if (listCalls === 3) {
        return jsonResponse({
          enabled: true, next_cursor: null,
          members: [{ user_id: memberAId, revision: 7, applied_revision: 7, native_user_id: "21", sync_state: "CONFLICT", member_state: "ACTIVE", nativeObservation: { state: "DRIFT", revision: 7, nativeUserId: "21" } }],
        });
      }
      if (listCalls === 4) {
        reload3Signal = init?.signal ?? undefined;
        return reload3.promise;
      }
      throw new Error(`Unexpected workspace-access request #${listCalls}`);
    },
    {
      beginNativeObservationRead: () => { nextObservationRequest += 1; return nextObservationRequest; },
      completeNativeObservationRead: (request, members) => {
        const rows = (members ?? []) as Array<{ nativeObservation?: { state?: string } }>;
        observations.push({ request, states: rows.map(row => row.nativeObservation?.state) });
      },
    },
  );

  harness.render(); harness.flushTimers(); await flushMicrotasks();
  let tree = harness.render();
  const reloadButton = () => findElements(tree, el => el.type === "button" && textContent(el) === "tenant.team.actions.reload")[0]!;
  assert.ok(textContent(tree).includes("tenant.workspaceAccess.state.READY"));
  assert.deepEqual(observations.map(entry => entry.states), [["VERIFIED"]]);

  // Start an in-flight reload, then supersede it with a newer reload.
  (reloadButton().props.onClick as () => void)();
  assert.equal(reload1Signal?.aborted, false);
  (reloadButton().props.onClick as () => void)();
  await flushMicrotasks(); tree = harness.render();

  assert.equal(reload1Signal?.aborted, false, "Overlapping reload does not abort the earlier reload before its late response settles");
  assert.ok(textContent(tree).includes("tenant.workspaceAccess.state.CONFLICT"));
  assert.deepEqual(observations.map(entry => entry.states), [["VERIFIED"], ["DRIFT"]]);

  // Releasing the earlier reload must not overwrite the newer state or observation.
  reload1.resolve(jsonResponse({
    enabled: true, next_cursor: null,
    members: [{ user_id: memberAId, revision: 7, applied_revision: 7, native_user_id: "21", sync_state: "READY", member_state: "ACTIVE", nativeObservation: { state: "VERIFIED", revision: 7, nativeUserId: "21" } }],
  }));
  await flushMicrotasks(); tree = harness.render();
  assert.ok(textContent(tree).includes("tenant.workspaceAccess.state.CONFLICT"));
  assert.deepEqual(observations.map(entry => entry.states), [["VERIFIED"], ["DRIFT"]]);

  // Unmount still aborts an in-flight manual reload and ignores its late settlement.
  (reloadButton().props.onClick as () => void)();
  assert.equal(reload3Signal?.aborted, false);
  harness.unmount();
  assert.equal(reload3Signal?.aborted, true, "Unmount aborts in-flight manual reloads");
  reload3.resolve(jsonResponse({ enabled: true, next_cursor: null, members: [] }));
  await flushMicrotasks();
});
