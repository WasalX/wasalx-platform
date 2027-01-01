import {
  can,
  isTenantRole,
  type Permission,
  type TenantRole,
} from "../../lib/tenant-permissions.ts";

/**
 * The short summary of a role beside an invitation. A role has the whole capability only with every permission in `act`;
 * otherwise it can only view when it has every permission in `see`. The answers are never written by hand.
 */
export const ROLE_CAPABILITIES = [
  { id: "answer", act: ["ticket:write"], see: ["ticket:read"] },
  { id: "botChats", act: ["bot:operate"], see: ["bot:read"] },
  { id: "resend", act: ["delivery:retry"], see: ["delivery:read"] },
  { id: "review", act: ["review:write"], see: ["review:read"] },
  {
    id: "channels",
    act: ["connection:write", "connection:disconnect", "group:write"],
    see: ["connection:read", "group:read"],
  },
  {
    id: "automation",
    act: ["bot:write", "rule:write"],
    see: ["bot:read", "rule:read"],
  },
  { id: "people", act: ["team:invite", "team:write"], see: ["team:read"] },
  { id: "settings", act: ["settings:write"], see: ["settings:read"] },
  { id: "developer", act: ["developer:write"], see: ["developer:read"] },
  {
    id: "privacy",
    act: [
      "privacy:policy:write",
      "privacy:hold:write",
      "privacy:export",
      "privacy:delete",
      "privacy:correction",
    ],
    see: ["privacy:read"],
  },
  { id: "support", act: ["support:approve"], see: ["support:read"] },
  { id: "costs", act: ["billing:export"], see: ["billing:read"] },
  { id: "billing", act: ["billing:write"], see: ["billing:read"] },
  { id: "audit", act: ["audit:export"], see: ["audit:read"] },
] as const satisfies readonly {
  id: string;
  act: readonly Permission[];
  see: readonly Permission[];
}[];

export type CapabilityLevel = "full" | "view" | "none";

export function capabilityLevel(
  role: TenantRole,
  capability: { act: readonly Permission[]; see: readonly Permission[] },
): CapabilityLevel {
  // A role this screen does not know yet promises nothing.
  if (!isTenantRole(role)) return "none";
  if (capability.act.every((permission) => can(role, permission)))
    return "full";
  return capability.see.every((permission) => can(role, permission))
    ? "view"
    : "none";
}
