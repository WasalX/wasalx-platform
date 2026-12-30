import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { can, type Permission } from "./rbac.js";
import type { AuthenticatedRequest } from "./types.js";
import { API_KEY_ROUTE, type ApiKeyRequest } from "./api-key.js";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import { recordSecurityEventBestEffort } from "./audit.js";

const PERMISSION="wasalx:permission";
export const Requires=(permission:Permission)=>SetMetadata(PERMISSION,permission);

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector,@Optional() private readonly database?:DatabaseService) {}

  canActivate(context: ExecutionContext) {
    const request=context.switchToHttp().getRequest<Partial<AuthenticatedRequest & ApiKeyRequest>>();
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
    if (permission === undefined || !principal || !can(principal.role, permission)) {
      recordAuthorizationAnomaly("tenant_api", "permission_denied");
      return this.deny(request,"permission.denied",principal?.tenantId,"USER",principal?.userId??"unknown",permission === undefined ? "Route permission is required" : `Missing permission ${permission}`);
    }
    return true;
  }
  private deny(request:Partial<AuthenticatedRequest & ApiKeyRequest>,action:string,tenantId:string|undefined,actorType:string,actorId:string,message:string): true | Promise<never> {
    if (!this.database) throw new ForbiddenException(message);
    return recordSecurityEventBestEffort(this.database,request,{tenantId,actorType,actorId,action,targetType:"authorization",targetId:permissionTarget(action),metadata:{outcome:"DENIED",failureCode:action.replace(".","_")}}).then(() => { throw new ForbiddenException(message); });
  }
}
function permissionTarget(action:string){return action.includes("scope")?"api_key":"route"}
