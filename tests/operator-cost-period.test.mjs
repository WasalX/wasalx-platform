import assert from "node:assert/strict";
import test from "node:test";
import { costPeriod } from "../app/platform/cost-period.ts";

const october = ["2026-10-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"];

test("a whole month reads as its name in both languages, in the price file's own time zone", () => {
  assert.equal(costPeriod(...october, "UTC", "en"), "October 2026");
  assert.match(costPeriod(...october, "UTC", "ar"), /أكتوبر/u);
  assert.equal(
    costPeriod(
      "2026-11-30T21:00:00Z",
      "2026-12-31T21:00:00Z",
      "Asia/Riyadh",
      "en",
    ),
    "December 2026",
  );
});

test("any other period keeps both exact ends", () => {
  for (const [from, to, zone] of [
    ["2026-10-01T00:00:00Z", "2026-12-01T00:00:00Z", "UTC"],
    ["2026-10-01T00:00:00Z", "2026-10-31T00:00:00Z", "UTC"],
    ["2026-10-01T00:30:00Z", "2026-11-01T00:00:00Z", "UTC"],
    [...october, "Asia/Riyadh"],
  ]) {
    const text = costPeriod(from, to, zone, "en");
    assert.match(text, /^.*2026.* – .*2026.*$/u);
    assert.doesNotMatch(text, /^October 2026$/u);
  }
});
