import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { requireOperationKey } from "./idempotent-operation.js";
import { platformDatabaseError } from "./platform-database-error.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";

@Controller("platform/v1/tenants/:tenantId/closure")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class WorkspaceClosureController {
  constructor(private readonly operations: PlatformOperationsRepository) {}

  @Get()
  async status(
    @Req() request: PlatformOperatorRequest,
    @Param("tenantId") tenantId: string,
  ) {
    return this.operations
      .workspaceClosure(
        requireUuid(tenantId),
        request.platformOperator,
        String(request.id),
      )
      .catch(platformDatabaseError);
  }

  @Post()
  @RequiresPlatform("workspaces:close")
  async close(
    @Req() request: PlatformOperatorRequest,
    @Param("tenantId") tenantId: string,
    @Headers("idempotency-key") key: string | undefined,
    @Body() body: unknown,
  ) {
    return this.operations
      .closeWorkspace(
        {
          tenantId: requireUuid(tenantId),
          idempotencyKey: requireOperationKey(key),
          ...parseClosure(body),
        },
        request.platformOperator,
        String(request.id),
      )
      .catch(platformDatabaseError);
  }

  @Post("cancel")
  @RequiresPlatform("workspaces:close")
  cancel(
    @Req() request: PlatformOperatorRequest,
    @Param("tenantId") tenantId: string,
    @Body() body: unknown,
  ) {
    return this.change(request, tenantId, "CANCEL", body);
  }

  @Post("retry")
  @RequiresPlatform("workspaces:close")
  retry(
    @Req() request: PlatformOperatorRequest,
    @Param("tenantId") tenantId: string,
    @Body() body: unknown,
  ) {
    return this.change(request, tenantId, "RETRY", body);
  }

  private async change(
    request: PlatformOperatorRequest,
    tenantId: string,
    action: "CANCEL" | "RETRY",
    body: unknown,
  ) {
    const expectedVersion = Number(record(body).expectedVersion);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new BadRequestException("Closing version is invalid");
    }
    return this.operations
      .changeWorkspaceClosure(
        { tenantId: requireUuid(tenantId), action, expectedVersion },
        request.platformOperator,
        String(request.id),
      )
      .catch(platformDatabaseError);
  }
}

export function parseClosure(body: unknown) {
  const { confirmation, graceDays, reason } = record(body);
  if (
    typeof confirmation !== "string" ||
    !confirmation ||
    confirmation.length > 63
  ) {
    throw new BadRequestException("Type the workspace address to confirm");
  }
  if (
    typeof graceDays !== "number" ||
    !Number.isInteger(graceDays) ||
    graceDays < 7 ||
    graceDays > 90
  ) {
    throw new BadRequestException(
      "The grace period must be between 7 and 90 days",
    );
  }
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < 3 || text.length > 500 || /[\p{Cc}\p{Cf}]/u.test(text)) {
    throw new BadRequestException("A closing reason is required");
  }
  return { confirmation, graceDays, reason: text };
}

function record(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestException("Closing details are required");
  }
  return value as Record<string, unknown>;
}

function requireUuid(value: string) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value,
    )
  ) {
    throw new BadRequestException("Workspace ID must be a UUID");
  }
  return value;
}
