import {
  REPORT_MAXIMUM_DAYS,
  withinTarget,
  type ReportInput,
  type ReportSummary,
} from "../lib/reports-contract.ts";
import {
  formatDateTime,
  formatDuration,
  formatNumber,
} from "../lib/i18n/format.ts";
import type { Locale } from "../lib/i18n/locales.ts";

export const REPORT_PERIODS = ["7", "30", "90", "custom"] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];
export type ReportFilter = {
  period: ReportPeriod;
  /** Used by the custom period only. */
  from: string;
  to: string;
  team: string;
};

const DAY = /^20\d{2}-\d{2}-\d{2}$/u;
const TEAM = /^[1-9]\d{0,15}$/u;
const DAY_MS = 86_400_000;

function isDay(value: string) {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/** Calendar days have no clock, so moving between them never crosses a clock change. */
export function addDays(day: string, amount: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + amount * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

export function countDays(from: string, to: string) {
  return (
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS +
    1
  );
}

/** The calendar day in the workspace time zone, not in the browser's. */
export function todayIn(timeZone: string, now: number): string {
  // English gives Latin digits, which the server expects.
  const part = (options: Intl.DateTimeFormatOptions) =>
    formatDateTime(now, "en", { ...options, timeZone }).padStart(2, "0");
  try {
    return [
      part({ year: "numeric" }),
      part({ month: "2-digit" }),
      part({ day: "2-digit" }),
    ].join("-");
  } catch {
    return todayIn("UTC", now);
  }
}

export type RangeProblem = "missing" | "order" | "long" | "future";

/** The inclusive days to ask for. A preset ends today. */
export function reportRange(
  filter: ReportFilter,
  today: string,
): { from: string; to: string } | { problem: RangeProblem } {
  if (filter.period !== "custom")
    return { from: addDays(today, 1 - Number(filter.period)), to: today };
  const { from, to } = filter;
  if (!isDay(from) || !isDay(to)) return { problem: "missing" };
  if (from > to) return { problem: "order" };
  if (to > today) return { problem: "future" };
  if (countDays(from, to) > REPORT_MAXIMUM_DAYS) return { problem: "long" };
  return { from, to };
}

export function reportInput(
  range: { from: string; to: string },
  team: string,
): ReportInput {
  return {
    from: range.from,
    to: range.to,
    ...(team ? { team_id: team } : {}),
  };
}

export function readReportFilter(search: string): ReportFilter {
  const params = new URLSearchParams(search);
  const read = (key: string) => params.get(key) ?? "";
  const day = (key: string) => (isDay(read(key)) ? read(key) : "");
  const period =
    REPORT_PERIODS.find((value) => value === read("period")) ?? "7";
  const custom = period === "custom";
  return {
    period,
    from: custom ? day("from") : "",
    to: custom ? day("to") : "",
    team: TEAM.test(read("team")) ? read("team") : "",
  };
}

export function reportUrlParams(filter: ReportFilter) {
  const custom = filter.period === "custom";
  return {
    period: filter.period === "7" ? null : filter.period,
    from: custom ? filter.from : null,
    to: custom ? filter.to : null,
    team: filter.team,
  };
}

export const EMPTY_URL_PARAMS = {
  period: null,
  from: null,
  to: null,
  team: null,
};

export function isEmptyReport({ totals, by_day, by_agent }: ReportSummary) {
  return (
    !totals.conversations &&
    !totals.closed &&
    !totals.rating_count &&
    !by_agent.length &&
    by_day.every((day) => !day.received && !day.closed)
  );
}

const UNITS = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
  ["second", 1],
] as const;

/** At most two short units, such as "1 hr 20 min". */
export function formatShortDuration(seconds: number, locale: Locale) {
  const precision = seconds < 60 ? 1 : seconds < 86_400 ? 60 : 3_600;
  let left = Math.round(seconds / precision) * precision;
  const parts: string[] = [];
  for (const [unit, size] of UNITS) {
    const amount = Math.floor(left / size);
    left -= amount * size;
    if (amount && parts.length < 2)
      parts.push(
        formatNumber(amount, locale, {
          style: "unit",
          unit,
          unitDisplay: "short",
        }),
      );
  }
  return parts.join(" ") || formatDuration(0, locale);
}

export function formatRating(value: number, locale: Locale) {
  return formatNumber(value, locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

/** A whole-number axis with three to five lines. */
export function axisTicks(maximum: number) {
  const top = Math.max(1, maximum);
  const power = 10 ** Math.floor(Math.log10(top / 4 || 1));
  const step = Math.max(
    1,
    [1, 2, 5, 10].map((unit) => unit * power).find((unit) => unit * 4 >= top)!,
  );
  const count = Math.max(1, Math.ceil(top / step));
  return Array.from({ length: count + 1 }, (_, index) => index * step);
}

type CsvValue = string | number | null;

/** A spreadsheet runs text that starts like a formula, so such text gets a leading quote. */
export function csvCell(value: CsvValue) {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const safe = /^\s*[=+\-@]|^[\t\r\n]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export type ReportCsvLabels = Record<
  | "totals"
  | "byDay"
  | "byTeam"
  | "byPerson"
  | "from"
  | "to"
  | "timezone"
  | "day"
  | "team"
  | "person"
  | "conversations"
  | "received"
  | "answered"
  | "replies"
  | "closed"
  | "firstReply"
  | "withinTarget"
  | "withTarget"
  | "topTags"
  | "tag"
  | "closeTime"
  | "rating"
  | "ratings",
  string
>;

/** The tables on the screen, one under the other. Times are seconds, so they can be calculated with. */
export function reportCsv(
  report: ReportSummary,
  range: { from: string; to: string },
  label: ReportCsvLabels,
) {
  const { totals } = report;
  const within = withinTarget(totals);
  const rows: CsvValue[][] = [
    [label.totals],
    [label.from, range.from],
    [label.to, range.to],
    [label.timezone, report.timezone],
    [label.conversations, totals.conversations],
    [label.answered, totals.answered],
    [label.closed, totals.closed],
    [label.firstReply, totals.first_reply_median_seconds],
    ...(within === null
      ? []
      : [
          [label.withinTarget, within],
          [label.withTarget, totals.first_replies_with_target!],
        ]),
    [label.closeTime, totals.close_median_seconds],
    [label.rating, totals.rating_average],
    [label.ratings, totals.rating_count],
    [],
    [label.byDay],
    [label.day, label.received, label.answered, label.closed],
    ...report.by_day.map((row) => [
      row.date,
      row.received,
      row.answered,
      row.closed,
    ]),
    [],
    [label.byTeam],
    [label.team, label.conversations, label.firstReply, label.closed],
    ...report.by_team.map((row) => [
      row.name,
      row.conversations,
      row.first_reply_median_seconds,
      row.closed,
    ]),
    [],
    [label.byPerson],
    [label.person, label.replies, label.closed, label.rating],
    ...report.by_agent.map((row) => [
      row.name,
      row.replies,
      row.closed,
      row.rating_average,
    ]),
    ...(report.top_tags?.length
      ? [
          [],
          [label.topTags],
          [label.tag, label.conversations],
          ...report.top_tags.map((row) => [row.name, row.conversations]),
        ]
      : []),
  ];
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
