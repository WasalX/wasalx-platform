import { Controller, Get, Header, Headers, Query, Res, SetMetadata, UnauthorizedException } from "@nestjs/common";
import { LIST_CURSOR_HEADER } from "@wasalx/core/list-page";
import type { FastifyReply } from "fastify";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { AuthService } from "./auth.service.js";

@Controller("v1/session")
@SetMetadata(PUBLIC_ROUTE, true)
export class SessionController {
  constructor(private readonly auth: AuthService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async session(
    @Headers("authorization") authorization?: string,
    @Query("cursor") cursor?: string,
    @Query("tenantId") tenantId?: string,
    @Query("currentTenantId") currentTenantId?: string,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    if (!authorization?.startsWith("Bearer "))
      throw new UnauthorizedException("Bearer token is required");
    const result = await this.auth.discover(authorization.slice(7), { cursor, tenantId, currentTenantId });
    if (cursor !== undefined && result.validatedWorkspace)
      reply?.header("x-wasalx-validated-workspace", result.validatedWorkspace);
    if (result.nextCursor) reply?.header(LIST_CURSOR_HEADER, result.nextCursor);
    return result.discovery;
  }
}
