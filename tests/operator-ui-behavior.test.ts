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
  const CostUsage: typeof import("../app/MetaCostUsage.tsx").MetaCostUsage = new Function(
    "React", "useState", "useRef", "useEffect", "useCallback", "useI18n", "useVisibleRefresh", "styles",
    `${compiled};return MetaCostUsage;`,
  )(React, React.useState, React.useRef, React.useEffect, React.useCallback, () => ({ t: (key: string) => key }), () => {}, {});

  const from = "2026-10-01T00:00";
  const to = "2026-11-01T00:00";
  type Field = React.InputHTMLAttributes<HTMLInputElement> & { children?: React.ReactNode };
  function periodFields(children: React.ReactNode): React.ReactElement<Field>[] {
    return React.Children.toArray(children).flatMap(node => {
      if (!React.isValidElement<Field>(node)) return [];
      return node.type === "input" && node.props.type === "datetime-local" ? [node] : periodFields(node.props.children);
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
});

function createDeferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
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
  const first = createDeferred<Response>();
  const second = createDeferred<Response>();

  const firstRun = refreshReviewSummary({
    fence,
    fetcher: async () => first.promise,
    apply: (summary) => {
      applied.push(summary);
    },
  });
  const secondRun = refreshReviewSummary({
    fence,
    fetcher: async () => second.promise,
    apply: (summary) => {
      applied.push(summary);
    },
  });

  second.resolve(new Response(JSON.stringify({ open: 9, attention: 4 }), { status: 200 }));
  assert.deepEqual(await secondRun, { open: 9, attention: 4 });

  // An older response arriving later must not overwrite the newer summary.
  first.resolve(new Response(JSON.stringify({ open: 105, attention: 103 }), { status: 200 }));
  assert.equal(await firstRun, undefined);
  assert.deepEqual(applied, [{ open: 9, attention: 4 }]);

  // An older response arriving after a newer 403 clear must not restore stale counts.
  const stale = createDeferred<Response>();
  const denied = createDeferred<Response>();
  const staleRun = refreshReviewSummary({
    fence,
    fetcher: async () => stale.promise,
    apply: (summary) => {
      applied.push(summary);
    },
  });
  const deniedRun = refreshReviewSummary({
    fence,
    fetcher: async () => denied.promise,
    apply: (summary) => {
      applied.push(summary);
    },
  });

  denied.resolve(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
  assert.equal(await deniedRun, null);
  stale.resolve(new Response(JSON.stringify({ open: 88, attention: 80 }), { status: 200 }));
  assert.equal(await staleRun, undefined);
  assert.deepEqual(applied, [{ open: 9, attention: 4 }, null]);

  // Invalidating the shared fence on unmount suppresses both late resolutions and late rejections.
  const afterUnmountResolve = createDeferred<Response>();
  const resolveRun = refreshReviewSummary({
    fence,
    fetcher: async () => afterUnmountResolve.promise,
    apply: (summary) => {
      applied.push(summary);
    },
  });
  fence.invalidate();
  afterUnmountResolve.resolve(new Response(JSON.stringify({ open: 12, attention: 7 }), { status: 200 }));
  assert.equal(await resolveRun, undefined);

  const afterUnmountReject = createDeferred<Response>();
  const rejectRun = refreshReviewSummary({
    fence,
    fetcher: async () => afterUnmountReject.promise,
    apply: (summary) => {
      applied.push(summary);
    },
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
    apply: (summary) => {
      applied.push(summary);
    },
  });
  assert.equal(await abortedRun, undefined);
  assert.deepEqual(applied, [{ open: 9, attention: 4 }, null]);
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
  assert.match(deliveries, /\{reviews&&!\(reviewError&&!reviews\.length\)\?<em>/u);
});
