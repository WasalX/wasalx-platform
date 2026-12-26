// Working hours, reply targets and personal availability. Requests go through POST /api/inbox.
export const WEEK_DAYS = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
] as const;
export type WeekDay = (typeof WEEK_DAYS)[number];

// Local wall-clock HH:MM, start before end, no overlap, at most 10 per day. "23:59" (or "24:00" when sent) is the end of the day.
export type HoursRange = [start: string, end: string];
export type HoursDay = { active: boolean; ranges: HoursRange[] };
export type HoursDays = Record<WeekDay, HoursDay>;
export type Holiday = { date: string; name: string };
export type HoursRow = {
  id: string;
  name: string;
  timezone: string;
  default: boolean;
  days: HoursDays;
  holidays: Holiday[];
  // Reply targets, triggers, schedules and WhatsApp groups that use these hours. In use or default: cannot be deleted (409).
  used_by: number;
  // False when the stored hours hold something this contract cannot show. Saving is refused.
  editable: boolean;
  version: string;
};
export type HoursList = {
  items: HoursRow[];
  next_cursor: string | null;
  timezones: string[];
  can_manage: boolean;
};
export type HoursInput = {
  name: string;
  timezone: string;
  days: HoursDays;
  holidays: Holiday[];
  // Sending true makes these the default hours. The current default cannot be sent as false.
  default?: boolean;
};

export type TargetRow = {
  id: string;
  name: string;
  hours_id: string;
  hours_name: string;
  first_reply_minutes: number | null;
  update_minutes: number | null;
  close_minutes: number | null;
  // Empty on an editable target means every team without its own target.
  team_ids: string[];
  // WhatsApp groups that name this target. In use: cannot be deleted (409).
  used_by: number;
  // False when the native rule is wider than this contract. Saving and deleting are refused.
  editable: boolean;
  version: string;
};
export type TargetList = {
  items: TargetRow[];
  next_cursor: string | null;
  can_manage: boolean;
};
// At least one of the three times is set, 1 to 525600 minutes.
export type TargetInput = Pick<
  TargetRow,
  | "name"
  | "hours_id"
  | "first_reply_minutes"
  | "update_minutes"
  | "close_minutes"
  | "team_ids"
>;

/** Who hears about a target before and after it is missed, for the whole workspace. Both are off at first. */
export type TargetAlerts = {
  // Minutes before the native escalation time, 1 to 1440. Null is off.
  warn_minutes: number | null;
  // Null is off, also when the team was deleted.
  missed_team_id: string | null;
  missed_team_name: string | null;
  version: string;
  can_manage: boolean;
};

export type Availability = { available: boolean; since: string | null };

type PageInput = { cursor?: string; limit?: number };
type Operation = { operation_id: string };
type Existing = Operation & { expected_version: string };
type HoursApplied = { state: "APPLIED"; hours_id: string };
type TargetApplied = { state: "APPLIED"; target_id: string };
export type HoursOperations = {
  HOURS_LIST: { input: PageInput; output: HoursList };
  HOURS_CREATE: { input: Operation & HoursInput; output: HoursApplied };
  HOURS_SAVE: {
    input: Existing & { hours_id: string } & HoursInput;
    output: HoursApplied;
  };
  HOURS_DELETE: {
    input: Existing & { hours_id: string };
    output: HoursApplied;
  };
  TARGET_LIST: { input: PageInput; output: TargetList };
  TARGET_CREATE: { input: Operation & TargetInput; output: TargetApplied };
  TARGET_SAVE: {
    input: Existing & { target_id: string } & TargetInput;
    output: TargetApplied;
  };
  TARGET_DELETE: {
    input: Existing & { target_id: string };
    output: TargetApplied;
  };
  TARGET_ALERTS_SHOW: { input: Record<string, never>; output: TargetAlerts };
  TARGET_ALERTS_SAVE: {
    input: Existing & Pick<TargetAlerts, "warn_minutes" | "missed_team_id">;
    output: { state: "APPLIED"; version: string };
  };
  AVAILABILITY_SHOW: { input: Record<string, never>; output: Availability };
  // A lost answer is settled by sending the same operation again.
  AVAILABILITY_SAVE: {
    input: Operation & { available: boolean };
    output: Availability & { state: "APPLIED" };
  };
};
export type HoursOperation = keyof HoursOperations;
export type HoursExecute = <Name extends HoursOperation>(
  operation: Name,
  input: HoursOperations[Name]["input"],
  signal?: AbortSignal,
) => Promise<HoursOperations[Name]["output"]>;
