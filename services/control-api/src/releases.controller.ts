import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import {
  parseProductRelease,
  type ProductRelease,
} from "@wasalx/core/product-release";
import { isUUID } from "class-validator";
import type { FastifyReply } from "fastify";
import { DatabaseService } from "./database.service.js";
import {
  listCursor,
  listLimit,
  takeListPage,
  withListCursor,
  type ListPageQuery,
} from "./list-pagination.js";
import { Requires } from "./permission.guard.js";
import { PlatformOperationsService } from "./platform-operations.service.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";
import type { AuthenticatedRequest } from "./types.js";

/** What changed in each version, for everyone in a workspace. */
@Controller("v1/releases")
export class ReleasesController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @Requires("release:read")
  async list(
    @Req() request: AuthenticatedRequest,
    @Query() query: ListPageQuery = {},
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    const limit = listLimit(query.limit ?? "20");
    // Row-level security hides drafts too; this filter keeps the rule visible here.
    const rows = await this.database.rows<ProductRelease>(
      request.principal.tenantId,
      `SELECT id,major||'.'||minor||'.'||patch AS number,to_char(released_on,'YYYY-MM-DD') AS "releasedOn",
              jsonb_build_object('en',title_en,'ar',title_ar) AS title,notes
         FROM platform_releases
        WHERE state='PUBLISHED'
          AND ($1::uuid IS NULL OR (major,minor,patch)<(SELECT major,minor,patch FROM platform_releases WHERE id=$1))
        ORDER BY major DESC,minor DESC,patch DESC LIMIT $2`,
      [listCursor(query.cursor), limit + 1],
    );
    return withListCursor(
      reply,
      takeListPage(rows, limit, (row) => row.id),
    );
  }
}

@Controller("platform/v1/releases")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PlatformReleasesController {
  constructor(private readonly operations: PlatformOperationsService) {}

  @Get()
  async list(@Query() query: ListPageQuery) {
    return this.operations.releases(
      listCursor(query.cursor),
      operatorLimit(query.limit),
    );
  }

  @Get("workspaces")
  async workspaces(@Query() query: ListPageQuery) {
    const page = await this.operations.workspaceVersions(
      listCursor(query.cursor),
      operatorLimit(query.limit),
    );
    return { ...page, revision: installedRevision() };
  }

  @Put(":id")
  @RequiresPlatform("settings:manage")
  save(
    @Req() request: PlatformOperatorRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { expectedVersion, ...content } = record(body);
    const parsed = parseProductRelease(content);
    if ("problem" in parsed)
      throw new BadRequestException(`Release ${parsed.problem} is invalid`);
    return this.operations.saveRelease(
      releaseId(id),
      expectedVersion === null ? null : releaseVersion(expectedVersion),
      parsed.release,
      request.platformOperator,
      String(request.id),
    );
  }

  @Post(":id/publish")
  @RequiresPlatform("settings:manage")
  publish(
    @Req() request: PlatformOperatorRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.setState(request, id, body, "PUBLISHED");
  }

  @Post(":id/withdraw")
  @RequiresPlatform("settings:manage")
  withdraw(
    @Req() request: PlatformOperatorRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.setState(request, id, body, "DRAFT");
  }

  @Post(":id/delete")
  @RequiresPlatform("settings:manage")
  remove(
    @Req() request: PlatformOperatorRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.operations.deleteRelease(
      releaseId(id),
      releaseVersion(record(body).expectedVersion),
      request.platformOperator,
      String(request.id),
    );
  }

  private setState(
    request: PlatformOperatorRequest,
    id: string,
    body: unknown,
    state: "DRAFT" | "PUBLISHED",
  ) {
    return this.operations.setReleaseState(
      releaseId(id),
      releaseVersion(record(body).expectedVersion),
      state,
      request.platformOperator,
      String(request.id),
    );
  }
}

function operatorLimit(value: unknown) {
  return Math.min(listLimit(value ?? "50"), 100);
}

/** The commit the running image was built from; null for a build outside CI. */
function installedRevision() {
  const revision = process.env.WASALX_SOURCE_REVISION ?? "";
  return /^[0-9a-f]{40}$/u.test(revision) ? revision : null;
}

function record(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadRequestException("A release request is required");
  return value as Record<string, unknown>;
}

function releaseId(value: string) {
  if (!isUUID(value))
    throw new BadRequestException("Release ID must be a UUID");
  return value.toLowerCase();
}

function releaseVersion(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    throw new BadRequestException("A valid expectedVersion is required");
  return Number(value);
}
