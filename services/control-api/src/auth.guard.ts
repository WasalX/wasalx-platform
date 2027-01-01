import { CanActivate, ExecutionContext, Injectable, Optional, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AuthService } from "./auth.service.js";
import type { AuthenticatedRequest } from "./types.js";
import { API_KEY_ROUTE, type ApiKeyRequest } from "./api-key.js";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import { recordSecurityEventBestEffort } from "./audit.js";

export const PUBLIC_ROUTE="wasalx:public";
@Injectable()
export class AuthGuard implements CanActivate{
  constructor(private readonly auth:AuthService,private readonly reflector:Reflector,@Optional() private readonly database?:DatabaseService){}
  async canActivate(context:ExecutionContext){
    const targets=[context.getHandler(),context.getClass()];
    if(this.reflector.getAllAndOverride<string>(API_KEY_ROUTE,targets)!==undefined)return this.authenticateApiKey(context);
    if(this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE,targets))return true;
    const request=context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authorization=request.headers.authorization;
    const tenantHeader=request.headers["x-wasalx-tenant-id"];
    const tenantId=Array.isArray(tenantHeader)?tenantHeader[0]:tenantHeader;
    if(!authorization?.startsWith("Bearer ")||!tenantId||!isUuid(tenantId)){
      recordAuthorizationAnomaly("tenant_api","missing_or_invalid_credentials");
      await this.recordDenied(request,tenantId,"auth.missing_or_invalid_credentials");
      throw new UnauthorizedException("Bearer token and valid tenant header are required");
    }
    try{request.principal=await this.auth.authenticate(authorization.slice(7),tenantId);return true}
    catch(error){
      recordAuthorizationAnomaly("tenant_api","token_or_membership_rejected");
      await this.recordDenied(request,tenantId,"auth.token_or_membership_rejected");
      throw error;
    }
  }
  /** The workspace comes from the key alone; a tenant header is ignored. */
  private async authenticateApiKey(context:ExecutionContext){
    const request=context.switchToHttp().getRequest<ApiKeyRequest>();
    const authorization=request.headers.authorization;
    const identity=authorization?.startsWith("Bearer ")?await this.auth.authenticateApiKey(authorization.slice(7)):null;
    if(!identity){
      recordAuthorizationAnomaly("tenant_api","api_key_rejected");
      await this.recordDenied(request,undefined,"auth.api_key_rejected");
      throw new UnauthorizedException("A valid API key is required");
    }
    request.apiKey=identity;return true;
  }
  private recordDenied(request:AuthenticatedRequest|ApiKeyRequest,tenantId:string|undefined,action:string){
    return this.database?recordSecurityEventBestEffort(this.database,request,{tenantId,actorType:"SYSTEM",actorId:"auth.guard",action,targetType:"authentication",targetId:tenantId??"unknown",metadata:{outcome:"DENIED",failureCode:action.replace("auth.","")}}):Promise.resolve();
  }
}
export function isUuid(value:string){return/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)}
