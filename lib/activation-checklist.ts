import type { IconName } from "../app/MarketingIcon";
import { settingsDestination } from "../app/places.ts";
import type { TenantViewId } from "../app/quick-jump-access.ts";

export const activationChecklist = [
  { key: "team", icon: "people", ...settingsDestination("people") },
  { key: "routing", icon: "route", view: "routing", tab: undefined },
  { key: "hours", icon: "clock", ...settingsDestination("hours") },
  { key: "replies", icon: "send", ...settingsDestination("replies") },
  { key: "billing", icon: "money", ...settingsDestination("billing") },
  { key: "security", icon: "lock", ...settingsDestination("signIn") },
  { key: "privacy", icon: "shield", ...settingsDestination("privacy") },
  { key: "developer", icon: "key", ...settingsDestination("developer") },
] as const satisfies ReadonlyArray<{
  key: string;
  icon: IconName;
  view: TenantViewId;
  tab: ReturnType<typeof settingsDestination>["tab"];
}>;
