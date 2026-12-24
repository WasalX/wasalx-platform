import { can, type TenantRole } from "./rbac.js";

/** Workspace setup lists. Every member with conversation access can read them; can_manage says who may change them. */
export const SETUP_LISTS = ["TAG_LIST", "FIELD_LIST", "SAVED_REPLY_LIST", "HOURS_LIST", "TARGET_LIST"] as const;
/** Workspace setup changes. They need settings:write and recent strong authentication; SETUP_RECEIPT recovers their outcome. */
export const SETUP_WRITES = [
  "TAG_CREATE", "TAG_SAVE", "TAG_DELETE",
  "FIELD_CREATE", "FIELD_SAVE", "FIELD_DELETE",
  "SAVED_REPLY_CREATE", "SAVED_REPLY_SAVE", "SAVED_REPLY_DELETE",
  "HOURS_CREATE", "HOURS_SAVE", "HOURS_DELETE",
  "TARGET_CREATE", "TARGET_SAVE", "TARGET_DELETE",
  "RATING_SAVE",
] as const;

const managed = new Set<string>([...SETUP_LISTS, "RATING_SHOW"]);
const writes = new Set<string>(SETUP_WRITES);

export function changesWorkspaceSetup({ operation, input }: { operation: string; input: Record<string, unknown> }) {
  return writes.has(operation) || operation === "SETUP_RECEIPT" && input.cancel_if_missing === true;
}

/** The native account may hold a wider permission than the portal role, so both must agree. */
export function limitSetupManagement(operation: string, result: unknown, role: TenantRole) {
  return managed.has(operation) && result && typeof result === "object"
    ? { ...result, can_manage: (result as { can_manage?: unknown }).can_manage === true && can(role, "settings:write") }
    : result;
}
