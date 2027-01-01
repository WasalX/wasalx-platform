import type { IconName } from "./MarketingIcon";
import { canAccessTenantView, type TenantViewId } from "./quick-jump-access.ts";
import { can, isTenantRole } from "../lib/tenant-permissions.ts";

/** The five places of the product. Each groups views; view ids and their links stay as they were. */
export const PLACES = [
  { id: "inbox", icon: "inbox", views: ["inbox"] },
  {
    id: "home",
    icon: "home",
    views: ["overview", "deliveries", "cases", "reports"],
  },
  { id: "channels", icon: "phone", views: ["connections", "groups"] },
  {
    id: "automation",
    icon: "bolt",
    views: ["library", "automation", "rules", "routing", "plugins"],
  },
  {
    id: "settings",
    icon: "sliders",
    views: ["settings", "team", "billing", "support", "audit", "releases"],
  },
] as const satisfies readonly {
  id: string;
  icon: IconName;
  views: readonly TenantViewId[];
}[];

export type PlaceId = (typeof PLACES)[number]["id"];

export type SettingsSectionId =
  | "general"
  | "people"
  | "roles"
  | "teams"
  | "billing"
  | "email"
  | "hours"
  | "targets"
  | "replies"
  | "tags"
  | "rating"
  | "developer"
  | "signIn"
  | "privacy"
  | "support"
  | "audit"
  | "releases";

type SettingsSection = {
  id: SettingsSectionId;
  icon: IconName;
} & (
  // On phones a bare settings address opens the list, even for General.
  | { view: "settings"; tab: SettingsTab }
  | { view: "team"; tab?: "roles" | "teams" }
  | { view: Exclude<TenantViewId, "settings" | "team">; tab?: never }
);

export const SETTINGS_GROUPS = [
  {
    id: "workspace",
    sections: [
      { id: "general", icon: "box", view: "settings", tab: "general" },
      { id: "people", icon: "user", view: "team" },
      { id: "roles", icon: "lock", view: "team", tab: "roles" },
      { id: "teams", icon: "people", view: "team", tab: "teams" },
      { id: "billing", icon: "money", view: "billing" },
      { id: "releases", icon: "bell", view: "releases" },
      { id: "developer", icon: "link", view: "settings", tab: "developer" },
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
] as const satisfies readonly {
  id: string;
  sections: readonly SettingsSection[];
}[];

const SETTINGS_SECTIONS = SETTINGS_GROUPS.flatMap(
  (group) => group.sections as readonly SettingsSection[],
);

/** Follow the same address as the Settings list, including its explicit phone tab. */
export function settingsDestination(id: SettingsSectionId) {
  const section = SETTINGS_SECTIONS.find((item) => item.id === id);
  if (!section) throw new Error(`Unknown settings section: ${id}`);
  return { view: section.view, tab: section.tab };
}

export const SETTINGS_TABS = [
  "general",
  "identity",
  "security",
  "groupHistory",
  "privacy",
  "mailboxes",
  "hours",
  "targets",
  "replies",
  "tags",
  "rating",
  "developer",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** Who may open one section of the `settings` view (fail-closed). */
export function canAccessSettingsTab(
  tab: string,
  role: unknown,
  isPrivateDemo: boolean,
): tab is SettingsTab {
  if (!canAccessTenantView("settings", role, isPrivateDemo)) return false;
  if (!isTenantRole(role)) return false;
  switch (tab) {
    case "general":
    case "identity":
    case "security":
    case "groupHistory":
      return !isPrivateDemo;
    // These are read from the inbox service, which refuses roles without case access.
    case "hours":
    case "targets":
    case "replies":
    case "tags":
    case "rating":
      return !isPrivateDemo && can(role, "ticket:read");
    case "privacy":
      return can(role, "privacy:read");
    case "developer":
      return !isPrivateDemo && can(role, "developer:read");
    case "mailboxes":
      return !isPrivateDemo && can(role, "settings:write");
    default:
      return false;
  }
}

/** Agents work in the Inbox and Home; what else they may read opens by link only. */
export function visiblePlaces(role: unknown, isPrivateDemo: boolean) {
  return PLACES.map((place) => ({
    ...place,
    views: (place.views as readonly TenantViewId[]).filter(
      (view) =>
        canAccessTenantView(view, role, isPrivateDemo) &&
        (role !== "agent" || view === "inbox" || view === "overview"),
    ),
  })).filter((place) => place.views.length > 0);
}

export function placeOf(view: string): PlaceId {
  return (
    PLACES.find((place) => (place.views as readonly string[]).includes(view))
      ?.id ?? "home"
  );
}

/** The view that opens when the address names none. */
export function landingView(role: unknown, isPrivateDemo: boolean) {
  return role === "agent" && canAccessTenantView("inbox", role, isPrivateDemo)
    ? "inbox"
    : "overview";
}

function canAccessSettingsSection(
  section: SettingsSection,
  role: unknown,
  isPrivateDemo: boolean,
) {
  if (section.view === "settings")
    return canAccessSettingsTab(section.tab, role, isPrivateDemo);
  if (!canAccessTenantView(section.view, role, isPrivateDemo)) return false;
  return (
    section.id !== "teams" || (isTenantRole(role) && can(role, "team:write"))
  );
}

export function visibleSettingsGroups(role: unknown, isPrivateDemo: boolean) {
  return SETTINGS_GROUPS.map((group) => ({
    id: group.id,
    sections: (group.sections as readonly SettingsSection[]).filter((section) =>
      canAccessSettingsSection(section, role, isPrivateDemo),
    ),
  })).filter((group) => group.sections.length > 0);
}

/** The section a view and its `tab` belong to; older links keep working inside their new section. */
export function settingsSectionOf(
  view: string,
  tab: string | null,
  role: unknown,
  isPrivateDemo: boolean,
): SettingsSectionId {
  if (view === "team" && tab === "roles") return "roles";
  if (view === "team")
    return tab === "teams" && isTenantRole(role) && can(role, "team:write")
      ? "teams"
      : "people";
  if (view === "billing" || view === "support" || view === "audit" || view === "releases")
    return view;
  if (isPrivateDemo) return "privacy";
  if (!tab || !canAccessSettingsTab(tab, role, isPrivateDemo)) return "general";
  if (tab === "identity") return "signIn";
  if (tab === "groupHistory") return "privacy";
  return (
    SETTINGS_SECTIONS.find(
      (section) => section.view === "settings" && section.tab === tab,
    )?.id ?? "general"
  );
}
