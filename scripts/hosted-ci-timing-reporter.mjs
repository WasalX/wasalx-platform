import { relative, sep } from "node:path";

export const UNIT_SLOW_MS = 2_000;
export const UNIT_CEILING_MS = 30_000;
export const DEFAULT_TOP_N = 10;

export function formatSlowestUnitSummary(
  timings,
  { limit = DEFAULT_TOP_N, slowMs = UNIT_SLOW_MS, ceilingMs = UNIT_CEILING_MS } = {},
) {
  if (!timings.length) return "";
  const ranked = [...timings]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))
    .slice(0, limit);
  const slowCount = timings.filter(([, ms]) => ms > slowMs).length;
  const ceilingCount = timings.filter(([, ms]) => ms > ceilingMs).length;
  const header = `Top ${ranked.length} slowest unit test files (${timings.length} total; >${slowMs / 1000}s: ${slowCount}, >${ceilingMs / 1000}s ceiling: ${ceilingCount}):`;
  const lines = ranked.map(([file, ms], index) => {
    const flag = ms > ceilingMs
      ? ` [CEILING >${ceilingMs / 1000}s]`
      : ms > slowMs
        ? ` [SLOW >${slowMs / 1000}s]`
        : "";
    return `  ${String(index + 1).padStart(2, " ")}. ${(ms / 1000).toFixed(2).padStart(6, " ")}s  ${file}${flag}`;
  });
  return `\n${header}\n${lines.join("\n")}\n`;
}

export default async function* reportTimings(events) {
  const recorded = [];
  for await (const { type, data } of events) {
    if (type !== "test:summary" || !data?.file) continue;
    const file = relative(process.cwd(), data.file).split(sep).join("/");
    if (file.startsWith("tests/")) {
      const durationMs = Math.round(data.duration_ms);
      recorded.push([file, durationMs]);
      yield `UNIT_TIMING ${JSON.stringify([file, durationMs])}\n`;
    }
  }
  const emitSummary = recorded.length > 1
    || recorded.some(([, ms]) => ms > UNIT_SLOW_MS)
    || process.env.WASALX_SLOW_TEST_SUMMARY === "1";
  if (emitSummary && recorded.length > 0) {
    yield formatSlowestUnitSummary(recorded);
  }
}
