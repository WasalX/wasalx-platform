import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { testRules, withAdvancedMatcher } from "../lib/domain.ts";

// re2-wasm has one fixed 16 MB heap per process and never recovers once it is
// full, so every test here shares one process on purpose.
const rule = (overrides) => ({
  id: "rule",
  name: "Rule",
  matcherType: "advanced",
  pattern: "",
  prefix: null,
  digitLength: null,
  priority: 1,
  enabled: true,
  matchCount: 0,
  version: 1,
  ...overrides,
});
const values = (message, overrides, limits) =>
  testRules(message, [rule(overrides)], limits).occurrences.map(
    (match) => match.value,
  );
// Keeping about 35 of these alive fills the heap.
const heavyPattern = (index) => `[a-z]{1000}x${index}`;
const { WrappedRE2 } = createRequire(import.meta.url)(
  "re2-wasm/build/wasm/re2.js",
);

for (const [matcherType, options, expected] of [
  ["exact_length", { digitLength: 10 }, "5500000000"],
  ["prefix_length", { prefix: "ABC", digitLength: 7 }, "ABC1234567"],
  ["starts_with", { pattern: "ORD-" }, "ORD-42"],
  ["contains", { pattern: "refund" }, "refund"],
]) {
  test(`${matcherType} rules survive 15,000 evaluations without compiling RE2`, (t) => {
    const match = t.mock.method(WrappedRE2.prototype, "ok");
    for (let index = 0; index < 15_000; index += 1) {
      assert.deepEqual(
        values("5500000000 ABC1234567 ORD-42 refund", {
          matcherType,
          ...options,
        }),
        [expected],
      );
    }
    assert.equal(match.mock.callCount(), 0);
  });
}

test("advanced rules survive 4,000 evaluations", () => {
  for (let index = 0; index < 4_000; index += 1) {
    assert.deepEqual(
      values(`ref REF-${100_000 + index}`, { pattern: "REF-(?<id>[0-9]{6})" }),
      [`REF-${100_000 + index}`],
    );
  }
});

test("150 different memory-heavy patterns in a row do not exhaust the heap", () => {
  const message = "abc def طلب 12345 ".repeat(20);
  for (let index = 0; index < 150; index += 1) {
    assert.deepEqual(values(message, { pattern: heavyPattern(index) }), []);
  }
});

test("matchers are freed when matching throws", () => {
  for (let index = 0; index < 50; index += 1) {
    let matcher;
    assert.throws(
      () =>
        withAdvancedMatcher(rule({ pattern: heavyPattern(index) }), (re2) => {
          matcher = re2;
          assert.equal(re2.test("no match"), false);
          throw new Error("matching failed");
        }),
      { message: "matching failed" },
    );
    assert.throws(() => matcher.test("after"), /deleted object/u);
  }
});

test("matchers are freed when the expression is rejected after allocation", () => {
  for (let index = 0; index < 4_000; index += 1) {
    assert.throws(
      () => values("abc", { pattern: "(?<=ABC)\\d+" }),
      /^Error: Expression is not supported by the safe RE2 engine: Invalid regular expression: /u,
    );
    assert.throws(
      () => values("abc", { pattern: "(?<x>a)(?<x>b)" }),
      /^Error: Expression is not supported by the safe RE2 engine: Invalid regular expression: /u,
    );
  }
  assert.deepEqual(values("abc", { pattern: "b" }), ["b"]);
});

test("oversized advanced expressions are rejected before they can poison the RE2 heap", () => {
  const oversized = String.raw`(?:\p{L}{1,29}[0-9]+){1,3}`;
  for (let index = 0; index < 50; index += 1) {
    assert.throws(
      () => values("abc123", { pattern: oversized }),
      /safe RE2 compilation limit/u,
    );
  }
  assert.deepEqual(values("abc123", { pattern: "[a-z]+[0-9]+" }), ["abc123"]);
});

test("validation messages are unchanged", () => {
  const long = "a".repeat(241);
  for (const [overrides, message] of [
    [
      { matcherType: "exact_length", digitLength: 0 },
      "Digit length must be between 1 and 64.",
    ],
    [
      { matcherType: "exact_length", digitLength: 65 },
      "Digit length must be between 1 and 64.",
    ],
    [
      { matcherType: "prefix_length", prefix: " ", digitLength: 0 },
      "Prefix is required.",
    ],
    [
      { matcherType: "prefix_length", prefix: "A", digitLength: 1.5 },
      "Digit length must be between 1 and 64.",
    ],
    [
      { matcherType: "prefix_length", prefix: long },
      "Prefix exceeds 240 characters.",
    ],
    [{ matcherType: "starts_with", pattern: "" }, "Pattern is required."],
    [
      { matcherType: "contains", pattern: long },
      "Pattern exceeds 240 characters.",
    ],
    [{ pattern: "" }, "Expression is required."],
    [{ pattern: long }, "Expression exceeds 240 characters."],
  ]) {
    assert.throws(() => values("a1", overrides), { message });
  }
});

test("matching and truncation are unchanged on edge cases", () => {
  assert.deepEqual(values("aba", { pattern: "a*" }), ["a", "", "a", ""]);
  assert.deepEqual(
    values("a.b(c) A.B(C)", { matcherType: "contains", pattern: "a.b(c)" }),
    ["a.b(c)", "A.B(C)"],
  );
  assert.deepEqual(
    values("1234567890", { matcherType: "exact_length", digitLength: null }),
    ["1234567890"],
  );
  for (const options of [
    { pattern: "[0-9]" },
    { matcherType: "contains", pattern: "1" },
  ]) {
    const result = testRules("1 1 1", [rule(options)], {
      maxMatchesPerRule: 2,
    });
    assert.equal(result.occurrences.length, 2);
    assert.deepEqual(result.truncatedRuleIds, ["rule"]);
  }
});
