import assert from "node:assert/strict";

export default async function* reportUnitCoverage(events) {
  for await (const { type, data } of events) {
    if (type !== "test:coverage") continue;
    const { totals } = data.summary;
    assert(
      totals.totalLineCount && totals.totalBranchCount,
      "Unit coverage is empty",
    );
    yield [
      "## Unit coverage (Node.js V8)",
      "",
      "Coverage for modules loaded by the unit suite under `app/` and `services/`. Service tests may load compiled JavaScript.",
      "",
      `- Line coverage: ${totals.coveredLinePercent.toFixed(2)}% (${totals.coveredLineCount}/${totals.totalLineCount})`,
      `- Branch coverage: ${totals.coveredBranchPercent.toFixed(2)}% (${totals.coveredBranchCount}/${totals.totalBranchCount})`,
      "",
    ].join("\n");
  }
}
