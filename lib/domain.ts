import {
  normalizeMessage,
  containsMatches,
  exactLengthMatches,
  prefixLengthMatches,
  isAsciiWord,
} from "./literal-matcher.ts";
export { normalizeMessage } from "./literal-matcher.ts";
import { RE2, type RE2ExecArray } from "re2-wasm";

export type MatcherType =
  "exact_length" | "prefix_length" | "starts_with" | "contains" | "advanced";

export type GroupCommand = {
  actionId: string;
  input: Record<string, string>;
  successReply: string;
  failureReply: string;
};

export type TriggerRule = {
  id: string;
  name: string;
  matcherType: MatcherType;
  pattern: string;
  prefix: string | null;
  digitLength: number | null;
  priority: number;
  enabled: boolean;
  matchCount: number;
  version: number;
  groupCommand?: GroupCommand;
  teamSenderPolicy?: "include" | "exclude";
  /** The published rule list this rule is in, when the source knows it. */
  ruleSetId?: string;
  ruleSetName?: string;
};

export type RuleSender = "team" | "customer" | "unknown";

export function ruleAllowsSender(
  rule: TriggerRule,
  sender: RuleSender,
): boolean {
  // An unresolved identity cannot prove that a sender is outside the team.
  return (
    rule.teamSenderPolicy === undefined ||
    rule.teamSenderPolicy === "include" ||
    (rule.teamSenderPolicy === "exclude" && sender === "customer")
  );
}

export function rulesAllowUnmatchedAssociation(
  rules: TriggerRule[],
  sender: RuleSender,
): boolean {
  // A quote or case number has no matched rule to authorize bypassing an exclusion.
  return rules.every((rule) => !rule.enabled || ruleAllowsSender(rule, sender));
}

export type RuleMatch = {
  ruleId: string;
  ruleName: string;
  value: string;
  normalizedValue: string;
  start: number;
  end: number;
};

const MAX_PATTERN_LENGTH = 240;
// RE2-WASM uses a fixed 16 MiB heap. Compilation can allocate substantially
// more than the source length for Unicode properties and nested repetition,
// and a failed constructor cannot return a handle to free those allocations.
// Reject patterns whose conservative estimate is above a small fraction of
// that heap before entering the WASM module.
const MAX_ESTIMATED_RE2_BYTES = 1_000_000;
const MAX_DIGIT_LENGTH = 64;
const MAX_MATCHES_PER_RULE = 1_000;
const MAX_TOTAL_OCCURRENCES = 10_000;

function requiredDigitLength(rule: TriggerRule): number {
  const length =
    rule.digitLength ?? (rule.matcherType === "exact_length" ? 10 : 7);
  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > MAX_DIGIT_LENGTH
  ) {
    throw new Error(`Digit length must be between 1 and ${MAX_DIGIT_LENGTH}.`);
  }
  return length;
}

function requiredLiteral(value: string | null, label: string): string {
  const literal = value?.trim() ?? "";
  if (!literal) throw new Error(`${label} is required.`);
  if (literal.length > MAX_PATTERN_LENGTH) {
    throw new Error(`${label} exceeds ${MAX_PATTERN_LENGTH} characters.`);
  }
  return literal;
}

type NativeHandle = { delete(): void };
type NativeGroupNames = NativeHandle & { keys(): NativeHandle };
type NativeMatcher = NativeHandle & {
  capturingGroupNames(): NativeGroupNames;
};

function estimatedRe2Bytes(pattern: string): number {
  let estimate = Math.max(1, pattern.length) * 1_024;
  const unicodePropertyCount = pattern.match(/\\p\{[^}]+\}/gu)?.length ?? 0;
  for (let index = 0; index < unicodePropertyCount; index += 1) estimate *= 8;
  for (const match of pattern.matchAll(/\{(\d+)(?:,(\d*)?)?\}/gu)) {
    const upper = match[2] ? Number(match[2]) : Number(match[1]);
    // A large flat repetition is cheap in RE2. Cap its contribution here so
    // this guard focuses on the nested/Unicode combinations that expand the
    // compiler's intermediate representation.
    estimate *= Math.min(32, Math.max(2, Number.isSafeInteger(upper) ? upper : 2));
    if (estimate > MAX_ESTIMATED_RE2_BYTES) return estimate;
  }
  const repeatedAtomCount = pattern.match(/[+*]/gu)?.length ?? 0;
  for (let index = 0; index < repeatedAtomCount; index += 1) estimate *= 2;
  return estimate;
}

/**
 * Compiles an expression while recording every WASM allocation RE2 makes.
 * re2-wasm exposes no dispose method, and its constructor can throw after it
 * has allocated, so the handles are recorded as the constructor creates them.
 */
function compileOwned(pattern: string, owned: NativeHandle[]): RE2 {
  const own = <T extends NativeHandle>(handle: T): T => {
    owned.push(handle);
    return handle;
  };
  class OwnedRE2 extends RE2 {}
  Object.defineProperty(OwnedRE2.prototype, "wrapper", {
    set(this: RE2, native: NativeMatcher) {
      own(native);
      const readGroupNames = native.capturingGroupNames.bind(native);
      native.capturingGroupNames = () => {
        const names = own(readGroupNames());
        const readKeys = names.keys.bind(names);
        names.keys = () => own(readKeys());
        return names;
      };
      Object.defineProperty(this, "wrapper", { value: native });
    },
  });
  return new OwnedRE2(pattern, "giu");
}

/**
 * Compiles an advanced rule with RE2, so matching cannot backtrack
 * catastrophically, and frees it when `run` returns or throws. The matcher must
 * not outlive `run`. Do not cache matchers: re2-wasm has a fixed 16 MB heap that
 * never recovers once exhausted, and a few large patterns can fill it.
 */
export function withAdvancedMatcher<T>(
  rule: TriggerRule,
  run: (matcher: RE2) => T,
): T {
  if (!rule.pattern) throw new Error("Expression is required.");
  if (rule.pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`Expression exceeds ${MAX_PATTERN_LENGTH} characters.`);
  }
  if (estimatedRe2Bytes(rule.pattern) > MAX_ESTIMATED_RE2_BYTES) {
    throw new Error("Expression exceeds the safe RE2 compilation limit.");
  }
  const owned: NativeHandle[] = [];
  try {
    let matcher: RE2;
    try {
      matcher = compileOwned(rule.pattern, owned);
    } catch (error) {
      throw new Error(
        `Expression is not supported by the safe RE2 engine: ${error instanceof Error ? error.message : "invalid expression"}`,
      );
    }
    return run(matcher);
  } finally {
    for (const handle of owned.reverse()) handle.delete();
  }
}

type LocatedMatch = { value: string; start: number; end: number };

function startsWithMatches(
  input: string,
  literal: string,
  limit: number,
): LocatedMatch[] {
  const matches: LocatedMatch[] = [];
  const upperInput = input.toUpperCase();
  const upperLiteral = literal.toUpperCase();
  let cursor = 0;
  while (cursor <= input.length - literal.length && matches.length < limit) {
    const start = upperInput.indexOf(upperLiteral, cursor);
    if (start < 0) break;
    let end = start + literal.length;
    if (!isAsciiWord(input[start - 1])) {
      while (
        end < input.length &&
        (isAsciiWord(input[end]) || input[end] === "-")
      )
        end += 1;
      matches.push({ value: input.slice(start, end), start, end });
    }
    cursor = start + Math.max(1, literal.length);
  }
  return matches;
}

function re2Matches(
  input: string,
  matcher: RE2,
  limit: number,
): LocatedMatch[] {
  const matches: LocatedMatch[] = [];
  let result: RE2ExecArray | null;
  while ((result = matcher.exec(input)) !== null) {
    const value = result[0] ?? "";
    const start = result.index;
    matches.push({ value, start, end: start + value.length });
    if (matches.length >= limit) break;
    if (value.length === 0) matcher.lastIndex += 1;
  }
  return matches;
}

function evaluateRule(
  input: string,
  rule: TriggerRule,
  limit: number,
): LocatedMatch[] {
  switch (rule.matcherType) {
    case "exact_length":
      return exactLengthMatches(input, requiredDigitLength(rule), limit);
    case "prefix_length":
      return prefixLengthMatches(
        input,
        requiredLiteral(rule.prefix, "Prefix"),
        requiredDigitLength(rule),
        limit,
      );
    case "starts_with":
      return startsWithMatches(
        input,
        requiredLiteral(rule.pattern, "Pattern"),
        limit,
      );
    case "contains":
      return containsMatches(
        input,
        requiredLiteral(rule.pattern, "Pattern"),
        limit,
      );
    case "advanced":
      return withAdvancedMatcher(rule, (matcher) =>
        re2Matches(input, matcher, limit),
      );
  }
}

export type RuleTestLimits = {
  maxMatchesPerRule?: number;
  maxTotalOccurrences?: number;
  sender?: RuleSender;
};

export function testRules(
  message: string,
  rules: TriggerRule[],
  limits: RuleTestLimits = {},
) {
  const normalized = normalizeMessage(message);
  const occurrences: RuleMatch[] = [];
  const truncatedRuleIds = new Set<string>();
  const perRule = boundedLimit(limits.maxMatchesPerRule, MAX_MATCHES_PER_RULE);
  const total = boundedLimit(limits.maxTotalOccurrences, MAX_TOTAL_OCCURRENCES);

  for (const rule of [...rules]
    .filter((r) => r.enabled && ruleAllowsSender(r, limits.sender ?? "unknown"))
    .sort((a, b) => a.priority - b.priority)) {
    const remaining = total - occurrences.length;
    if (remaining === 0) {
      if (evaluateRule(normalized, rule, 1).length > 0) {
        truncatedRuleIds.add(rule.id);
        break;
      }
      continue;
    }
    const accepted = Math.min(perRule, remaining);
    const located = evaluateRule(normalized, rule, accepted + 1);
    if (located.length > accepted) truncatedRuleIds.add(rule.id);
    for (const result of located.slice(0, accepted)) {
      const value = result.value;
      const normalizedValue = value.toUpperCase();
      occurrences.push({
        ruleId: rule.id,
        ruleName: rule.name,
        value,
        normalizedValue,
        start: result.start,
        end: result.end,
      });
    }
  }

  const seen = new Set<string>();
  const matches = occurrences.filter((occurrence) => {
    const key = `${occurrence.ruleId}:${occurrence.normalizedValue}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    original: message,
    normalized,
    matches,
    occurrences,
    truncatedRuleIds: [...truncatedRuleIds],
  };
}

function boundedLimit(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, fallback)
    : fallback;
}
