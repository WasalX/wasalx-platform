import { languageTag, type Locale } from "./locales.ts";

export type DateValue = Date | number | string;

/** Formatters kept per type. Zones and currencies come from tenants, so the number of keys has to be bounded. */
export const FORMATTER_CACHE_LIMIT = 128;

type FormatterOptions = Readonly<
  Record<string, string | number | boolean | undefined>
>;

// Equal options give one key whatever their order. The type and length keep a value from passing for another
// option, so an invalid zone still throws instead of finding a cached formatter.
function optionsKey(options: FormatterOptions) {
  const names = Object.keys(options);
  if (names.length > 1) names.sort();
  let key = "";
  for (const name of names) {
    const value = options[name];
    if (value === undefined) continue;
    const text = String(value);
    key += `|${name}:${typeof value}:${text.length}:${text}`;
  }
  return key;
}

/**
 * Building an Intl formatter costs far more than using one. Formatters hold no state between calls, so equal
 * locales and options share one. The oldest leaves first when the cache is full.
 */
function cached<Formatter>(
  formatters: Map<string, Formatter>,
  key: string,
  create: () => Formatter,
) {
  let formatter = formatters.get(key);
  if (formatter === undefined) {
    formatter = create();
    if (formatters.size >= FORMATTER_CACHE_LIMIT)
      formatters.delete(formatters.keys().next().value!);
    formatters.set(key, formatter);
  }
  return formatter;
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string, Intl.NumberFormat>();
const listFormatters = new Map<string, Intl.ListFormat>();
const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

const defaultDateTime = { dateStyle: "medium", timeStyle: "short" } as const;
const defaultDateTimeKey = optionsKey(defaultDateTime);

function dateTimeFormatter(
  tag: string,
  options: Intl.DateTimeFormatOptions,
  timeZone: string,
) {
  const key =
    options === defaultDateTime
      ? defaultDateTimeKey
      : optionsKey(options as FormatterOptions);
  return cached(
    dateTimeFormatters,
    `${tag}|${timeZone.length}:${timeZone}${key}`,
    () => new Intl.DateTimeFormat(tag, { ...options, timeZone }),
  );
}

function numberFormatter(locale: Locale, options?: Intl.NumberFormatOptions) {
  const tag = languageTag(locale);
  return cached(
    numberFormatters,
    options ? tag + optionsKey(options as FormatterOptions) : tag,
    () => new Intl.NumberFormat(tag, options),
  );
}

function relativeTimeFormatter(locale: Locale) {
  const tag = languageTag(locale);
  return cached(
    relativeTimeFormatters,
    tag,
    () => new Intl.RelativeTimeFormat(tag, { numeric: "auto" }),
  );
}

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
  const selectedOptions = options ?? defaultDateTime;
  const timeZone = options?.timeZone ?? displayTimeZone;
  // Render nothing rather than a time in a zone that is not the user's.
  if (timeZone === null) return "";
  const tag = languageTag(locale);
  // The runtime's own zone can change while the page is open, so a formatter that follows it is not kept.
  return (
    timeZone === undefined
      ? new Intl.DateTimeFormat(tag, selectedOptions)
      : dateTimeFormatter(tag, selectedOptions, timeZone)
  ).format(date);
}

/** The name of a zone in the page language, such as "Saudi Arabia Time". */
export function formatTimeZone(timeZone: string, locale: Locale) {
  try {
    return (
      dateTimeFormatter(
        languageTag(locale),
        { timeZoneName: "shortGeneric" },
        timeZone,
      )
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
    return dateTimeFormatter(
      "sv-SE",
      {
        dateStyle: "short",
        timeStyle: "short",
      },
      timeZone,
    )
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
  return numberFormatter(locale, options).format(value);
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
  const tag = languageTag(locale);
  return cached(
    listFormatters,
    tag,
    () => new Intl.ListFormat(tag, { style: "long", type: "conjunction" }),
  ).format(values);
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
    return relativeTimeFormatter(locale).format(0, "second");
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
  return relativeTimeFormatter(locale).format(
    Math.round(seconds / divisor),
    unit,
  );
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
        numberFormatter(locale, {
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
  return numberFormatter(locale, {
    style: "unit",
    unit: units[unitIndex],
    unitDisplay: "short",
    maximumFractionDigits: unitIndex === 0 ? 0 : 1,
  }).format(value);
}

/** Keeps a name, number or code from changing the direction of the text around it. */
export const isolate = (value: string) => `\u2068${value}\u2069`;
