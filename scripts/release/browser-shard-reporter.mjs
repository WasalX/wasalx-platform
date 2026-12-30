import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  browserCaseId,
  browserReportPath,
  browserShard,
} from "./browser-shards.mjs";

export const E2E_CEILING_MS = 30_000;
export const DEFAULT_TOP_N = 10;

export function formatSlowestBrowserSummary(
  cases,
  { limit = DEFAULT_TOP_N, ceilingMs = E2E_CEILING_MS } = {},
) {
  const byFile = new Map();
  for (const row of cases) {
    const file = row.file || "unknown";
    byFile.set(file, (byFile.get(file) ?? 0) + (row.durationMs ?? 0));
  }
  if (!byFile.size) return "";
  const ranked = [...byFile.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))
    .slice(0, limit);
  const ceilingCount = [...byFile.values()].filter(
    (ms) => ms > ceilingMs,
  ).length;
  const header = `Top ${ranked.length} slowest E2E spec files (${byFile.size} total; >${ceilingMs / 1000}s ceiling: ${ceilingCount}):`;
  const lines = ranked.map(([file, ms], index) => {
    const flag = ms > ceilingMs ? ` [CEILING >${ceilingMs / 1000}s]` : "";
    return `  ${String(index + 1).padStart(2, " ")}. ${(ms / 1000).toFixed(2).padStart(6, " ")}s  ${file}${flag}`;
  });
  return `\n${header}\n${lines.join("\n")}\n`;
}

// A compact execution inventory; list-only discovery never writes a pass receipt.
export default class BrowserShardReporter {
  onBegin(config, suite) {
    const selected = browserShard(process.env.WASALX_E2E_SHARD);
    this.selection = config.shard
      ? [`--shard=${config.shard.current}/${config.shard.total}`]
      : selected === null
        ? []
        : [`--shard=${selected}/3`];
    this.cases = suite.allTests().map((test) => ({ test, results: [] }));
  }
  onTestEnd(test, result) {
    this.cases.find((row) => row.test.id === test.id).results.push(result);
  }
  onEnd(result) {
    if (this.cases.every((row) => row.results.length === 0)) return;
    const locale = process.env.WASALX_E2E_LOCALE,
      role = process.env.WASALX_E2E_ROLE;
    const cases = this.cases
      .filter(({ results }) => results.length > 0)
      .map(({ test, results }) => ({
        id: browserCaseId({ locale, role }, test.titlePath().slice(1)),
        file:
          test.location.file.replaceAll("\\", "/").split("/tests/e2e/")[1] ??
          test.location.file.replaceAll("\\", "/"),
        project: test.parent.project().name,
        title: test.title,
        expectedStatus: test.expectedStatus,
        status: results[0]?.status ?? "missing",
        outcome: test.outcome(),
        attempts: results.length,
        startedAt: results[0]?.startTime.toISOString(),
        durationMs: results.reduce((sum, value) => sum + value.duration, 0),
      }));
    const summary = formatSlowestBrowserSummary(cases);
    if (summary) process.stdout.write(summary);

    const selected = browserShard(process.env.WASALX_E2E_SHARD);
    if (selected === null && process.env.WASALX_E2E_BASELINE_COUNTS !== "true")
      return;
    const shard = selected ?? 0;
    const allCases = this.cases.map(({ test, results }) => ({
      id: browserCaseId({ locale, role }, test.titlePath().slice(1)),
      file: test.location.file.replaceAll("\\", "/").split("/tests/e2e/")[1],
      project: test.parent.project().name,
      title: test.title,
      expectedStatus: test.expectedStatus,
      status: results[0]?.status ?? "missing",
      outcome: test.outcome(),
      attempts: results.length,
      startedAt: results[0]?.startTime.toISOString(),
      durationMs: results.reduce((sum, value) => sum + value.duration, 0),
    }));
    assert(allCases.length > 0, "empty browser shard");
    const subworker = process.env.WASALX_E2E_SUBWORKER_INDEX;
    const path =
      browserReportPath(shard, locale, role) +
      (subworker === undefined ? "" : `.worker-${subworker}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        shard,
        locale,
        role,
        status: result.status,
        selection: this.selection,
        durationMs: result.duration,
        startedAt: result.startTime.toISOString(),
        cases: allCases,
      }) + "\n",
      { flag: "wx" },
    );
  }
}
