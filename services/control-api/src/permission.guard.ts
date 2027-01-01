import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { isUuid, PUBLIC_ROUTE } from "./auth.guard.js";
import { canDelegateBinding, canScoped, type AuthorizationScope, type Permission } from "./rbac.js";
import type { AuthenticatedRequest } from "./types.js";
import { API_KEY_ROUTE, type ApiKeyRequest } from "./api-key.js";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import { recordSecurityEventBestEffort } from "./audit.js";

const PERMISSION = "wasalx:permission";
const PERMISSION_SCOPE = "wasalx:permission-scope";
type BindingRequirement = { source: "requestedBinding" } | { source: "storedBinding" };
type ScopeRequirement = BindingRequirement | { kind: AuthorizationScope; source?: "params" | "body" | "query"; key: string };
export const Requires = (permission: Permission, scope?: Exclude<ScopeRequirement, BindingRequirement>) => scope
  ? applyDecorators(SetMetadata(PERMISSION, permission), SetMetadata(PERMISSION_SCOPE, scope))
  : SetMetadata(PERMISSION, permission);

export const RequiresBindingDelegation = (source: BindingRequirement["source"]) =>
  applyDecorators(Requires("team:write"), SetMetadata(PERMISSION_SCOPE, { source }));

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, @Optional() private readonly database?: DatabaseService) {}

  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Partial<AuthenticatedRequest & ApiKeyRequest>>();
    const targets = [context.getHandler(), context.getClass()];
    const permission = this.reflector.getAllAndOverride<Permission>(PERMISSION, targets);
    const rawScopeRequirement = this.reflector.getAllAndOverride<ScopeRequirement>(PERMISSION_SCOPE, targets);
    const scopeRequirement = rawScopeRequirement && typeof rawScopeRequirement === "object" ? rawScopeRequirement : undefined;
    const apiKeyScope = permission === undefined ? this.reflector.getAllAndOverride<string>(API_KEY_ROUTE, targets) : undefined;
    if (apiKeyScope !== undefined) {
      if (request.apiKey?.scopes.includes(apiKeyScope)) return true;
      recordAuthorizationAnomaly("tenant_api", "api_key_scope_denied");
      return this.deny(request, "api_key.scope_denied", request.apiKey?.tenantId, "API_KEY", request.apiKey?.id ?? "unknown", `The API key lacks the ${apiKeyScope} permission`);
    }
    if (permission === undefined && this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets) === true) return true;

    const principal = request.principal;
    const denied = () => {
      recordAuthorizationAnomaly("tenant_api", "permission_denied");
      return this.deny(request, "permission.denied", principal?.tenantId, "USER", principal?.userId ?? "unknown", permission === undefined ? "Route permission is required" : `Missing permission ${permission}`);
    };
    if (permission === undefined || !principal) return denied();
    if (scopeRequirement?.source === "requestedBinding") {
      const body = request.body as { scope?: unknown; scope_id?: unknown } | undefined;
      return canDelegateBinding(principal, body?.scope, body?.scope_id) || denied();
    }
    if (scopeRequirement?.source === "storedBinding") {
      const id = (request.params as { id?: unknown } | undefined)?.id;
      if (!this.database || typeof id !== "string" || !isUuid(id)) return denied();
      // Revoke has no requested scope. Ignore body claims and recheck under lock in the write transaction.
      return this.database.rows<{ scope: AuthorizationScope; scope_id: string | null }>(
        principal.tenantId,
        "SELECT scope,scope_id FROM scoped_role_bindings WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE'",
        [principal.tenantId, id],
      ).then(([binding]) => canDelegateBinding(principal, binding?.scope, binding?.scope_id) || denied());
    }
    const input = scopeRequirement?.source === "body" ? request.body : scopeRequirement?.source === "query" ? request.query : request.params;
    const scopeValue = scopeRequirement ? (input as Record<string, unknown> | undefined)?.[scopeRequirement.key] : undefined;
    const effectiveScope = scopeRequirement
      ? { kind: scopeRequirement.kind, id: typeof scopeValue === "string" ? scopeValue : null }
      : { kind: "TENANT" as const, id: null };
    return canScoped(principal, permission, effectiveScope) || denied();
  }

  private deny(request: Partial<AuthenticatedRequest & ApiKeyRequest>, action: string, tenantId: string | undefined, actorType: string, actorId: string, message: string): true | Promise<never> {
    if (!this.database) throw new ForbiddenException(message);
    return recordSecurityEventBestEffort(this.database, request, {
      tenantId,
      actorType,
      actorId,
      action,
      targetType: "authorization",
      targetId: permissionTarget(action),
      metadata: { outcome: "DENIED", failureCode: action.replace(".", "_") },
    }).then(() => { throw new ForbiddenException(message); });
  }
}

function permissionTarget(action: string) {
  return action.includes("scope") ? "api_key" : "route";
}
