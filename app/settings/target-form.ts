import type { TargetInput } from "../../lib/hours-contract.ts";
import { formatList, formatNumber } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";

/** Target times count open hours, so they are never shown as days. */
export function formatMinutes(minutes: number, locale: Locale) {
  const part = (value: number, unit: "hour" | "minute") =>
    value
      ? [
          formatNumber(value, locale, {
            style: "unit",
            unit,
            unitDisplay: "long",
          }),
        ]
      : [];
  return formatList(
    [
      ...part(Math.floor(minutes / 60), "hour"),
      ...part(minutes % 60, "minute"),
    ],
    locale,
  );
}

export const TARGET_TIMES = [
  "first_reply_minutes",
  "update_minutes",
  "close_minutes",
] as const;
export type TargetTime = (typeof TARGET_TIMES)[number];
export const TARGET_PRESETS: Record<TargetTime, readonly number[]> = {
  first_reply_minutes: [5, 10, 15, 30, 60, 120, 240, 480],
  update_minutes: [15, 30, 60, 120, 240, 480, 1_440],
  close_minutes: [60, 120, 240, 480, 1_440, 2_880, 4_320],
};
export const MAX_TARGET_MINUTES = 525_600;

/** What was typed, in minutes. NaN when it is not a whole number the server accepts. */
export function typedMinutes(text: string, unit: "minutes" | "hours") {
  // Arabic-Indic and Persian digits are typed on Arabic keyboards.
  const digits = text
    .trim()
    .replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/gu, (digit) => String(digit.charCodeAt(0) - 0x6f0));
  if (!/^\d{1,6}$/u.test(digits)) return Number.NaN;
  const minutes = Number(digits) * (unit === "hours" ? 60 : 1);
  return minutes >= 1 && minutes <= MAX_TARGET_MINUTES ? minutes : Number.NaN;
}

/** One of the choices, none, or a typed amount. */
export type TimeDraft = {
  choice: number | "none" | "other";
  amount: string;
  unit: "minutes" | "hours";
};
export type TargetDraft = Record<TargetTime, TimeDraft> & {
  name: string;
  hours_id: string;
  /** Every team without its own target. */
  everyone: boolean;
  team_ids: string[];
};

export const timeDraft = (minutes: number | null): TimeDraft => ({
  choice: minutes ?? "none",
  amount: "",
  unit: "minutes",
});

/** null means no target. */
const minutesOf = (time: TimeDraft) =>
  time.choice === "none"
    ? null
    : time.choice === "other"
      ? typedMinutes(time.amount, time.unit)
      : time.choice;

export type TargetProblems = {
  name?: "required" | "taken";
  times: TargetTime[];
  noTime: boolean;
  hours: boolean;
  teams: boolean;
};

export function targetProblems(
  draft: TargetDraft,
  otherNames: readonly string[],
): TargetProblems | null {
  const name = draft.name.trim().toLocaleLowerCase();
  const problems: TargetProblems = {
    times: TARGET_TIMES.filter((key) => Number.isNaN(minutesOf(draft[key]))),
    noTime: TARGET_TIMES.every((key) => draft[key].choice === "none"),
    hours: !draft.hours_id,
    teams: !draft.everyone && draft.team_ids.length === 0,
  };
  if (!name) problems.name = "required";
  else if (
    otherNames.some((other) => other.trim().toLocaleLowerCase() === name)
  )
    problems.name = "taken";
  return problems.name ||
    problems.times.length ||
    problems.noTime ||
    problems.hours ||
    problems.teams
    ? problems
    : null;
}

export function targetInput(draft: TargetDraft): TargetInput {
  return {
    name: draft.name.trim(),
    hours_id: draft.hours_id,
    first_reply_minutes: minutesOf(draft.first_reply_minutes),
    update_minutes: minutesOf(draft.update_minutes),
    close_minutes: minutesOf(draft.close_minutes),
    team_ids: draft.everyone ? [] : draft.team_ids,
  };
}

/** Reads a form that was kept over a sign-in. Anything unexpected drops it. */
export function readKeptTarget(value: unknown) {
  try {
    const { id, version, draft } = value as {
      id: string | null;
      version: string | null;
      draft: TargetDraft;
    };
    const text = (item: unknown): item is string => typeof item === "string";
    const valid =
      (id === null ? version === null : text(id) && text(version)) &&
      text(draft.name) &&
      text(draft.hours_id) &&
      typeof draft.everyone === "boolean" &&
      draft.team_ids.every(text) &&
      TARGET_TIMES.every((key) => {
        const { amount, choice, unit } = draft[key];
        return (
          text(amount) &&
          (unit === "minutes" || unit === "hours") &&
          (choice === "none" || choice === "other" || Number.isInteger(choice))
        );
      });
    return valid ? { id, version, draft } : null;
  } catch {
    return null;
  }
}
