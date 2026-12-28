export type CalendarWeekday =
  "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export type BusinessCalendar = {
  timeZone: string;
  workingHours: Partial<
    Record<CalendarWeekday, ReadonlyArray<readonly [string, string]>>
  >;
  holidays: ReadonlySet<string>;
};

const MAX_FORMATTER_CACHE_SIZE = 256;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function businessHoursFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) {
    formatterCache.delete(timeZone);
    formatterCache.set(timeZone, cached);
    return cached;
  }
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = formatterCache.keys().next().value;
    if (oldest !== undefined) formatterCache.delete(oldest);
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** Windows use local HH:mm, with an inclusive start and exclusive end. */
export function isWithinBusinessHours(
  calendar: BusinessCalendar,
  instant: Date,
): boolean {
  const parts = businessHoursFormatter(calendar.timeZone).formatToParts(
    instant,
  );
  let weekday = "";
  let year = "";
  let month = "";
  let day = "";
  let hour = "";
  let minute = "";
  for (const part of parts) {
    if (part.type === "weekday") weekday = part.value;
    else if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = part.value;
    else if (part.type === "minute") minute = part.value;
  }
  if (calendar.holidays.has(`${year}-${month}-${day}`)) return false;
  const time = `${hour}:${minute}`;
  const localDay = weekday.toLowerCase() as CalendarWeekday;
  const windows = calendar.workingHours[localDay] ?? [];
  return windows.some(([start, end]) => start <= time && time < end);
}
