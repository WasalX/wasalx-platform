import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  ariaRowIndex,
  computeTableWindow,
  createAbortableRequestFence,
  createDebouncedController,
  DEFAULT_TABLE_WINDOW_THRESHOLD,
  spacerCellStyle,
  spacerItemStyle,
  spacerRowStyle,
} from "../app/table-window.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

function createControlledClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++;
        tasks.set(id, { fn, runAt: now + ms });
        return id;
      },
      clearTimeout(id) {
        tasks.delete(id);
      },
    },
    advance(ms) {
      now += ms;
      for (const [id, task] of [...tasks.entries()]) {
        if (task.runAt <= now) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
    pendingCount() {
      return tasks.size;
    },
  };
}

test("table window renders all rows with zero overhead below threshold", () => {
  for (const count of [0, 1, 25, DEFAULT_TABLE_WINDOW_THRESHOLD]) {
    const range = computeTableWindow({
      count,
      rowHeight: 60,
      overscan: 8,
      threshold: DEFAULT_TABLE_WINDOW_THRESHOLD,
      scrollTop: 0,
      viewportHeight: 900,
    });
    assert.equal(range.virtualized, false);
    assert.equal(range.startIndex, 0);
    assert.equal(range.endIndex, count);
    assert.equal(range.visibleCount, count);
    assert.equal(range.topHeight, 0);
    assert.equal(range.bottomHeight, 0);
    assert.equal(range.ariaRowCount, undefined);
    assert.equal(ariaRowIndex(0, range.virtualized), undefined);
  }
});

test("paged lists past 200 rows stay whole and bulk lists virtualize at the default threshold", () => {
  const windowFor = (count, scrollTop = 0) =>
    computeTableWindow({
      count,
      rowHeight: 60,
      scrollTop,
      viewportHeight: 900,
    });

  // 407 is the Team table with 206 members and 201 open invitations.
  for (const count of [200, 201, 220, 407, DEFAULT_TABLE_WINDOW_THRESHOLD]) {
    for (const scrollTop of [0, 6_000]) {
      const range = windowFor(count, scrollTop);
      assert.equal(range.virtualized, false, `${count} rows stay whole`);
      assert.equal(range.startIndex, 0);
      assert.equal(range.endIndex, count);
      assert.equal(range.visibleCount, count);
      assert.equal(range.topHeight, 0);
      assert.equal(range.bottomHeight, 0);
      assert.equal(range.ariaRowCount, undefined);
      assert.equal(ariaRowIndex(count - 1, range.virtualized), undefined);
    }
  }

  for (const count of [DEFAULT_TABLE_WINDOW_THRESHOLD + 1, 1_000, 10_000]) {
    const range = windowFor(count, 6_000);
    assert.equal(range.virtualized, true, `${count} rows virtualize`);
    assert.ok(range.visibleCount > 0 && range.visibleCount <= 60);
    assert.equal(range.ariaRowCount, count + 1);
  }
});

test("10,000-row table windowing mounts <= 60 rows across desktop & mobile scroll positions with exact ARIA indices", () => {
  const rowCount = 10_000;
  const scenarios = [
    { name: "desktop top", rowHeight: 60, viewportHeight: 900, scrollTop: 0 },
    {
      name: "desktop middle",
      rowHeight: 60,
      viewportHeight: 900,
      scrollTop: 300_000,
    },
    {
      name: "desktop bottom",
      rowHeight: 60,
      viewportHeight: 900,
      scrollTop: 650_000,
    },
    {
      name: "mobile 390px top",
      rowHeight: 148,
      viewportHeight: 844,
      scrollTop: 0,
    },
    {
      name: "mobile 390px middle",
      rowHeight: 148,
      viewportHeight: 844,
      scrollTop: 740_000,
    },
    {
      name: "mobile 390px bottom",
      rowHeight: 148,
      viewportHeight: 844,
      scrollTop: 1_600_000,
    },
  ];

  for (const scenario of scenarios) {
    const range = computeTableWindow({
      count: rowCount,
      rowHeight: scenario.rowHeight,
      overscan: 8,
      threshold: DEFAULT_TABLE_WINDOW_THRESHOLD,
      scrollTop: scenario.scrollTop,
      viewportHeight: scenario.viewportHeight,
    });

    assert.equal(range.virtualized, true, scenario.name);
    assert.ok(
      range.visibleCount > 0 && range.visibleCount <= 60,
      `${scenario.name}: expected <= 60 mounted rows, got ${range.visibleCount}`,
    );
    assert.equal(
      range.topHeight +
        range.visibleCount * scenario.rowHeight +
        range.bottomHeight,
      rowCount * scenario.rowHeight,
      `${scenario.name}: total virtual height must stay exact`,
    );
    assert.equal(
      range.ariaRowCount,
      rowCount + 1,
      `${scenario.name}: aria-rowcount includes header`,
    );
    assert.equal(
      ariaRowIndex(range.startIndex, range.virtualized),
      range.startIndex + 2,
      `${scenario.name}: 1-based aria-rowindex after header row`,
    );
    assert.equal(
      ariaRowIndex(range.startIndex, range.virtualized, 0),
      range.startIndex + 1,
      `${scenario.name}: list index without header row`,
    );
  }

  // Spacer styles reset borders and padding so stacked mobile cards never show phantom separators.
  assert.equal(spacerRowStyle(240).padding, 0);
  assert.equal(spacerRowStyle(240).border, 0);
  assert.equal(spacerCellStyle(240).height, 240);
  assert.equal(spacerCellStyle(240).padding, 0);
  assert.equal(spacerItemStyle(240).listStyle, "none");
});

test("10,000-row window computation completes in < 2 ms per scroll frame", () => {
  const iterations = 1_000;
  let checksum = 0;
  const start = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const range = computeTableWindow({
      count: 10_000,
      rowHeight: 60,
      overscan: 8,
      threshold: DEFAULT_TABLE_WINDOW_THRESHOLD,
      scrollTop: (i * 593) % 600_000,
      viewportHeight: 900,
    });
    checksum += range.visibleCount;
  }
  const elapsedMs = performance.now() - start;
  const averageMs = elapsedMs / iterations;
  assert.ok(checksum > 0);
  assert.ok(
    averageMs < 2,
    `Expected average window calculation < 2 ms, measured ${averageMs.toFixed(4)} ms`,
  );
});

test("10,000-row Set deduplication and filter + window slice stay fast", () => {
  const rows = Array.from({ length: 10_000 }, (_, index) => ({
    id: `row-${index}`,
    group_name: `Operations Group ${index % 250}`,
    ticket_number: String(100_000 + index),
    connection_id: `conn-${index % 12}`,
    state: index % 5 === 0 ? "FAILED_RETRYABLE" : "DELIVERED",
  }));
  const olderRows = rows.slice(9_900).concat(
    Array.from({ length: 200 }, (_, index) => ({
      id: `older-${index}`,
      group_name: `Older Group ${index}`,
      ticket_number: String(200_000 + index),
      connection_id: "conn-1",
      state: "DELIVERED",
    })),
  );
  const connectionMap = new Map(
    Array.from({ length: 12 }, (_, index) => [
      `conn-${index}`,
      `WhatsApp Line ${index}`,
    ]),
  );

  const setStart = performance.now();
  const baseIds = new Set(rows.map((row) => row.id));
  const merged = [...rows, ...olderRows.filter((row) => !baseIds.has(row.id))];
  const needle = "group 42";
  const filtered = merged.filter((row) =>
    [
      row.group_name,
      row.ticket_number,
      connectionMap.get(row.connection_id) ?? "",
    ].some((value) => value.toLowerCase().includes(needle)),
  );
  const windowRange = computeTableWindow({
    count: filtered.length,
    rowHeight: 60,
    overscan: 8,
    threshold: DEFAULT_TABLE_WINDOW_THRESHOLD,
    scrollTop: 0,
    viewportHeight: 900,
  });
  const mounted = filtered.slice(windowRange.startIndex, windowRange.endIndex);
  const setElapsedMs = performance.now() - setStart;

  assert.equal(merged.length, 10_200);
  assert.ok(filtered.length >= 40);
  assert.ok(mounted.length <= 60);
  assert.ok(
    setElapsedMs < 500,
    `Expected 10k merge + filter + window < 500 ms, got ${setElapsedMs.toFixed(2)} ms`,
  );
});

test("debounced query controller coalesces rapid keystrokes and clears immediately without sleeps", () => {
  const clock = createControlledClock();
  const controller = createDebouncedController(120, clock.timers);
  const flushed = [];

  controller.schedule("a", (value) => flushed.push(value));
  clock.advance(40);
  controller.schedule("ab", (value) => flushed.push(value));
  clock.advance(40);
  controller.schedule("abc", (value) => flushed.push(value));
  assert.deepEqual(flushed, []);
  assert.equal(controller.pending(), true);

  clock.advance(119);
  assert.deepEqual(flushed, []);
  clock.advance(1);
  assert.deepEqual(flushed, ["abc"]);
  assert.equal(controller.pending(), false);

  // Clearing the query schedules with 0 ms delay.
  controller.schedule("", (value) => flushed.push(value));
  clock.advance(0);
  assert.deepEqual(flushed, ["abc", ""]);

  // Canceling discards pending updates cleanly.
  controller.schedule("stale", (value) => flushed.push(value));
  controller.cancel();
  clock.advance(500);
  assert.deepEqual(flushed, ["abc", ""]);
  assert.equal(clock.pendingCount(), 0);
});

test("abortable request fence aborts superseded requests and invalidates stale tokens", () => {
  const fence = createAbortableRequestFence();
  const first = fence.begin();
  assert.equal(first.signal.aborted, false);
  assert.equal(first.isCurrent(), true);
  assert.equal(fence.isCurrent(first.token), true);

  const second = fence.begin();
  assert.equal(
    first.signal.aborted,
    true,
    "starting a newer request aborts the previous signal",
  );
  assert.equal(first.isCurrent(), false);
  assert.equal(fence.isCurrent(first.token), false);
  assert.equal(second.signal.aborted, false);
  assert.equal(second.isCurrent(), true);

  fence.invalidate();
  assert.equal(
    second.signal.aborted,
    true,
    "invalidate aborts the in-flight signal",
  );
  assert.equal(second.isCurrent(), false);
  assert.equal(fence.isCurrent(second.token), false);
});

test("table-window engine stays Storybook-safe and all bulk tables adopt windowing, memoization, debounce, abort fencing, and CSS containment", async () => {
  const [
    engine,
    deliveries,
    deliveryTable,
    deliveriesCss,
    audit,
    auditChanges,
    auditCss,
    cases,
    casesCss,
    groups,
    groupSetup,
    teamAccess,
    supportTeams,
    teamCss,
  ] = await Promise.all([
    read("app/table-window.ts"),
    read("app/Deliveries.tsx"),
    read("app/DeliveryTable.tsx"),
    read("app/Deliveries.module.css"),
    read("app/Audit.tsx"),
    read("app/AuditChanges.tsx"),
    read("app/Audit.module.css"),
    read("app/CaseLifecycle.tsx"),
    read("app/CaseLifecycle.module.css"),
    read("app/Groups.tsx"),
    read("app/groups/GroupSetup.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/SupportTeams.tsx"),
    read("app/TeamAccess.css"),
  ]);

  assert.doesNotMatch(
    engine,
    /\bfrom\s+["']next(?:\/|["'])/u,
    "table-window.ts must have zero next/* imports",
  );

  for (const [name, source] of [
    ["Deliveries.tsx", deliveries],
    ["DeliveryTable.tsx", deliveryTable],
    ["Audit.tsx", audit],
    ["CaseLifecycle.tsx", cases],
    ["Groups.tsx", groups],
    ["TeamAccess.tsx", teamAccess],
  ]) {
    assert.match(source, /\buseTableWindow\b/u, `${name} uses useTableWindow`);
    assert.doesNotMatch(
      source,
      /\bthreshold\s*:/u,
      `${name} uses the shared table window threshold`,
    );
    assert.match(source, /\bmemo\(/u, `${name} memoizes row components`);
  }

  for (const [name, source] of [
    ["Deliveries.tsx", deliveries],
    ["Audit.tsx", audit],
    ["CaseLifecycle.tsx", cases],
    ["Groups.tsx", groups],
    ["TeamAccess.tsx", teamAccess],
  ]) {
    assert.match(
      source,
      /\buseDebouncedValue\b/u,
      `${name} debounces search/filter input`,
    );
    assert.match(
      source,
      /\buseDeferredValue\b/u,
      `${name} defers heavy filter computation`,
    );
  }

  for (const [name, source] of [
    ["Deliveries.tsx", deliveries],
    ["DeliveryTable.tsx", deliveryTable],
    ["Audit.tsx", audit],
    ["CaseLifecycle.tsx", cases],
    ["GroupSetup.tsx", groupSetup],
    ["TeamAccess.tsx", teamAccess],
    ["SupportTeams.tsx", supportTeams],
  ]) {
    assert.match(
      source,
      /\bcreateAbortableRequestFence\b/u,
      `${name} uses abortable request fencing`,
    );
  }

  assert.match(auditChanges, /\bmemo\(/u, "AuditChanges is memoized");

  for (const [name, css] of [
    ["Deliveries.module.css", deliveriesCss],
    ["Audit.module.css", auditCss],
    ["CaseLifecycle.module.css", casesCss],
    ["TeamAccess.css", teamCss],
  ]) {
    assert.match(
      css,
      /\bcontain:\s*layout style\b/u,
      `${name} adds safe layout/style containment`,
    );
  }
});
