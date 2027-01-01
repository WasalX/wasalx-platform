/** What a platform operator may do. The control API enforces these; the console only reads them. */
export const platformPermissions = [
  "platform:read",
  "operators:manage",
  "workspaces:manage",
  "workspaces:close",
  "sending:control",
  "capacity:manage",
  "support:request",
  "support:manage",
  "costs:manage",
  "reviews:manage",
  "settings:manage",
] as const;

export type PlatformPermission = (typeof platformPermissions)[number];

export const platformRoles = [
  "platform_owner",
  "workspace_manager",
  "support",
  "finance",
  "reviewer",
  "viewer",
] as const;

export type PlatformRole = (typeof platformRoles)[number];

const rolePermissions: Record<PlatformRole, readonly PlatformPermission[]> = {
  platform_owner: platformPermissions,
  workspace_manager: [
    "platform:read",
    "workspaces:manage",
    "sending:control",
    "capacity:manage",
  ],
  support: ["platform:read", "support:request"],
  finance: ["platform:read", "costs:manage"],
  reviewer: ["platform:read", "reviews:manage"],
  viewer: ["platform:read"],
};

export function isPlatformRole(value: unknown): value is PlatformRole {
  return typeof value === "string" && Object.hasOwn(rolePermissions, value);
}

/** An operator may hold several roles. No role, or an unknown one, grants nothing. */
export function permissionsForPlatformRoles(
  roles: readonly string[],
): PlatformPermission[] {
  const granted = new Set(
    roles.filter(isPlatformRole).flatMap((role) => rolePermissions[role]),
  );
  return platformPermissions.filter((permission) => granted.has(permission));
}
