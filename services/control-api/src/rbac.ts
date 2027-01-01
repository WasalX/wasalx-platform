import { canScoped, type ScopedPrincipal } from "@wasalx/core/tenant-permissions";

export {
  can,
  canScoped,
  authorizationScopes,
  customRolePermissions,
  isTenantRole,
  tenantPermissions,
  tenantRoles,
  type Permission,
  type TenantRole,
  type AuthorizationScope,
  type ScopeCapability,
  type ScopedPrincipal,
} from "@wasalx/core/tenant-permissions";

export function canDelegateBinding(principal: ScopedPrincipal, scope: unknown, scopeId: unknown) {
  if (scope === "TENANT") return scopeId == null && canScoped(principal, "team:write");
  if ((scope !== "TEAM" && scope !== "MAILBOX") || typeof scopeId !== "string") return false;
  return canScoped(principal, scope === "MAILBOX" ? "settings:write" : "team:write", { kind: scope, id: scopeId });
}
