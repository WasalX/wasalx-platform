import { can, isTenantRole } from "../lib/tenant-permissions.ts";
import { TENANT_VIEW_TITLES } from "../lib/tenant-view-titles.ts";

export type TenantViewId =
  | "overview"
  | "inbox"
  | "connections"
  | "groups"
  | "rules"
  | "automation"
  | "plugins"
  | "routing"
  | "cases"
  | "deliveries"
  | "team"
  | "support"
  | "audit"
  | "settings";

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
  | "alert"
  | "arrow";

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

export type QuickJumpCommandGroup = "views" | "triage" | "workspaces";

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
      icon: "arrow";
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

/** Single source of truth for tenant view access (fail-closed). */
export function canAccessTenantView(
  viewId: string,
  role: unknown,
  isPrivateDemo: boolean,
): viewId is TenantViewId {
  if (!isTenantRole(role)) return false;
  switch (viewId) {
    case "overview":
      return true;
    case "inbox":
      return !isPrivateDemo && can(role, "ticket:read");
    case "connections":
      return can(role, "connection:read");
    case "groups":
      return can(role, "group:read");
    case "rules":
      return can(role, "rule:read");
    case "automation":
    case "plugins":
    case "routing":
      return can(role, "bot:read");
    case "cases":
      return !isPrivateDemo && can(role, "case:read");
    case "deliveries":
      return can(role, "delivery:read");
    case "team":
      return !isPrivateDemo && can(role, "team:read");
    case "support":
      return !isPrivateDemo && can(role, "support:read");
    case "audit":
      return can(role, "audit:read");
    case "settings":
      return can(role, "settings:read");
    default:
      return false;
  }
}

export function canAccessReviewQueue(
  role: unknown,
  isPrivateDemo: boolean,
): boolean {
  if (!isTenantRole(role) || isPrivateDemo) return false;
  return can(role, "review:read") && can(role, "delivery:read");
}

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
        icon: "arrow",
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

const EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="searchbox"]',
].join(",");

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (element.isContentEditable === true) return true;
  const tagName =
    typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true;
  }
  const contentEditable = element.getAttribute?.("contenteditable");
  if (
    contentEditable === "" ||
    contentEditable === "true" ||
    contentEditable === "plaintext-only"
  ) {
    return true;
  }
  const role = element.getAttribute?.("role")?.toLowerCase();
  if (role === "textbox" || role === "combobox" || role === "searchbox") {
    return true;
  }
  if (typeof element.closest !== "function") return false;
  return Boolean(element.closest(EDITABLE_SELECTOR));
}

export function hasOpenModalDialog(doc?: Document | null): boolean {
  if (!doc || typeof doc.querySelector !== "function") return false;
  return Boolean(doc.querySelector('dialog[open], [aria-modal="true"]'));
}
