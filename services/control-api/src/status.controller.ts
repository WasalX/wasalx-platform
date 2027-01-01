import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import { PlatformOperationsService } from "./platform-operations.service.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1/status")
@Requires("release:read")
export class StatusController {
  constructor(private readonly database: DatabaseService) {}
  @Get("notices")
  async notices(
    @Req() request: AuthenticatedRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new BadRequestException("Status notice limit is invalid");
    const cursor = query.cursor === undefined ? null : query.cursor;
    if (cursor !== null && (typeof cursor !== "string" || !isUUID(cursor)))
      throw new BadRequestException("Status notice cursor is invalid");
    return this.database.tenantStatusNotices(
      request.principal.tenantId,
      request.principal.userId,
      cursor as string | null,
      limit,
    );
  }
  @Post("notices/acknowledge")
  async acknowledge(
    @Req() request: AuthenticatedRequest,
    @Body() body: { id?: unknown },
  ) {
    if (typeof body?.id !== "string" || !isUUID(body.id))
      throw new BadRequestException("Status notice ID is invalid");
    return this.database.acknowledgeStatusNotice(
      request.principal.tenantId,
      request.principal.userId,
      body.id,
    );
  }
}

@Controller("platform/v1/status")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PlatformStatusController {
  constructor(private readonly operations: PlatformOperationsService) {}
  // This snapshot includes notices targeted to individual tenants.
  @Get()
  @RequiresPlatform("settings:manage")
  snapshot() {
    return this.operations.statusSnapshot();
  }
  @Post(":kind/:id")
  @RequiresPlatform("settings:manage")
  save(
    @Req() request: PlatformOperatorRequest,
    @Param("kind") kind: string,
    @Param("id") id: string,
    @Query("expectedVersion") expectedVersion: unknown,
    @Body() payload: unknown,
    @Query("requestId") requestId?: string,
  ) {
    if (!isUUID(id))
      throw new BadRequestException("Status record ID is invalid");
    const version =
      expectedVersion === undefined ? null : Number(expectedVersion);
    if (version !== null && (!Number.isSafeInteger(version) || version < 1))
      throw new BadRequestException("Expected version is invalid");
    if (!["component", "incident", "maintenance", "notice"].includes(kind))
      throw new BadRequestException("Status record kind is invalid");
    return this.operations.saveStatusRecord(
      kind,
      id,
      version,
      payload,
      request.platformOperator,
      requestId ?? String(request.id),
    );
  }
}
