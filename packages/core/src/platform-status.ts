export type StatusLocale = "en" | "ar";
export type LocalizedStatusText = Record<StatusLocale, string>;

export type StatusComponent = {
  id: string;
  key: string;
  version: number;
  name: LocalizedStatusText;
  description: LocalizedStatusText;
  state: "OPERATIONAL" | "DEGRADED" | "OUTAGE" | "MAINTENANCE";
  position: number;
  updatedAt: string;
};

export type StatusIncident = {
  id: string;
  version: number;
  componentKey: string | null;
  state: "INVESTIGATING" | "IDENTIFIED" | "MONITORING" | "RESOLVED";
  title: LocalizedStatusText;
  body: LocalizedStatusText;
  startedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
};

export type MaintenanceWindow = {
  id: string;
  version: number;
  title: LocalizedStatusText;
  body: LocalizedStatusText;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  updatedAt: string;
};

export type StatusNotice = {
  id: string;
  version: number;
  scope: "GLOBAL" | "TENANT";
  tenantId: string | null;
  title: LocalizedStatusText;
  body: LocalizedStatusText;
  startsAt: string;
  endsAt: string | null;
  autoClearAt: string | null;
  acknowledgementRequired: boolean;
  acknowledgedAt: string | null;
};

export type PublicStatus = {
  components: StatusComponent[];
  incidents: StatusIncident[];
  maintenance: MaintenanceWindow[];
  notices: StatusNotice[];
};

/** Validates the public status contract and fails closed on malformed upstream data. */
export function parsePublicStatus(value: unknown): PublicStatus {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Status response is invalid");
  const row = value as Record<string, unknown>;
  const arrays = ["components", "incidents", "maintenance", "notices"] as const;
  if (arrays.some((key) => !Array.isArray(row[key])))
    throw new Error("Status response is invalid");
  return row as PublicStatus;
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
