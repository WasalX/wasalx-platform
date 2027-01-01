import { z } from "zod";

export type StatusLocale = "en" | "ar";
export type LocalizedStatusText = Record<StatusLocale, string>;

/** Worst first, including partial checks where a known problem takes precedence. */
export const serviceStates = [
  "outage",
  "degraded",
  "unknown",
  "operational",
] as const;
export type ServiceState = (typeof serviceStates)[number];
export function serviceState(value: unknown): ServiceState {
  return serviceStates.find((item) => value === item) ?? "unknown";
}
export function messagingState(value: unknown) {
  return value === "unused" ? ("unused" as const) : serviceState(value);
}

const instant = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const componentKey = z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/u);
function localized(limit: number) {
  const text = z
    .string()
    .refine(
      (value) =>
        value.trim().length > 0 &&
        !/\p{Cc}/u.test(value) &&
        Array.from(value).length <= limit,
    );
  return z.object({ en: text, ar: text });
}

const record = { id: z.guid(), version: z.int().positive() };
const update = { ...record, title: localized(160), body: localized(2000) };
const component = z.object({
  ...record,
  key: componentKey,
  name: localized(120),
  description: localized(400),
  state: z.enum(["OPERATIONAL", "DEGRADED", "OUTAGE", "MAINTENANCE"]),
  position: z.int().min(0).max(999),
  updatedAt: instant,
});
const incident = z
  .object({
    ...update,
    componentKey: componentKey.nullable(),
    state: z.enum(["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"]),
    startedAt: instant,
    resolvedAt: instant.nullable(),
    updatedAt: instant,
  })
  .refine(
    (row) =>
      (row.state === "RESOLVED") === (row.resolvedAt !== null) &&
      (row.resolvedAt === null ||
        Date.parse(row.resolvedAt) >= Date.parse(row.startedAt)),
  );
const maintenance = z
  .object({
    ...update,
    startsAt: instant,
    endsAt: instant,
    timeZone: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/u)
      .refine((timeZone) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone });
          return true;
        } catch {
          return false;
        }
      }),
    updatedAt: instant,
  })
  .refine((row) => Date.parse(row.endsAt) > Date.parse(row.startsAt));
const notice = z.object({
  ...update,
  scope: z.enum(["GLOBAL", "TENANT"]),
  tenantId: z.guid().nullable(),
  startsAt: instant,
  endsAt: instant.nullable(),
  autoClearAt: instant.nullable(),
  acknowledgementRequired: z.boolean(),
  acknowledgedAt: instant.nullable(),
});

// Construct new objects at every level. Never pass through extra database or operator fields.
const overview = z.object({
  components: z.array(component),
  incidents: z.array(incident),
  maintenance: z.array(maintenance),
  notices: z.array(
    notice
      .extend({
        scope: z.literal("GLOBAL"),
        tenantId: z.null(),
        acknowledgedAt: z.null(),
      })
      .refine(
        (row) =>
          (row.endsAt === null ||
            Date.parse(row.endsAt) > Date.parse(row.startsAt)) &&
          (row.autoClearAt === null ||
            Date.parse(row.autoClearAt) >= Date.parse(row.startsAt)),
      ),
  ),
});

export type StatusComponent = z.infer<typeof component>;
export type StatusIncident = z.infer<typeof incident>;
export type MaintenanceWindow = z.infer<typeof maintenance>;
export type StatusNotice = z.infer<typeof notice>;
export type PublicStatus = z.infer<typeof overview>;

export function parsePublicStatus(value: unknown): PublicStatus {
  const result = overview.safeParse(value);
  if (!result.success) throw new Error("Status response is invalid");
  return result.data;
}

export function publicStatusAt(status: PublicStatus, now: Date): PublicStatus {
  const time = now.getTime();
  return {
    components: status.components,
    incidents: status.incidents.filter(
      (row) => row.state !== "RESOLVED" && Date.parse(row.startedAt) <= time,
    ),
    // Upcoming maintenance is public, but only a running window affects health.
    maintenance: status.maintenance.filter(
      (row) => time < Date.parse(row.endsAt),
    ),
    notices: status.notices.filter((row) => isStatusNoticeActive(row, now)),
  };
}

export function isStatusNoticeActive(
  notice: Pick<StatusNotice, "startsAt" | "endsAt" | "autoClearAt">,
  now: Date,
): boolean {
  const instant = now.getTime();
  const starts = Date.parse(notice.startsAt);
  const ends = notice.endsAt
    ? Date.parse(notice.endsAt)
    : Number.POSITIVE_INFINITY;
  const clear = notice.autoClearAt
    ? Date.parse(notice.autoClearAt)
    : Number.POSITIVE_INFINITY;
  return (
    Number.isFinite(starts) &&
    starts <= instant &&
    instant < Math.min(ends, clear)
  );
}
