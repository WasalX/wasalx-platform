import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  isPlatformRole,
  type PlatformRole,
} from "@wasalx/core/platform-permissions";
import { platformDatabaseError } from "./platform-database-error.js";
import {
  AnyPlatformOperator,
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";

@Controller("platform/v1/operators")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PlatformOperatorsController {
  constructor(private readonly operations: PlatformOperationsRepository) {}

  @Get("me")
  @AnyPlatformOperator()
  me(@Req() request: PlatformOperatorRequest) {
    const { subject, roles, permissions } = request.platformOperator;
    return { subject, roles, permissions };
  }

  @Get()
  @RequiresPlatform("operators:manage")
  async list(
    @Req() request: PlatformOperatorRequest,
    @Query("cursor") cursor?: string,
  ) {
    if (cursor !== undefined) requireSubject(cursor);
    return this.operations
      .operators(cursor, request.platformOperator, String(request.id))
      .catch(platformDatabaseError);
  }

  @Put(":subject/roles")
  @RequiresPlatform("operators:manage")
  async setRoles(
    @Req() request: PlatformOperatorRequest,
    @Param("subject") subject: string,
    @Body() body: unknown,
  ) {
    return this.operations
      .setOperatorRoles(
        { subject: requireSubject(subject), ...parseOperatorRoles(body) },
        request.platformOperator,
        String(request.id),
      )
      .catch(platformDatabaseError);
  }
}

export function parseOperatorRoles(body: unknown): {
  expectedVersion: number;
  roles: PlatformRole[];
} {
  const value = body as { expectedVersion?: unknown; roles?: unknown } | null;
  if (!value || typeof value !== "object" || !Array.isArray(value.roles)) {
    throw new BadRequestException("Operator roles are required");
  }
  const expectedVersion = Number(value.expectedVersion);
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new BadRequestException("Operator version is invalid");
  }
  if (!value.roles.every(isPlatformRole))
    throw new BadRequestException("Operator role is unknown");
  return { expectedVersion, roles: [...new Set(value.roles)] };
}

function requireSubject(value: unknown) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 255 ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  ) {
    throw new BadRequestException("Operator is invalid");
  }
  return value;
}
