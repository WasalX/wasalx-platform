import { formatDateTime, wallClock } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";

// The month, counted from year 0, that starts at this instant; null at any other instant.
function monthStart(value: string, timeZone: string) {
  const [, year, month] =
    /^(\d+)-(\d+)-01T00:00$/u.exec(wallClock(value, timeZone)) ?? [];
  return year && month ? Number(year) * 12 + Number(month) : null;
}

/** A whole calendar month reads as its name; any other period reads as both of its exact ends. */
export function costPeriod(
  from: string,
  to: string,
  timeZone: string,
  locale: Locale,
) {
  const start = monthStart(from, timeZone);
  if (start !== null && monthStart(to, timeZone) === start + 1)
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
