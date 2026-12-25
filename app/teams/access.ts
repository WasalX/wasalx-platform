import type { SetupScreenProps } from "../settings/workspace-executor";

export type Access = "full" | "read" | "create" | "change" | "overview";
export type Team = {
  id: string;
  name: string;
  note: string;
  active: boolean;
  version: string;
};
export type TeamMember = {
  id: string;
  name: string;
  email: string;
  version: string;
  direct_access: Access[];
  effective_access: Access[];
  editable: boolean;
};
export type TeamDetail = Team & {
  can_manage: boolean;
  can_grant: boolean;
  members_next_cursor: string | null;
  members: TeamMember[];
};
export type Execute = SetupScreenProps["execute"];

export const EXACT_ACCESS = ["read", "create", "change", "overview"] as const;
export type SimpleAccess = "read" | "reply" | "full";

/** Access the person keeps through a role, whatever is chosen here. */
export function inheritedAccess(member: TeamMember): Access[] {
  if (member.direct_access.includes("full")) return [];
  return member.effective_access.filter(
    (access) => !member.direct_access.includes(access),
  );
}

export function hasAccess(value: readonly Access[], access: Access) {
  return value.includes("full") || value.includes(access);
}

export function hasSimpleAccess(
  value: readonly Access[],
  choice: SimpleAccess,
) {
  return hasAccess(value, choice === "reply" ? "change" : choice);
}

/** Reading includes seeing conversations in lists; replying includes starting and changing them. */
export function setSimpleAccess(
  value: readonly Access[],
  choice: SimpleAccess,
  on: boolean,
): Access[] {
  if (choice === "full") return on ? ["full"] : [...EXACT_ACCESS];
  if (choice === "read") {
    if (!on) return [];
    return hasAccess(value, "read")
      ? [...value]
      : EXACT_ACCESS.filter(
          (access) =>
            access === "read" ||
            access === "overview" ||
            hasAccess(value, access),
        );
  }
  if (on) return value.includes("full") ? ["full"] : [...EXACT_ACCESS];
  return EXACT_ACCESS.filter(
    (access) =>
      access !== "create" && access !== "change" && hasAccess(value, access),
  );
}

export function sameAccess(left: readonly Access[], right: readonly Access[]) {
  return (
    left.length === right.length &&
    left.every((access) => right.includes(access))
  );
}
