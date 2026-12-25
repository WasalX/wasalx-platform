import { formatDateTime } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";

function wallTime(value: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(value));
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    month: read("year") * 12 + read("month"),
    monthStart: read("day") === 1 && read("hour") === 0 && read("minute") === 0,
  };
}

/** A whole calendar month reads as its name; any other period reads as both of its exact ends. */
export function costPeriod(
  from: string,
  to: string,
  timeZone: string,
  locale: Locale,
) {
  const start = wallTime(from, timeZone);
  const end = wallTime(to, timeZone);
  if (start.monthStart && end.monthStart && end.month === start.month + 1)
    return formatDateTime(from, locale, {
      month: "long",
      year: "numeric",
      timeZone,
    });
  const options = {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  } as const;
  return `${formatDateTime(from, locale, options)} – ${formatDateTime(to, locale, options)}`;
}
