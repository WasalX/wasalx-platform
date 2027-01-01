import type { PoolClient } from "pg";
import type { Principal } from "./types.js";
import {
  canScoped, isCustomRolePermissions, isScopeTarget,
  type ScopeCapability, type ScopedPrincipal, type ScopeTarget,
} from "@wasalx/core/tenant-permissions";

export {
  can,
  canScoped,
  authorizationScopes,
  customRolePermissions,
  isScopeTarget,
  isTenantRole,
  tenantPermissions,
  tenantRoles,
  type Permission,
  type TenantRole,
  type AuthorizationScope,
  type ScopeTarget,
  type ScopeCapability,
  type ScopedPrincipal,
} from "@wasalx/core/tenant-permissions";

export function canDelegateBinding(principal: ScopedPrincipal, scope: unknown, scopeId: unknown) {
  const target = { kind: scope, id: scopeId };
  return isScopeTarget(target)
    && canScoped(principal, scope === "MAILBOX" ? "settings:write" : "team:write", target);
}

export type BindingCheck = {
  storedId?: string;
  requested?: ScopeTarget & { roleId: string; userId: string };
};

type BindingTarget = ScopeTarget & {
  permissions: unknown;
  grants: ScopeCapability[];
};

/**
 * Resolve both ends of a move in one snapshot. A proposed scope only selects
 * matching grants. Existing authority always comes from the authenticated
 * membership and active tenant rows, never from a supplied principal field.
 * A writer must repeat this check under lock in its own transaction.
 */
export async function authorizedBindingPrincipal(
  client: PoolClient,
  principal: Principal,
  { storedId, requested }: BindingCheck,
): Promise<Principal | undefined> {
  const { rows } = await client.query<BindingTarget>(
    `WITH targets AS (
       SELECT b.scope, b.scope_id, r.permissions
         FROM scoped_role_bindings b
         JOIN custom_roles r ON r.tenant_id=b.tenant_id AND r.id=b.role_id AND r.state='ACTIVE'
        WHERE b.tenant_id=$1 AND b.id=$4 AND b.state='ACTIVE'
       UNION ALL
       SELECT $5::text, $6::text, r.permissions
         FROM custom_roles r
         JOIN tenant_memberships recipient ON recipient.tenant_id=r.tenant_id
           AND recipient.user_id=$8 AND recipient.state='ACTIVE'
        WHERE r.tenant_id=$1 AND r.id=$7 AND r.state='ACTIVE'
     )
     SELECT t.scope AS kind, t.scope_id AS id, t.permissions,
       ARRAY(SELECT jsonb_build_object('scope',b.scope,'scopeId',b.scope_id,'permissions',r.permissions)
               FROM scoped_role_bindings b
               JOIN custom_roles r ON r.tenant_id=b.tenant_id AND r.id=b.role_id AND r.state='ACTIVE'
              WHERE b.tenant_id=m.tenant_id AND b.user_id=m.user_id AND b.state='ACTIVE'
                AND b.scope=t.scope AND b.scope_id IS NOT DISTINCT FROM t.scope_id) AS grants
       FROM tenant_memberships m CROSS JOIN targets t
      WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.role=$3 AND m.state='ACTIVE'`,
    [principal.tenantId, principal.userId, principal.role, storedId,
      requested?.kind, requested?.id, requested?.roleId, requested?.userId],
  );
  const expectedTargets = (storedId ? 1 : 0) + (requested ? 1 : 0);
  if (!expectedTargets || rows.length !== expectedTargets) return;
  const actor = { ...principal, scopedCapabilities: rows.flatMap(row => row.grants) };
  for (const target of rows) {
    if (!canDelegateBinding(actor, target.kind, target.id)
      || !isCustomRolePermissions(target.permissions)
      || !target.permissions.every(permission => canScoped(actor, permission, target))) return;
  }
  return actor;
}
