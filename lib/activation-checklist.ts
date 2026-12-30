import type { IconName } from "../app/MarketingIcon";

export const activationChecklist = [
  { key: "team", icon: "people", view: "team" },
  { key: "routing", icon: "route", view: "settings" },
  { key: "hours", icon: "clock", view: "settings" },
  { key: "replies", icon: "send", view: "settings" },
  { key: "billing", icon: "money", view: "billing" },
  { key: "security", icon: "lock", view: "account" },
  { key: "privacy", icon: "shield", view: "settings" },
  { key: "developer", icon: "key", view: "settings" },
] as const satisfies ReadonlyArray<{
  key: string;
  icon: IconName;
  view: string;
}>;
