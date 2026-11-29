export type CalendarWeekday =
  "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export type BusinessCalendar = {
  timeZone: string;
  workingHours: Partial<
    Record<CalendarWeekday, ReadonlyArray<readonly [string, string]>>
  >;
  holidays: ReadonlySet<string>;
};

/** Windows use local HH:mm, with an inclusive start and exclusive end. */
export function isWithinBusinessHours(
  calendar: BusinessCalendar,
  instant: Date,
): boolean {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: calendar.timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const { weekday, year, month, day, hour, minute } = Object.fromEntries(
    local.map(({ type, value }) => [type, value]),
  );
  if (calendar.holidays.has(`${year}-${month}-${day}`)) return false;
  const time = `${hour}:${minute}`;
  const localDay = weekday?.toLowerCase() as CalendarWeekday;
  const windows = calendar.workingHours[localDay] ?? [];
  return windows.some(([start, end]) => start <= time && time < end);
}
