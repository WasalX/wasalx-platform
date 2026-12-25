import { languageTag, type Locale } from "./locales.ts";

export type DateValue = Date | number | string;

function dateValue(value: DateValue) {
  const result = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(result.getTime()))
    throw new RangeError("Invalid date value");
  return result;
}

// undefined formats in the runtime's zone, which is the user's zone in the browser.
// null means the user's zone is not known yet (server render and hydration).
let displayTimeZone: string | null | undefined;

export function setDisplayTimeZone(timeZone: string | null | undefined) {
  displayTimeZone = timeZone;
}

export function formatDateTime(
  value: DateValue,
  locale: Locale,
  options?: Intl.DateTimeFormatOptions,
) {
  const date = dateValue(value);
  const selectedOptions = options ?? {
    dateStyle: "medium",
    timeStyle: "short",
  };
  const timeZone = selectedOptions.timeZone ?? displayTimeZone;
  // Render nothing rather than a time in a zone that is not the user's.
  if (timeZone === null) return "";
  return new Intl.DateTimeFormat(languageTag(locale), {
    ...selectedOptions,
    timeZone,
  }).format(date);
}

/** The name of a zone in the page language, such as "Saudi Arabia Time". */
export function formatTimeZone(timeZone: string, locale: Locale) {
  try {
    return (
      new Intl.DateTimeFormat(languageTag(locale), {
        timeZone,
        timeZoneName: "shortGeneric",
      })
        .formatToParts(0)
        .find((part) => part.type === "timeZoneName")?.value ?? timeZone
    );
  } catch {
    return timeZone;
  }
}

/** For calculations, never for display: the local time in a zone as YYYY-MM-DDTHH:MM. "" for an unknown zone. */
export function wallClock(value: DateValue, timeZone: string) {
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      dateStyle: "short",
      timeStyle: "short",
    })
      .format(dateValue(value))
      .replace(" ", "T");
  } catch {
    return "";
  }
}

// A native date, datetime-local or time field shows its value in the browser's own
// locale, not the page's (#1445). Its value is a wall-clock string in the zone its
// label names, so formatting it as UTC shows exactly what was chosen. "" when empty
// or incomplete.
export function formatNativeDateValue(
  value: string,
  type: "date" | "datetime-local" | "time",
  locale: Locale,
) {
  const date = new Date(
    `${type === "time" ? `1970-01-01T${value}` : type === "date" ? `${value}T00:00` : value}Z`,
  );
  return !value || Number.isNaN(date.getTime())
    ? ""
    : formatDateTime(date, locale, {
        dateStyle: type === "time" ? undefined : "medium",
        timeStyle: type === "date" ? undefined : "short",
        timeZone: "UTC",
      });
}

export function formatNumber(
  value: number,
  locale: Locale,
  options?: Intl.NumberFormatOptions,
) {
  return new Intl.NumberFormat(languageTag(locale), options).format(value);
}

export function formatCurrency(
  value: number,
  currency: string,
  locale: Locale,
) {
  return formatNumber(value, locale, {
    style: "currency",
    currency,
    currencyDisplay: "symbol",
  });
}

export function formatList(values: readonly string[], locale: Locale) {
  return new Intl.ListFormat(languageTag(locale), {
    style: "long",
    type: "conjunction",
  }).format(values);
}

export function formatRelativeTime(
  value: DateValue,
  locale: Locale,
  relativeTo: DateValue,
) {
  const seconds =
    (dateValue(value).getTime() - dateValue(relativeTo).getTime()) / 1_000;
  const absolute = Math.abs(seconds);
  if (absolute < 30) {
    return new Intl.RelativeTimeFormat(languageTag(locale), {
      numeric: "auto",
    }).format(0, "second");
  }
  const [divisor, unit]: [number, Intl.RelativeTimeFormatUnit] =
    absolute < 60
      ? [1, "second"]
      : absolute < 3_600
        ? [60, "minute"]
        : absolute < 86_400
          ? [3_600, "hour"]
          : absolute < 604_800
            ? [86_400, "day"]
            : absolute < 2_629_800
              ? [604_800, "week"]
              : absolute < 31_557_600
                ? [2_629_800, "month"]
                : [31_557_600, "year"];
  return new Intl.RelativeTimeFormat(languageTag(locale), {
    numeric: "auto",
  }).format(Math.round(seconds / divisor), unit);
}

export function formatPastRelativeTime(
  value: DateValue,
  locale: Locale,
  relativeTo: DateValue,
) {
  const event = dateValue(value);
  const reference = dateValue(relativeTo);
  return formatRelativeTime(
    event.getTime() > reference.getTime() ? reference : event,
    locale,
    reference,
  );
}

const durationUnits = [
  [86_400, "day"],
  [3_600, "hour"],
  [60, "minute"],
  [1, "second"],
] as const;

export function formatDuration(totalSeconds: number, locale: Locale) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
    throw new RangeError("Duration must be a finite non-negative number");
  }
  let remaining = Math.round(totalSeconds);
  const parts: string[] = [];
  for (const [seconds, unit] of durationUnits) {
    const amount = Math.floor(remaining / seconds);
    if (!amount && parts.length === 0 && seconds !== 1) continue;
    if (amount || (seconds === 1 && parts.length === 0)) {
      parts.push(
        new Intl.NumberFormat(languageTag(locale), {
          style: "unit",
          unit,
          unitDisplay: "long",
        }).format(amount),
      );
      remaining -= amount * seconds;
    }
    if (parts.length === 2) break;
  }
  return formatList(parts, locale);
}

// Avatar initials skip name parts that start with a separator such as "·", so the mark shows only letters or digits.
// Arabic letters join into a word, so an Arabic name gets one letter, without the article "ال".
export function formatInitials(name: string, locale: Locale) {
  const parts = name
    .split(/\s+/u)
    .filter((part) => /^[\p{L}\p{N}]/u.test(part));
  if (/^\p{Script=Arabic}/u.test(parts[0] ?? "")) {
    const letter = Array.from(parts[0]!.replace(/^ال(?=..)/u, ""))[0]!;
    return letter === "ه" ? "هـ" : letter;
  }
  return parts
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join("")
    .toLocaleUpperCase(locale);
}

export function formatBytes(bytes: number, locale: Locale) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError("Bytes must be a finite non-negative number");
  }
  const units = [
    "byte",
    "kilobyte",
    "megabyte",
    "gigabyte",
    "terabyte",
  ] as const;
  const unitIndex =
    bytes === 0
      ? 0
      : Math.min(Math.floor(Math.log(bytes) / Math.log(1_024)), 4);
  const value = bytes / 1_024 ** unitIndex;
  return new Intl.NumberFormat(languageTag(locale), {
    style: "unit",
    unit: units[unitIndex],
    unitDisplay: "short",
    maximumFractionDigits: unitIndex === 0 ? 0 : 1,
  }).format(value);
}

/** Keeps a name, number or code from changing the direction of the text around it. */
export const isolate = (value: string) => `\u2068${value}\u2069`;
