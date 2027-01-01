import { parseAccessRequest } from "@wasalx/core/access-request";
import {
  messagingState,
  parsePublicStatus,
  publicStatusAt,
} from "@wasalx/core/platform-status";
import { isWorkspaceSize } from "@wasalx/core/workspace-sizes";
import { recordStructuredLog } from "@wasalx/observability";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  OnModuleDestroy,
  OnModuleInit,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  SetMetadata,
  UseGuards,
} from "@nestjs/common";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { PlatformOperationsService } from "./platform-operations.service.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import { SecretProvisioningService } from "./secret-provisioning.service.js";
import { TenantDrainService } from "./tenant-drain.service.js";
import { AccessRequestLifecycleService } from "./access-request-lifecycle.service.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";
import type { FastifyRequest } from "fastify";

const PURGE_INTERVAL_MS = 3_600_000;

/** What visitors can reach without an account: the state of the service and the request-access form. */
@Controller("public/v1")
@SetMetadata(PUBLIC_ROUTE, true)
export class PublicSiteController implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  constructor(
    private readonly database: DatabaseService,
    private readonly drain: TenantDrainService,
    private readonly secrets: SecretProvisioningService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.database
        .purgeAccessRequests()
        .catch(() =>
          recordStructuredLog("warn", "access_request.purge_failed"),
        );
    }, PURGE_INTERVAL_MS);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** One coarse word per service. Dependency names, counts and errors stay on the operator console. */
  @Get("status")
  @Header("Cache-Control", "no-store")
  async status() {
    const [database, queue, secrets, workers, overview] = await Promise.all([
      this.database.ready().catch(() => false),
      this.drain.ready(),
      this.secrets.ready(),
      this.database.publicMessagingState().catch(() => "unknown"),
      this.database
        .publicStatusOverview()
        .then((value) => publicStatusAt(parsePublicStatus(value), new Date()))
        // Missing arrays signal an unavailable projection, never a healthy empty list.
        .catch(() => undefined),
    ]);
    return {
      workspace: !database ? "outage" : secrets ? "operational" : "degraded",
      messaging: queue ? messagingState(workers) : "outage",
      ...(overview ?? {}),
    };
  }

  /** Saved terms, privacy policy and company details. An empty answer means the default text applies. */
  @Get("site")
  @Header("Cache-Control", "no-store")
  async site() {
    try {
      return await this.database.publicSite();
    } catch {
      throw new ServiceUnavailableException({
        code: "PUBLIC_SITE_UNAVAILABLE",
      });
    }
  }

  @Post("access-requests")
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  async requestAccess(@Req() request: FastifyRequest | unknown, @Body() body?: unknown) {
    const input = body === undefined ? request : body;
    const requestId = request && typeof request === "object" && "id" in request ? String(request.id) : "public-access-request";
    const parsed = parseAccessRequest(input);
    if (!parsed.ok)
      throw new BadRequestException({
        code: "ACCESS_REQUEST_INVALID",
        fields: parsed.invalid,
      });
    try {
      await this.database.submitAccessRequest(parsed.request, { requestId, traceId: requestId });
    } catch (error) {
      if (errorCode(error) === "54000")
        throw new HttpException({ code: "ACCESS_REQUEST_LIMIT" }, 429);
      throw new ServiceUnavailableException({
        code: "ACCESS_REQUEST_UNAVAILABLE",
      });
    }
    return { accepted: true };
  }
}

@Controller("platform/v1/access-requests")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class AccessRequestReviewController {
  constructor(private readonly operations: PlatformOperationsService, private readonly lifecycle: AccessRequestLifecycleService) {}

  @Get()
  @RequiresPlatform("workspaces:manage")
  list(
    @Req() request: PlatformOperatorRequest,
    @Query("view") view = "open",
    @Query("cursor") cursor?: string,
  ) {
    if (view !== "open" && view !== "closed")
      throw new BadRequestException("Access request view is invalid");
    const position =
      cursor === undefined
        ? null
        : /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/u.exec(
            cursor,
          );
    if (
      cursor !== undefined &&
      (!position || Number.isNaN(Date.parse(position[1]!)))
    )
      throw new BadRequestException("Access request cursor is invalid");
    return this.operations.accessRequests(
      {
        open: view === "open",
        cursorTime: position?.[1] ?? null,
        cursorId: position?.[2] ?? null,
      },
      request.platformOperator,
      String(request.id),
    );
  }

  @Post(":id/state")
  @RequiresPlatform("workspaces:manage")
  @HttpCode(200)
  setState(
    @Req() request: PlatformOperatorRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const input =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    if (
      Object.keys(input).length !== 2 ||
      !Number.isSafeInteger(input.expectedVersion) ||
      Number(input.expectedVersion) < 1 ||
      typeof input.state !== "string" ||
      !["CONTACTED", "ACCEPTED", "DECLINED"].includes(input.state)
    )
      throw new BadRequestException("Access request change is invalid");
    return this.operations.setAccessRequestState(
      requireId(id),
      Number(input.expectedVersion),
      input.state,
      request.platformOperator,
      String(request.id),
    );
  }

  @Post(":id/approve")
  @RequiresPlatform("workspaces:manage")
  approve(@Req() request: PlatformOperatorRequest, @Param("id") id: string, @Headers("idempotency-key") key: string | undefined, @Body() body: unknown) {
    const input = approvalBody(body);
    return this.lifecycle.approve(requireId(id), input, {
      idempotencyKey: requireIdempotencyKey(key), operator: request.platformOperator, requestId: String(request.id),
    });
  }

  @Post(":id/decline")
  @RequiresPlatform("workspaces:manage")
  decline(@Req() request: PlatformOperatorRequest, @Param("id") id: string, @Headers("idempotency-key") key: string | undefined, @Body() body: unknown) {
    const input = decisionVersion(body);
    return this.lifecycle.decline(requireId(id), input, {
      idempotencyKey: requireIdempotencyKey(key), operator: request.platformOperator, requestId: String(request.id),
    });
  }

  @Post(":id/delete")
  @RequiresPlatform("workspaces:manage")
  @HttpCode(200)
  remove(@Req() request: PlatformOperatorRequest, @Param("id") id: string) {
    return this.operations.deleteAccessRequest(
      requireId(id),
      request.platformOperator,
      String(request.id),
    );
  }
}

function decisionVersion(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !Number.isSafeInteger((value as Record<string, unknown>).expectedVersion) || Number((value as Record<string, unknown>).expectedVersion) < 1) throw new BadRequestException("Access request version is invalid");
  return Number((value as Record<string, unknown>).expectedVersion);
}
function approvalBody(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequestException("Provisioning details are required");
  const body = value as Record<string, unknown>;
  const deployment = body.deployment;
  if (!deployment || typeof deployment !== "object" || Array.isArray(deployment)) throw new BadRequestException("Deployment details are required");
  const d = deployment as Record<string, unknown>;
  const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  const retentionDays = Number(body.retentionDays ?? 90);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(slug) || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new BadRequestException("Workspace defaults are invalid");
  const region = typeof d.region === "string" ? d.region : "";
  const resourceProfile = typeof d.resourceProfile === "string" ? d.resourceProfile : "";
  const zammadVersion = typeof d.zammadVersion === "string" ? d.zammadVersion : "";
  if (!region || !isWorkspaceSize(resourceProfile) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(zammadVersion)) throw new BadRequestException("Deployment details are invalid");
  return { expectedVersion: decisionVersion({ expectedVersion: body.expectedVersion }), slug, retentionDays, deployment: { region, resourceProfile, zammadVersion } };
}
function requireIdempotencyKey(value: string | undefined) {
  if (!value || value.length > 255 || value.trim() !== value || /[\p{Cc}\p{Cf}]/u.test(value)) throw new BadRequestException("A valid Idempotency-Key header is required");
  return value;
}

function requireId(value: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value))
    throw new BadRequestException("Access request is invalid");
  return value;
}
function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "";
}
