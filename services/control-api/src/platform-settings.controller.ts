import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { isProductFeature } from "@wasalx/core/product-features";
import { isMetaAppId } from "./meta-webhook-apps.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import { PlatformSettingsService } from "./platform-settings.service.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";
import { isWebhookSecretReference } from "./webhook-secret.service.js";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
// A workspace's own secrets live under these paths and never belong to a Meta app.
const WORKSPACE_REFERENCE =
  /^secret:\/\/(?:tenants\/|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/)/iu;
const MODES = ["EVERYONE", "SELECTED", "NOBODY"];
const PAGE_SIZE = 50;

@Controller("platform/v1/settings")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PlatformSettingsController {
  constructor(private readonly settings: PlatformSettingsService) {}

  @RequiresPlatform("settings:manage")
  @Get("features")
  @Header("Cache-Control", "no-store")
  features() {
    return this.settings.features();
  }

  @RequiresPlatform("settings:manage")
  @Get("registry")
  @Header("Cache-Control", "no-store")
  registry() {
    return this.settings.platformSettings();
  }

  @RequiresPlatform("settings:manage")
  @Get("platform")
  @Header("Cache-Control", "no-store")
  platform() {
    return this.settings.platformSettings();
  }

  @RequiresPlatform("settings:manage")
  @Put("registry/:key")
  setPlatformSetting(
    @Req() request: PlatformOperatorRequest,
    @Param("key") key: string,
    @Body() body: unknown,
  ) {
    const input = fields(body, ["value", "expectedVersion"]);
    return this.settings.setPlatformSetting(
      key,
      input.value,
      versionAtLeastOne(input.expectedVersion),
      actor(request),
    );
  }

  @RequiresPlatform("settings:manage")
  @Put("platform/:key")
  setPlatformSettingAlias(
    @Req() request: PlatformOperatorRequest,
    @Param("key") key: string,
    @Body() body: unknown,
  ) {
    const input = fields(body, ["value", "expectedVersion"]);
    return this.settings.setPlatformSetting(
      key,
      input.value,
      versionAtLeastOne(input.expectedVersion),
      actor(request),
    );
  }

  @RequiresPlatform("settings:manage")
  @Get("features/:key/workspaces")
  @Header("Cache-Control", "no-store")
  workspaces(
    @Req() request: PlatformOperatorRequest,
    @Param("key") key: string,
    @Query("query") query?: unknown,
    @Query("cursor") cursor?: unknown,
  ) {
    return this.settings.workspaces(
      feature(key),
      { query: search(query), cursor: optionalUuid(cursor), limit: PAGE_SIZE },
      actor(request),
    );
  }

  @RequiresPlatform("settings:manage")
  @Get("features/:key/history")
  @Header("Cache-Control", "no-store")
  history(@Param("key") key: string, @Query("cursor") cursor?: unknown) {
    return this.settings.history(feature(key), {
      cursor: optionalUuid(cursor),
      limit: PAGE_SIZE,
    });
  }

  @RequiresPlatform("settings:manage")
  @Put("features/:key")
  setMode(
    @Req() request: PlatformOperatorRequest,
    @Param("key") key: string,
    @Body() body: unknown,
  ) {
    const input = fields(body, ["mode", "expectedVersion"]);
    if (typeof input.mode !== "string" || !MODES.includes(input.mode))
      throw new BadRequestException("Feature mode is invalid");
    return this.settings.setMode(
      feature(key),
      input.mode,
      version(input.expectedVersion),
      actor(request),
    );
  }

  @RequiresPlatform("settings:manage")
  @Put("features/:key/workspaces/:tenantId")
  setWorkspace(
    @Req() request: PlatformOperatorRequest,
    @Param("key") key: string,
    @Param("tenantId") tenantId: string,
    @Body() body: unknown,
  ) {
    const { enabled, expectedVersion } = fields(body, [
      "enabled",
      "expectedVersion",
    ]);
    if (enabled !== null && typeof enabled !== "boolean")
      throw new BadRequestException("Workspace setting is invalid");
    if (!UUID.test(tenantId))
      throw new BadRequestException("Workspace must be a UUID");
    return this.settings.setWorkspace(
      feature(key),
      tenantId,
      enabled,
      version(expectedVersion),
      actor(request),
    );
  }

  @RequiresPlatform("settings:manage")
  @Get("meta-apps")
  @Header("Cache-Control", "no-store")
  metaApps() {
    return this.settings.metaApps();
  }

  @RequiresPlatform("settings:manage")
  @Put("meta-apps/:appId")
  saveMetaApp(
    @Req() request: PlatformOperatorRequest,
    @Param("appId") appId: string,
    @Body() body: unknown,
  ) {
    const input = fields(body, [
      "secretReference",
      "verifyTokenReference",
      "enabled",
      "expectedVersion",
    ]);
    if (!isMetaAppId(appId))
      throw new BadRequestException("Meta app ID is invalid");
    if (typeof input.enabled !== "boolean")
      throw new BadRequestException("Meta app state is invalid");
    const secretReference = appReference(input.secretReference),
      verifyTokenReference = appReference(input.verifyTokenReference);
    if (secretReference === verifyTokenReference)
      throw new BadRequestException(
        "The app secret and verification token need separate references",
      );
    return this.settings.saveMetaApp(
      {
        appId,
        secretReference,
        verifyTokenReference,
        enabled: input.enabled,
        expectedVersion: version(input.expectedVersion),
      },
      actor(request),
    );
  }
}

function actor(request: PlatformOperatorRequest) {
  return { operator: request.platformOperator, requestId: String(request.id) };
}
function feature(key: string) {
  if (!isProductFeature(key))
    throw new NotFoundException("The feature was not found");
  return key;
}
function fields(value: unknown, names: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== [...names].sort().join()
  )
    throw new BadRequestException("Settings change is invalid");
  return value as Record<string, unknown>;
}
function version(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new BadRequestException("Expected version is invalid");
  return value;
}
function versionAtLeastOne(value: unknown) {
  const result = version(value);
  if (result < 1) throw new BadRequestException("Expected version is invalid");
  return result;
}
function optionalUuid(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !UUID.test(value))
    throw new BadRequestException("Page cursor is invalid");
  return value;
}
function search(value: unknown) {
  if (value === undefined) return null;
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 160 || /[\p{Cc}\p{Cf}]/u.test(text))
    throw new BadRequestException("Workspace search is invalid");
  return text;
}
function appReference(value: unknown) {
  if (!isWebhookSecretReference(value) || WORKSPACE_REFERENCE.test(value))
    throw new BadRequestException("Secret reference is invalid");
  return value;
}
