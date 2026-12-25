import type { TriggerRule } from "./domain";

export type SavedExample = {
  name: string;
  message: string;
  expectedMatches: string[];
  sender?: "team" | "customer" | "unknown";
};

/** One rule as a rule-set version stores it. */
export type RuleSnapshot = {
  id?: string;
  name: string;
  matcherType: TriggerRule["matcherType"];
  pattern: string;
  matcherOptions?: Record<string, unknown>;
  priority: number;
  enabled: boolean;
  savedExamples?: SavedExample[];
};

export type RuleSetVersion = Record<string, unknown> & {
  id: string;
  family_id?: string;
  familyId?: string;
  name: string;
  version: number;
  state: "DRAFT" | "ACTIVE" | "RETIRED";
  revision: number;
  rules?: RuleSnapshot[];
};

export const ruleSetFamily = (item: RuleSetVersion) =>
  String(item.family_id ?? item.familyId ?? "");

/** The expression a rule saves for what the person chose. */
export function rulePattern(
  form: Pick<TriggerRule, "matcherType" | "pattern"> & {
    prefix: string;
    digitLength: number;
  },
) {
  if (form.matcherType === "exact_length")
    return `(?<!\\d)\\d{${form.digitLength}}(?!\\d)`;
  if (form.matcherType === "prefix_length")
    return `\\b${form.prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\d{${form.digitLength}}\\b`;
  return form.pattern;
}

/** A reference the rule would find, or null when it cannot be derived. */
export function ruleExample(
  rule: Pick<TriggerRule, "matcherType" | "pattern"> & {
    prefix?: string | null;
    digitLength?: number | null;
  },
) {
  const digits = (length: number) =>
    "9876543210".repeat(7).slice(0, Math.min(Math.max(length, 0), 64));
  if (rule.matcherType === "exact_length") return digits(rule.digitLength ?? 0);
  if (rule.matcherType === "prefix_length")
    return `${rule.prefix ?? ""}${digits(rule.digitLength ?? 0)}`;
  return rule.matcherType === "advanced" ? null : rule.pattern || null;
}

/** The stored form of the rule being edited, with the example that passed. */
export function ruleSnapshot(
  candidate: TriggerRule,
  savedExamples: SavedExample[],
): RuleSnapshot {
  return {
    name: candidate.name,
    matcherType: candidate.matcherType,
    pattern: candidate.pattern,
    matcherOptions: {
      ...(candidate.matcherType === "prefix_length"
        ? { prefix: candidate.prefix }
        : {}),
      ...(candidate.matcherType === "prefix_length" ||
      candidate.matcherType === "exact_length"
        ? { digitLength: candidate.digitLength }
        : {}),
      ...(candidate.groupCommand
        ? { groupCommand: candidate.groupCommand }
        : {}),
      ...(candidate.teamSenderPolicy
        ? { teamSenderPolicy: candidate.teamSenderPolicy }
        : {}),
    },
    priority: candidate.priority,
    enabled: candidate.enabled,
    savedExamples,
  };
}

const stored = (rule: RuleSnapshot): RuleSnapshot => ({
  name: rule.name,
  matcherType: rule.matcherType,
  pattern: rule.pattern,
  matcherOptions: rule.matcherOptions,
  priority: rule.priority,
  enabled: rule.enabled,
  savedExamples: rule.savedExamples,
});

/** Rules of the next version: one replaced, or one added at the end. */
export function withRule(
  rules: readonly RuleSnapshot[],
  next: RuleSnapshot,
  replacedId: string | null,
): RuleSnapshot[] {
  if (replacedId === null)
    return [
      ...rules.map(stored),
      {
        ...next,
        priority: Math.max(0, ...rules.map((rule) => rule.priority)) + 1,
      },
    ];
  return rules.map((rule) =>
    rule.id === replacedId
      ? { ...next, priority: rule.priority }
      : stored(rule),
  );
}

/** Rules of the next version in the given order; every other field is kept. */
export function inOrder(
  rules: readonly RuleSnapshot[],
  ids: readonly string[],
): RuleSnapshot[] {
  if (
    ids.length !== rules.length ||
    new Set(ids).size !== ids.length ||
    !rules.every((rule) => ids.includes(String(rule.id)))
  )
    throw new Error("The order must name every rule once");
  const priorities = rules
    .map((rule) => rule.priority)
    .toSorted((left, right) => left - right);
  return ids.map((id, index) => ({
    ...stored(rules.find((rule) => rule.id === id)!),
    priority: priorities[index]!,
  }));
}

export const activeSetOf = (sets: readonly RuleSetVersion[], ruleId: string) =>
  sets.find(
    (set) =>
      set.state === "ACTIVE" && set.rules?.some((rule) => rule.id === ruleId),
  );
