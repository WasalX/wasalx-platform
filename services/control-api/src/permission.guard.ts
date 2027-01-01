import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { isUuid, PUBLIC_ROUTE } from "./auth.guard.js";
import { authorizedBindingPrincipal, can, isScopeTarget, isTenantRole, type BindingCheck, type Permission } from "./rbac.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { AuthenticatedRequest } from "./types.js";
import { API_KEY_ROUTE, type ApiKeyRequest } from "./api-key.js";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import { recordSecurityEventBestEffort } from "./audit.js";

const PERMISSION="wasalx:permission";
export const Requires=(permission:Permission)=>SetMetadata(PERMISSION,permission);

const BINDING = "wasalx:binding-delegation";
type BindingRequirement = "requestedBinding" | "updatedBinding" | "storedBinding";

/** Opt in per method. Ordinary @Requires routes keep the built-in role matrix. */
export const RequiresBindingDelegation = (source: BindingRequirement): MethodDecorator =>
  applyDecorators(Requires("team:write"), SetMetadata(BINDING, source));

type GuardRequest = Partial<AuthenticatedRequest & ApiKeyRequest>;

function bindingCheck(request: GuardRequest, source: BindingRequirement): BindingCheck | undefined {
  const id = (request.params as { id?: unknown } | undefined)?.id;
  const check: BindingCheck = {};
  if (source === "storedBinding" || source === "updatedBinding") {
    if (typeof id !== "string" || !isUuid(id)) return;
    check.storedId = id;
    if (source === "storedBinding") return check;
  } else if (source !== "requestedBinding" || id !== undefined) return;

  const body = request.body as Record<string, unknown> | undefined;
  if (!body || typeof body.role_id !== "string" || !isUuid(body.role_id)
    || typeof body.user_id !== "string" || !isUuid(body.user_id)) return;
  const target = { kind: body.scope, id: body.scope_id ?? null };
  if (!isScopeTarget(target)) return;
  check.requested = { ...target, roleId: body.role_id, userId: body.user_id };
  return check;
}

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector,@Optional() private readonly database?:DatabaseService) {}

  canActivate(context: ExecutionContext) {
    const request=context.switchToHttp().getRequest<GuardRequest>();
    const targets = [context.getHandler(), context.getClass()];
    const permission = this.reflector.getAllAndOverride<Permission>(PERMISSION, targets);
    const scope = permission === undefined ? this.reflector.getAllAndOverride<string>(API_KEY_ROUTE, targets) : undefined;
    if (scope !== undefined) {
      if (request.apiKey?.scopes.includes(scope)) return true;
      recordAuthorizationAnomaly("tenant_api", "api_key_scope_denied");
      return this.deny(request,"api_key.scope_denied",request.apiKey?.tenantId,"API_KEY",request.apiKey?.id??"unknown",`The API key lacks the ${scope} permission`);
    }
    if (permission === undefined && this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets) === true) return true;

    const principal = request.principal;
    const denied = (reason?: ForbiddenException) => {
      recordAuthorizationAnomaly("tenant_api", "permission_denied");
      return this.deny(request,"permission.denied",principal?.tenantId,"USER",principal?.userId??"unknown",reason ?? (permission === undefined ? "Route permission is required" : `Missing permission ${permission}`));
    };
    if (permission === undefined || !principal || !isTenantRole(principal.role)) return denied();
    const source = Reflect.getOwnMetadata(BINDING, context.getHandler()) as BindingRequirement | undefined;
    if (source === undefined) return can(principal.role, permission) || denied();
    const check = bindingCheck(request, source);
    if (!this.database || permission !== "team:write" || !check) return denied();
    return this.database.withTenant(principal.tenantId, async client => {
      await requirePrivilegedAuthentication(client, principal, "delegating a role");
      return authorizedBindingPrincipal(client, principal, check);
    }).then(actor => {
      if (!actor) return denied();
      request.principal = actor;
      return true;
    }, (error: unknown) => {
      if (error instanceof ForbiddenException) return denied(error);
      throw error;
    });
  }

  private deny(request:GuardRequest,action:string,tenantId:string|undefined,actorType:string,actorId:string,reason: string | ForbiddenException): Promise<never> {
    const error = typeof reason === "string" ? new ForbiddenException(reason) : reason;
    if (!this.database) throw error;
    return recordSecurityEventBestEffort(this.database,request,{tenantId,actorType,actorId,action,targetType:"authorization",targetId:permissionTarget(action),metadata:{outcome:"DENIED",failureCode:action.replace(".","_")}}).then(() => { throw error; });
  }
}
function permissionTarget(action:string){return action.includes("scope")?"api_key":"route"}
