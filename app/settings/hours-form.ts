import type {
  Holiday,
  HoursDays,
  HoursInput,
  HoursRange,
  HoursRow,
  WeekDay,
} from "../../lib/hours-contract.ts";
import { formatDateTime } from "../../lib/i18n/format.ts";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";

export const DISPLAY_DAYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const satisfies readonly WeekDay[];
/** The server writes the end of the day as 23:59. */
export const END_OF_DAY = "23:59";
export const MAX_RANGES = 10;
export const MAX_HOLIDAYS = 500;

export type HoursDraft = {
  name: string;
  timezone: string;
  days: HoursDays;
  holidays: Holiday[];
  makeDefault: boolean;
};

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const DATE = /^[12]\d{3}-\d{2}-\d{2}$/u;

export type RangeProblem = "overnight" | "empty" | "overlap";
export type HoursProblems = {
  name?: "required" | "taken";
  week?: "closed";
  days: Partial<Record<WeekDay, { index: number; problem: RangeProblem }>>;
};

export function rangeProblem(ranges: readonly HoursRange[]) {
  for (const [index, [start, end]] of ranges.entries()) {
    if (start === end) return { index, problem: "empty" } as const;
    if (start > end) return { index, problem: "overnight" } as const;
    if (
      ranges.some(
        ([otherStart, otherEnd], other) =>
          other < index && start < otherEnd && otherStart < end,
      )
    )
      return { index, problem: "overlap" } as const;
  }
  return null;
}

export function hoursProblems(
  draft: HoursDraft,
  otherNames: readonly string[],
): HoursProblems | null {
  const problems: HoursProblems = { days: {} };
  const name = draft.name.trim().toLocaleLowerCase();
  if (!name) problems.name = "required";
  else if (
    otherNames.some((other) => other.trim().toLocaleLowerCase() === name)
  )
    problems.name = "taken";
  if (!DISPLAY_DAYS.some((day) => draft.days[day].active))
    problems.week = "closed";
  for (const day of DISPLAY_DAYS) {
    const problem =
      draft.days[day].active && rangeProblem(draft.days[day].ranges);
    if (problem) problems.days[day] = problem;
  }
  return problems.name || problems.week || Object.keys(problems.days).length
    ? problems
    : null;
}

const nextDay = (day: WeekDay): WeekDay =>
  DISPLAY_DAYS[(DISPLAY_DAYS.indexOf(day) + 1) % 7]!;

/** 22:00 to 06:00 becomes 22:00 to the end of this day, and midnight to 06:00 on the next. */
export function splitOvernight(
  days: HoursDays,
  day: WeekDay,
  index: number,
): HoursDays {
  const range = days[day].ranges[index];
  if (!range || range[0] <= range[1]) return days;
  const following = nextDay(day);
  const next = days[following];
  return {
    ...days,
    [day]: {
      active: true,
      ranges: days[day].ranges.map((item, at) =>
        at === index ? [item[0], END_OF_DAY] : item,
      ),
    },
    [following]: {
      active: true,
      ranges: [
        ["00:00", range[1]],
        // Times of a closed day were not in use.
        ...(next.active ? next.ranges : []),
      ],
    },
  };
}

export function draftFromRow(row: HoursRow): HoursDraft {
  return {
    name: row.name,
    timezone: row.timezone,
    days: row.days,
    holidays: row.holidays,
    makeDefault: row.default,
  };
}

export function hoursInput(draft: HoursDraft): HoursInput {
  return {
    name: draft.name.trim(),
    timezone: draft.timezone,
    days: Object.fromEntries(
      DISPLAY_DAYS.map((day) => {
        const { active, ranges } = draft.days[day];
        // A closed day keeps its times only when the server accepts them.
        return [
          day,
          {
            active,
            ranges: active || !rangeProblem(ranges) ? [...ranges].sort() : [],
          },
        ];
      }),
    ) as HoursDays,
    holidays: draft.holidays,
    ...(draft.makeDefault ? { default: true } : {}),
  };
}

/** Reads a form that was kept over a sign-in. Anything unexpected drops it. */
export function readKeptDraft(value: unknown) {
  try {
    const { id, version, draft } = value as {
      id: string | null;
      version: string | null;
      draft: HoursDraft;
    };
    const text = (item: unknown): item is string => typeof item === "string";
    const valid =
      (id === null ? version === null : text(id) && text(version)) &&
      text(draft.name) &&
      text(draft.timezone) &&
      typeof draft.makeDefault === "boolean" &&
      DISPLAY_DAYS.every(
        (day) =>
          typeof draft.days[day].active === "boolean" &&
          draft.days[day].ranges.every(
            (range) => range.length === 2 && range.every((at) => TIME.test(at)),
          ),
      ) &&
      draft.holidays.every((item) => DATE.test(item.date) && text(item.name));
    return valid ? { id, version, value: draft } : null;
  } catch {
    return null;
  }
}

const EN_DAYS: Record<string, WeekDay> = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

export type OpenState =
  | { state: "open" }
  | { state: "closed" }
  | { state: "opens"; date: string; inDays: number; time: string };

/** Open now, or the next opening within a month, in the zone of the hours. */
export function openState(
  hours: Pick<HoursRow, "days" | "holidays" | "timezone">,
  now: number,
): OpenState {
  let parts: Record<string, string>;
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: hours.timezone,
        weekday: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(now)
        .map((part) => [part.type, part.value]),
    );
  } catch {
    return { state: "closed" };
  }
  const today = DISPLAY_DAYS.indexOf(EN_DAYS[parts.weekday!]!);
  const clock = `${parts.hour}:${parts.minute}`;
  const midnight = Date.parse(
    `${parts.year}-${parts.month}-${parts.day}T00:00Z`,
  );
  const off = new Set(hours.holidays.map((holiday) => holiday.date));
  for (let inDays = 0; inDays <= 31; inDays++) {
    const date = new Date(midnight + inDays * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const day = hours.days[DISPLAY_DAYS[(today + inDays) % 7]!];
    if (!day.active || off.has(date)) continue;
    const ranges = [...day.ranges].sort();
    if (
      inDays === 0 &&
      ranges.some(
        ([start, end]) =>
          start <= clock &&
          (clock < end || (end === END_OF_DAY && clock === end)),
      )
    )
      return { state: "open" };
    const next = ranges.find(([start]) => inDays > 0 || start > clock);
    if (next) return { state: "opens", date, inDays, time: next[0] };
  }
  return { state: "closed" };
}

/** A wall-clock time in the words of the page language. The end of the day reads as midnight. */
export function formatClock(time: string, locale: Locale) {
  return formatDateTime(
    `1970-01-01T${time === END_OF_DAY ? "00:00" : time}:00Z`,
    locale,
    { timeStyle: "short", timeZone: "UTC" },
  );
}

export function formatDay(day: WeekDay, locale: Locale) {
  // 1970-01-04 was a Sunday.
  return formatDateTime(
    Date.UTC(1970, 0, 4 + DISPLAY_DAYS.indexOf(day)),
    locale,
    { weekday: "long", timeZone: "UTC" },
  );
}

export function formatHolidayDate(date: string, locale: Locale, now: number) {
  return formatDateTime(`${date}T00:00:00Z`, locale, {
    month: "long",
    day: "numeric",
    ...(date.startsWith(String(new Date(now).getUTCFullYear()))
      ? {}
      : { year: "numeric" }),
    timeZone: "UTC",
  });
}

export function formatZone(timezone: string, locale: Locale) {
  try {
    return (
      new Intl.DateTimeFormat(languageTag(locale), {
        timeZone: timezone,
        timeZoneName: "shortGeneric",
      })
        .formatToParts(0)
        .find((part) => part.type === "timeZoneName")?.value ?? timezone
    );
  } catch {
    return timezone;
  }
}

/** Choices every 15 minutes, plus the stored time when it falls between them. */
export function timeChoices(current: string, end: boolean) {
  const choices = Array.from(
    { length: 96 },
    (_, step) =>
      `${String(Math.floor(step / 4)).padStart(2, "0")}:${String((step % 4) * 15).padStart(2, "0")}`,
  );
  if (end) choices.splice(0, 1);
  if (current !== END_OF_DAY && !choices.includes(current))
    choices.push(current);
  choices.sort();
  if (end || current === END_OF_DAY) choices.push(END_OF_DAY);
  return choices;
}
