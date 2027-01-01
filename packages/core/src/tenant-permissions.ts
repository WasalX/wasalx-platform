export const tenantRoles = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
] as const;

export type TenantRole = (typeof tenantRoles)[number];

export const tenantPermissions = [
  "connection:read", "connection:write", "connection:disconnect",
  "group:read", "group:write",
  "rule:read", "rule:write",
  "bot:read", "bot:write", "bot:operate",
  "case:read", "case:detach", "ticket:read", "ticket:write",
  "delivery:read", "delivery:content:read", "delivery:retry",
  "review:read", "review:write",
  "audit:read", "audit:export",
  "billing:read", "billing:export", "billing:write",
  "settings:read", "settings:write",
  "team:read", "team:invite", "team:write",
  "privacy:read", "privacy:policy:write", "privacy:hold:write", "privacy:export", "privacy:delete", "privacy:correction",
  "support:read", "support:approve",
  "notification:own", "account:own", "release:read", "developer:read", "developer:write",
] as const;

export type Permission = (typeof tenantPermissions)[number];

export const customRolePermissions = [
  "team:read", "team:write", "team:invite", "settings:read", "settings:write",
] as const satisfies readonly Permission[];

export const authorizationScopes = ["TENANT", "TEAM", "MAILBOX"] as const;
export type AuthorizationScope = (typeof authorizationScopes)[number];
export type ScopeTarget = { kind: AuthorizationScope; id: string | null };
export type ScopeCapability = {
  scope: AuthorizationScope;
  scopeId: string | null;
  permissions: readonly Permission[];
};
export type ScopedPrincipal = {
  role: TenantRole;
  userId?: string;
  scopedCapabilities?: readonly ScopeCapability[];
};

const rolePermissions: Record<TenantRole, ReadonlySet<Permission>> = {
  tenant_owner: new Set(tenantPermissions),
  tenant_admin: new Set([
    "connection:read", "connection:write", "connection:disconnect", "group:read", "group:write",
    "rule:read", "rule:write", "bot:read", "bot:write", "bot:operate", "case:read", "case:detach",
    "delivery:read", "delivery:content:read", "delivery:retry", "review:read", "review:write",
    "audit:read", "audit:export", "billing:read", "billing:export", "settings:read", "team:read", "team:invite", "team:write",
    "privacy:read", "privacy:export", "privacy:correction", "support:read",
    "ticket:read", "ticket:write", "notification:own", "account:own", "release:read", "developer:read", "developer:write",
  ]),
  supervisor: new Set([
    "connection:read", "group:read", "rule:read", "bot:read", "bot:operate", "case:read",
    "case:detach", "delivery:read", "delivery:content:read", "delivery:retry", "review:read",
    "review:write", "audit:read", "settings:read", "team:read",
    "ticket:read", "ticket:write", "notification:own", "account:own", "release:read",
  ]),
  agent: new Set([
    "connection:read", "group:read", "rule:read", "bot:read", "bot:operate", "delivery:read",
    "delivery:content:read",
    "ticket:read", "ticket:write", "notification:own", "account:own", "release:read",
  ]),
  auditor: new Set([
    "connection:read", "group:read", "rule:read", "bot:read", "case:read", "delivery:read",
    "review:read", "audit:read", "audit:export", "billing:read", "billing:export", "settings:read", "team:read", "privacy:read",
    "support:read", "notification:own", "account:own", "release:read", "developer:read",
  ]),
};

export function isTenantRole(value: unknown): value is TenantRole {
  return typeof value === "string" && Object.hasOwn(rolePermissions, value);
}

export function can(role: TenantRole, permission: Permission) {
  return rolePermissions[role].has(permission);
}

export function isScopeTarget(target: { kind: unknown; id: unknown }): target is ScopeTarget {
  if (target?.kind === "TENANT") return target.id === null;
  return (target?.kind === "TEAM" || target?.kind === "MAILBOX")
    && typeof target.id === "string" && target.id.length > 0 && target.id.length <= 128
    && target.id.trim() === target.id && !/[\p{Cc}\p{Cf}]/u.test(target.id);
}

export function isCustomRolePermissions(value: unknown): value is Permission[] {
  if (!Array.isArray(value) || !value.length || value.length > customRolePermissions.length) return false;
  const permissions = new Set(value);
  return permissions.size === value.length && [...permissions].every(item => customRolePermissions.includes(item));
}

/** The caller supplies only active grants for this member of this tenant. */
export function canScoped(
  principal: ScopedPrincipal,
  permission: Permission,
  scope: ScopeTarget = { kind: "TENANT", id: null },
) {
  if (!isTenantRole(principal?.role) || !isScopeTarget(scope)) return false;
  if (can(principal.role, permission)) return true;
  return Array.isArray(principal.scopedCapabilities) && principal.scopedCapabilities.some(binding =>
    binding?.scope === scope.kind && binding.scopeId === scope.id &&
    isCustomRolePermissions(binding.permissions) && binding.permissions.includes(permission));
}
