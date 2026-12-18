import {
  isCalendarDate,
  parseCompanyDetails,
  parseLegalText,
  PUBLIC_SITE_KINDS,
  type PublicSiteKind,
} from "@wasalx/core/public-site";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { PlatformOperationsService } from "./platform-operations.service.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";

/** Operators edit the terms, the privacy policy and the company details that the public pages show. */
@Controller("platform/v1/public-site")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PublicSiteEditorController {
  constructor(private readonly operations: PlatformOperationsService) {}

  @Get()
  @RequiresPlatform("settings:manage")
  @Header("Cache-Control", "no-store")
  current() {
    return this.operations.publicSite();
  }

  @Get(":kind/history")
  @RequiresPlatform("settings:manage")
  @Header("Cache-Control", "no-store")
  history(@Param("kind") kind: string, @Query("cursor") cursor?: string) {
    return this.operations.publicSiteHistory(
      requireKind(kind),
      cursor === undefined ? null : requireVersion(cursor),
    );
  }

  @Get(":kind/versions/:version")
  @RequiresPlatform("settings:manage")
  @Header("Cache-Control", "no-store")
  version(@Param("kind") kind: string, @Param("version") version: string) {
    return this.operations.publicSiteVersion(
      requireKind(kind),
      requireVersion(version),
    );
  }

  @Post(":kind")
  @RequiresPlatform("settings:manage")
  @HttpCode(200)
  save(
    @Req() request: PlatformOperatorRequest,
    @Param("kind") kindValue: string,
    @Body() body: unknown,
  ) {
    const kind = requireKind(kindValue);
    const input =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const names = ["content", "expectedVersion"];
    if (kind !== "company") names.splice(1, 0, "effectiveFrom");
    if (
      Object.keys(input).sort().join() !== names.join() ||
      !Number.isSafeInteger(input.expectedVersion) ||
      Number(input.expectedVersion) < 0 ||
      Number(input.expectedVersion) > 1_000_000 ||
      (kind !== "company" && !isCalendarDate(input.effectiveFrom))
    )
      throw invalid();
    const parsed =
      kind === "company"
        ? parseCompanyDetails(input.content)
        : parseLegalText(input.content);
    if (!parsed.ok) throw invalid();
    return this.operations.savePublicSite(
      {
        kind,
        expectedVersion: Number(input.expectedVersion),
        content: parsed.content,
        effectiveFrom:
          kind === "company" ? null : (input.effectiveFrom as string),
      },
      request.platformOperator,
      String(request.id),
    );
  }
}

function requireKind(value: string): PublicSiteKind {
  const kind = PUBLIC_SITE_KINDS.find((item) => item === value);
  if (!kind) throw new NotFoundException("The public text was not found");
  return kind;
}
function requireVersion(value: string) {
  if (!/^[1-9]\d{0,6}$/u.test(value)) throw invalid();
  return Number(value);
}
function invalid() {
  return new BadRequestException("Public text change is invalid");
}
