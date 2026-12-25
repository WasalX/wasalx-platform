import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { can, type Permission } from "./rbac.js";
import type { AuthenticatedRequest } from "./types.js";
import { API_KEY_ROUTE, type ApiKeyRequest } from "./api-key.js";
import { recordAuthorizationAnomaly } from "@wasalx/observability";

const PERMISSION="wasalx:permission";
export const Requires=(permission:Permission)=>SetMetadata(PERMISSION,permission);

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const targets = [context.getHandler(), context.getClass()];
    const permission = this.reflector.getAllAndOverride<Permission>(PERMISSION, targets);
    const scope = permission === undefined ? this.reflector.getAllAndOverride<string>(API_KEY_ROUTE, targets) : undefined;
    if (scope !== undefined) {
      if (context.switchToHttp().getRequest<ApiKeyRequest>().apiKey?.scopes.includes(scope)) return true;
      recordAuthorizationAnomaly("tenant_api", "api_key_scope_denied");
      throw new ForbiddenException(`The API key lacks the ${scope} permission`);
    }
    if (permission === undefined && this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets) === true) {
      return true;
    }

    const principal = context.switchToHttp().getRequest<AuthenticatedRequest>().principal;
    if (permission === undefined || !principal || !can(principal.role, permission)) {
      recordAuthorizationAnomaly("tenant_api", "permission_denied");
      throw new ForbiddenException(permission === undefined ? "Route permission is required" : `Missing permission ${permission}`);
    }
    return true;
  }
}
