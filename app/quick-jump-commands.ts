import { can, isTenantRole } from "../lib/tenant-permissions.ts";
import { TENANT_VIEW_TITLES } from "../lib/tenant-view-titles.ts";
import { canAccessTenantView, type TenantViewId } from "./quick-jump-access.ts";

export {
  canAccessTenantView,
  hasOpenModalDialog,
  isEditableShortcutTarget,
  type TenantViewId,
} from "./quick-jump-access.ts";

export type QuickJumpIconName =
  | "group"
  | "chat"
  | "link"
  | "groups"
  | "filter"
  | "bot"
  | "plugin"
  | "route"
  | "ticket"
  | "send"
  | "person"
  | "support"
  | "clock"
  | "settings"
  | "alert";

export type QuickJumpNavigationEntry = readonly [
  id: string,
  labelKey: string,
  icon: QuickJumpIconName,
];

export type QuickJumpWorkspaceOption = {
  id: string;
  name: string;
  role: string;
  current: boolean;
};

export type QuickJumpCommandGroup =
  | "views"
  | "sections"
  | "triage"
  | "workspaces";

export const SETTINGS_QUICK_JUMP_TABS = [
  "general",
  "identity",
  "security",
  "groupHistory",
  "privacy",
  "mailboxes",
] as const;

export type SettingsQuickJumpTab = (typeof SETTINGS_QUICK_JUMP_TABS)[number];

export type QuickJumpCommand =
  | {
      id: string;
      group: "views";
      viewId: TenantViewId;
      label: string;
      description: string;
      keywords: readonly string[];
      icon: QuickJumpIconName;
      current: boolean;
      isolatedLabel?: false;
      action: { type: "navigate"; view: TenantViewId };
    }
  | {
      id: string;
      group: "sections";
      viewId: "settings";
      tab: SettingsQuickJumpTab;
      label: string;
      description: string;
      keywords: readonly string[];
      icon: QuickJumpIconName;
      isolatedLabel?: false;
      action: {
        type: "navigate";
        view: "settings";
        target: { tab: SettingsQuickJumpTab };
      };
    }
  | {
      id: string;
      group: "triage";
      label: string;
      description: string;
      keywords: readonly string[];
      icon: QuickJumpIconName;
      badgeCount?: number;
      isolatedLabel?: false;
      action: {
        type: "navigate";
        view: "deliveries";
        target: { workspace?: "review" };
      };
    }
  | {
      id: string;
      group: "workspaces";
      workspaceId: string;
      label: string;
      description: string;
      keywords: readonly string[];
      icon: "group";
      current: false;
      isolatedLabel: true;
      action: { type: "switch_workspace"; tenantId: string };
    };

export type QuickJumpTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export type BuildQuickJumpCommandsInput = {
  role: unknown;
  isPrivateDemo: boolean;
  currentView: string;
  navigation: ReadonlyArray<QuickJumpNavigationEntry>;
  workspaces?: ReadonlyArray<QuickJumpWorkspaceOption>;
  canSwitchWorkspace?: boolean;
  attentionDeliveryCount?: number;
  openReviewCount?: number;
  t: QuickJumpTranslator;
};

export function canAccessReviewQueue(
  role: unknown,
  isPrivateDemo: boolean,
): boolean {
  if (!isTenantRole(role) || isPrivateDemo) return false;
  return can(role, "review:read") && can(role, "delivery:read");
}

export function canAccessSettingsTab(
  tab: string,
  role: unknown,
  isPrivateDemo: boolean,
): tab is SettingsQuickJumpTab {
  if (!canAccessTenantView("settings", role, isPrivateDemo)) return false;
  if (!isTenantRole(role)) return false;
  switch (tab) {
    case "general":
    case "identity":
    case "security":
    case "groupHistory":
      return !isPrivateDemo;
    case "privacy":
      return can(role, "privacy:read");
    case "mailboxes":
      return !isPrivateDemo && can(role, "settings:write");
    default:
      return false;
  }
}

const SETTINGS_SECTION_SPECS: ReadonlyArray<
  readonly [
    tab: SettingsQuickJumpTab,
    labelKey: string,
    descriptionKey: string,
    headingKey?: string,
  ]
> = [
  [
    "general",
    "tenant.settings.sections.general",
    "tenant.settings.description.general",
    "tenant.settings.heading.general",
  ],
  [
    "identity",
    "tenant.settings.sections.identity",
    "tenant.settings.description.identity",
    "tenant.settings.heading.identity",
  ],
  [
    "security",
    "tenant.settings.sections.security",
    "tenant.settings.description.security",
    "tenant.settings.heading.security",
  ],
  [
    "groupHistory",
    "tenant.settings.sections.groupHistory",
    "tenant.settings.groupHistory.body",
    "tenant.settings.groupHistory.title",
  ],
  ["privacy", "tenant.settings.sections.privacy", "tenant.privacy.policy.body"],
  ["mailboxes", "tenant.settings.sections.mailboxes", "mailboxes.body"],
];

export function buildQuickJumpCommands({
  role,
  isPrivateDemo,
  currentView,
  navigation,
  workspaces = [],
  canSwitchWorkspace = true,
  attentionDeliveryCount = 0,
  openReviewCount = 0,
  t,
}: BuildQuickJumpCommandsInput): QuickJumpCommand[] {
  if (!isTenantRole(role)) return [];

  const commands: QuickJumpCommand[] = [];
  const seenViews = new Set<string>();

  for (const [id, labelKey, icon] of navigation) {
    if (seenViews.has(id) || !canAccessTenantView(id, role, isPrivateDemo)) {
      continue;
    }
    seenViews.add(id);
    const titlePair = TENANT_VIEW_TITLES[id];
    const label = t(labelKey);
    const description = titlePair ? t(titlePair[1]) : "";
    const titleText = titlePair ? t(titlePair[0]) : label;
    const keywords =
      titleText !== label
        ? [label, titleText, description]
        : [label, description];
    commands.push({
      id: `view:${id}`,
      group: "views",
      viewId: id,
      label,
      description,
      keywords,
      icon,
      current: id === currentView,
      action: { type: "navigate", view: id },
    });
  }

  if (seenViews.has("settings")) {
    const settingsLabel = t("tenant.navigation.settings");
    for (const [
      tab,
      labelKey,
      descriptionKey,
      headingKey,
    ] of SETTINGS_SECTION_SPECS) {
      if (!canAccessSettingsTab(tab, role, isPrivateDemo)) continue;
      const label = t(labelKey);
      const description = t(descriptionKey);
      const heading = headingKey ? t(headingKey) : "";
      const keywords =
        heading && heading !== label
          ? [settingsLabel, label, heading, description]
          : [settingsLabel, label, description];
      commands.push({
        id: `settings:${tab}`,
        group: "sections",
        viewId: "settings",
        tab,
        label,
        description,
        keywords,
        icon: "settings",
        action: { type: "navigate", view: "settings", target: { tab } },
      });
    }
  }

  if (canAccessTenantView("deliveries", role, isPrivateDemo)) {
    const safeAttention =
      Number.isFinite(attentionDeliveryCount) && attentionDeliveryCount > 0
        ? Math.floor(attentionDeliveryCount)
        : 0;
    if (safeAttention > 0) {
      const label = t("tenant.quickJump.triage.attentionDeliveries");
      const description = t(
        "tenant.quickJump.triage.attentionDeliveriesDescription",
      );
      commands.push({
        id: "triage:deliveries-attention",
        group: "triage",
        label,
        description,
        keywords: [label, description, t("tenant.navigation.deliveries")],
        icon: "alert",
        badgeCount: safeAttention,
        action: { type: "navigate", view: "deliveries", target: {} },
      });
    }
  }

  if (canAccessReviewQueue(role, isPrivateDemo)) {
    const safeReviewCount =
      Number.isFinite(openReviewCount) && openReviewCount > 0
        ? Math.floor(openReviewCount)
        : undefined;
    const label = t("tenant.quickJump.triage.reviewQueue");
    const description = t("tenant.quickJump.triage.reviewQueueDescription");
    commands.push({
      id: "triage:review-queue",
      group: "triage",
      label,
      description,
      keywords: [
        label,
        description,
        t("tenant.navigation.reviews"),
        t("tenant.navigation.deliveries"),
      ],
      icon: "alert",
      badgeCount: safeReviewCount,
      action: {
        type: "navigate",
        view: "deliveries",
        target: { workspace: "review" },
      },
    });
  }

  if (canSwitchWorkspace) {
    const seenWorkspaces = new Set<string>();
    const switchDescription = t("tenant.quickJump.switchWorkspaceDescription");
    const switchKeyword = t("tenant.workspace.switch");
    for (const workspace of workspaces) {
      if (
        !workspace ||
        workspace.current ||
        typeof workspace.id !== "string" ||
        !workspace.id.trim() ||
        typeof workspace.name !== "string" ||
        !workspace.name.trim() ||
        !isTenantRole(workspace.role) ||
        seenWorkspaces.has(workspace.id)
      ) {
        continue;
      }
      seenWorkspaces.add(workspace.id);
      commands.push({
        id: `workspace:${workspace.id}`,
        group: "workspaces",
        workspaceId: workspace.id,
        label: workspace.name,
        description: switchDescription,
        keywords: [workspace.name, switchDescription, switchKeyword],
        icon: "group",
        current: false,
        isolatedLabel: true,
        action: { type: "switch_workspace", tenantId: workspace.id },
      });
    }
  }

  return commands;
}

export function normalizeQuickJumpText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/gu, "")
    .replace(/[أإآ]/gu, "ا")
    .toLocaleLowerCase()
    .trim();
}

export function filterQuickJumpCommands(
  commands: ReadonlyArray<QuickJumpCommand>,
  query: string,
): QuickJumpCommand[] {
  const normalized = normalizeQuickJumpText(query);
  if (!normalized) return [...commands];
  const tokens = normalized.split(/\s+/u).filter(Boolean);
  if (!tokens.length) return [...commands];
  return commands.filter((command) => {
    const haystack = normalizeQuickJumpText(
      [command.label, command.description, ...command.keywords].join(" "),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}
