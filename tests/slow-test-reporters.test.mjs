import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import reportTimings, {
  formatSlowestUnitSummary,
} from "../scripts/hosted-ci-timing-reporter.mjs";
import { formatSlowestBrowserSummary } from "../scripts/release/browser-shard-reporter.mjs";

test("unit timing reporter ranks top-10 slowest files and flags >2s and >30s breaches", async () => {
  const summary = formatSlowestUnitSummary([
    ["tests/fast.test.mjs", 120],
    ["tests/slow.test.mjs", 2_500],
    ["tests/ceiling.test.mjs", 31_400],
  ]);
  assert.match(
    summary,
    /Top 3 slowest unit test files \(3 total; >2s: 2, >30s ceiling: 1\):/u,
  );
  const lines = summary.trim().split("\n").slice(1);
  assert.match(
    lines[0],
    /31\.40s\s+tests\/ceiling\.test\.mjs \[CEILING >30s\]/u,
  );
  assert.match(lines[1], /2\.50s\s+tests\/slow\.test\.mjs \[SLOW >2s\]/u);
  assert.match(lines[2], /0\.12s\s+tests\/fast\.test\.mjs$/u);

  const many = Array.from({ length: 12 }, (_, index) => [
    `tests/f${index}.test.mjs`,
    (index + 1) * 100,
  ]);
  const top10 = formatSlowestUnitSummary(many).trim().split("\n");
  assert.equal(top10.length, 11);
  assert.match(
    top10[0],
    /Top 10 slowest unit test files \(12 total; >2s: 0, >30s ceiling: 0\):/u,
  );

  const a = join(process.cwd(), "tests/a.test.mjs");
  const b = join(process.cwd(), "tests/b.test.mjs");
  const singleFast = await Array.fromAsync(
    reportTimings([
      { type: "test:summary", data: { file: a, duration_ms: 400 } },
    ]),
  );
  assert.deepEqual(singleFast, ['UNIT_TIMING ["tests/a.test.mjs",400]\n']);

  const singleSlow = await Array.fromAsync(
    reportTimings([
      { type: "test:summary", data: { file: b, duration_ms: 2_000 } },
    ]),
  );
  assert.equal(singleSlow.length, 2);
  assert.equal(singleSlow[0], 'UNIT_TIMING ["tests/b.test.mjs",2000]\n');
  assert.match(singleSlow[1], /Top 1 slowest unit test files/u);

  const output = await Array.fromAsync(
    reportTimings([
      { type: "test:summary", data: { file: a, duration_ms: 400 } },
      { type: "test:summary", data: { file: b, duration_ms: 2_600 } },
    ]),
  );
  assert.equal(output.length, 3);
  assert.equal(output[0], 'UNIT_TIMING ["tests/a.test.mjs",400]\n');
  assert.equal(output[1], 'UNIT_TIMING ["tests/b.test.mjs",2600]\n');
  assert.match(output[2], /Top 2 slowest unit test files/u);
  assert.match(output[2], /tests\/b\.test\.mjs \[SLOW >2s\]/u);
});

test("browser shard reporter aggregates spec durations and flags >30s ceiling breaches", () => {
  const summary = formatSlowestBrowserSummary([
    { file: "application.spec.ts", durationMs: 18_000 },
    { file: "application.spec.ts", durationMs: 14_500 },
    { file: "public-site.spec.ts", durationMs: 4_200 },
  ]);
  assert.match(
    summary,
    /Top 2 slowest E2E spec files \(2 total; >30s ceiling: 1\):/u,
  );
  const lines = summary.trim().split("\n").slice(1);
  assert.match(lines[0], /32\.50s\s+application\.spec\.ts \[CEILING >30s\]/u);
  assert.match(lines[1], /4\.20s\s+public-site\.spec\.ts$/u);

  const many = Array.from({ length: 12 }, (_, index) => ({
    file: `spec-${index}.spec.ts`,
    durationMs: (index + 1) * 1_000,
  }));
  const top10 = formatSlowestBrowserSummary(many).trim().split("\n");
  assert.equal(top10.length, 11);
  assert.match(
    top10[0],
    /Top 10 slowest E2E spec files \(12 total; >30s ceiling: 0\):/u,
  );
});
