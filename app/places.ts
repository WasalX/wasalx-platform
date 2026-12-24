import type { IconName } from "./MarketingIcon";
import type { TenantViewId } from "./quick-jump-access.ts";

/** The five places of the product. Each groups views; view ids and their links stay as they were. */
export const PLACES = [
  { id: "inbox", icon: "inbox", views: ["inbox"] },
  { id: "home", icon: "home", views: ["overview", "deliveries", "cases", "reports"] },
  { id: "channels", icon: "phone", views: ["connections", "groups"] },
  { id: "automation", icon: "bolt", views: ["library", "automation", "rules", "routing", "plugins"] },
  { id: "settings", icon: "sliders", views: ["settings", "team", "support", "audit"] },
] as const satisfies readonly {
  id: string;
  icon: IconName;
  views: readonly TenantViewId[];
}[];

export type PlaceId = (typeof PLACES)[number]["id"];

export type SettingsSectionId =
  | "general"
  | "people"
  | "teams"
  | "email"
  | "hours"
  | "targets"
  | "replies"
  | "tags"
  | "rating"
  | "signIn"
  | "privacy"
  | "support"
  | "audit";

type SettingsSection = {
  id: SettingsSectionId;
  icon: IconName;
  view: TenantViewId;
  /** The `tab` in the address; the first tab of a view has none. */
  tab?: string;
};

export const SETTINGS_GROUPS = [
  {
    id: "workspace",
    sections: [
      { id: "general", icon: "box", view: "settings" },
      { id: "people", icon: "user", view: "team" },
      { id: "teams", icon: "people", view: "team", tab: "teams" },
    ],
  },
  {
    id: "conversations",
    sections: [
      { id: "email", icon: "email", view: "settings", tab: "mailboxes" },
      { id: "hours", icon: "clock", view: "settings", tab: "hours" },
      { id: "targets", icon: "star", view: "settings", tab: "targets" },
      { id: "replies", icon: "message", view: "settings", tab: "replies" },
      { id: "tags", icon: "tag", view: "settings", tab: "tags" },
      { id: "rating", icon: "heart", view: "settings", tab: "rating" },
    ],
  },
  {
    id: "security",
    sections: [
      { id: "signIn", icon: "key", view: "settings", tab: "security" },
      { id: "privacy", icon: "shield", view: "settings", tab: "privacy" },
      { id: "support", icon: "support", view: "support" },
      { id: "audit", icon: "list", view: "audit" },
    ],
  },
] as const satisfies readonly { id: string; sections: readonly SettingsSection[] }[];
