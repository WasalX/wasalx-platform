import type { GroupRule } from "./model";

/** A reference that a rule should find, built from the rule itself; null when only an expert pattern describes it. */
export function exampleReference(rule: GroupRule | undefined) {
  if (!rule) return null;
  const length = Number(rule.digitLength);
  const digits =
    Number.isInteger(length) && length > 0
      ? Array.from({ length }, (_, index) => String(9 - (index % 10))).join("")
      : "";
  if (rule.matcherType === "exact_length" && digits)
    return { reference: digits, atStart: false };
  if (rule.matcherType === "prefix_length" && rule.prefix && digits)
    return { reference: `${rule.prefix}${digits}`, atStart: false };
  if (rule.matcherType === "contains" && rule.pattern)
    return { reference: rule.pattern, atStart: false };
  if (rule.matcherType === "starts_with" && rule.pattern)
    return { reference: rule.pattern, atStart: true };
  return null;
}

/** Splits the checked text at the found references; overlapping finds are shown once. */
export function markReferences(
  text: string,
  highlights: readonly { start: number; end: number }[],
) {
  const parts: { text: string; found: boolean }[] = [];
  let position = 0;
  for (const { start, end } of [...highlights].sort(
    (first, second) => first.start - second.start || second.end - first.end,
  )) {
    if (start < position || end <= start || end > text.length) continue;
    if (start > position)
      parts.push({ text: text.slice(position, start), found: false });
    parts.push({ text: text.slice(start, end), found: true });
    position = end;
  }
  if (position < text.length)
    parts.push({ text: text.slice(position), found: false });
  return parts;
}

export type TryOutcome = "opens" | "none" | "review";

/** The same limit as live messages: too many references are held for a person. */
export function tryOutcome(count: number, limit: number): TryOutcome {
  if (!count) return "none";
  return count > limit ? "review" : "opens";
}

/** The reply as the group would read it. No case exists yet, so its number is named, never invented. */
export function previewReply(reply: string, count: number, caseNumber: string) {
  return reply
    .replaceAll("{{tickets}}", caseNumber)
    .replaceAll("{{reference}}", caseNumber)
    .replaceAll("{{count}}", String(count));
}
