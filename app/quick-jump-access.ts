import { can, isTenantRole } from "../lib/tenant-permissions.ts";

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
  | "billing"
  | "support"
  | "audit"
  | "settings"
  | "reports"
  | "library"
  | "releases";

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
    case "library":
    case "automation":
    case "plugins":
    case "routing":
      return can(role, "bot:read");
    case "cases":
      return !isPrivateDemo && can(role, "case:read");
    case "reports":
      return !isPrivateDemo && can(role, "team:read") && can(role, "ticket:read");
    case "deliveries":
      return can(role, "delivery:read");
    case "team":
      return !isPrivateDemo && can(role, "team:read");
    case "billing":
      return !isPrivateDemo && can(role, "billing:read");
    case "support":
      return !isPrivateDemo && can(role, "support:read");
    case "audit":
      return can(role, "audit:read");
    case "settings":
      return can(role, "settings:read");
    case "releases":
      return !isPrivateDemo && can(role, "release:read");
    default:
      return false;
  }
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
  return Boolean(
    typeof element.closest === "function" && element.closest(EDITABLE_SELECTOR),
  );
}

export function hasOpenModalDialog(doc?: Document | null): boolean {
  if (!doc || typeof doc.querySelector !== "function") return false;
  return Boolean(doc.querySelector('dialog[open], [aria-modal="true"]'));
}
