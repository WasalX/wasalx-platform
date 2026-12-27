import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Put,
  Req,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import {
  WORKSPACE_LOGO_MAX_BYTES,
  workspaceLogoValid,
} from "@wasalx/core/workspace-logo";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1")
export class WorkspaceLogoController {
  constructor(private readonly database: DatabaseService) {}

  /** Every member sees the logo, whatever their role. */
  @Get("workspace/logo")
  @Requires("connection:read")
  async read(@Req() request: AuthenticatedRequest) {
    const row = (
      await this.database.rows<{ image: Buffer; sha256: string }>(
        request.principal.tenantId,
        "SELECT image,sha256 FROM workspace_logos WHERE tenant_id=$1",
        [request.principal.tenantId],
      )
    )[0];
    if (!row) throw new NotFoundException("The workspace has no logo");
    return { image: row.image.toString("base64"), sha256: row.sha256 };
  }

  @Put("settings/workspace/logo")
  @Requires("settings:write")
  async save(
    @Req() request: AuthenticatedRequest,
    @Body() body: { image?: unknown },
  ) {
    requireOwner(request);
    const image = logoBytes(body?.image);
    const sha256 = createHash("sha256").update(image).digest("hex");
    return this.change(
      request,
      "settings.workspace_logo_changed",
      sha256,
      (client) =>
        client.query(
          `INSERT INTO workspace_logos(tenant_id,image,sha256) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id) DO UPDATE SET image=EXCLUDED.image,sha256=EXCLUDED.sha256,updated_at=now()`,
          [request.principal.tenantId, image, sha256],
        ),
    );
  }

  @Delete("settings/workspace/logo")
  @Requires("settings:write")
  async remove(@Req() request: AuthenticatedRequest) {
    requireOwner(request);
    return this.change(
      request,
      "settings.workspace_logo_removed",
      null,
      (client) =>
        client.query("DELETE FROM workspace_logos WHERE tenant_id=$1", [
          request.principal.tenantId,
        ]),
    );
  }

  private change(
    request: AuthenticatedRequest,
    action: string,
    sha256: string | null,
    write: (
      client: Parameters<Parameters<DatabaseService["withTenant"]>[1]>[0],
    ) => Promise<unknown>,
  ) {
    const { tenantId } = request.principal;
    return this.database.withTenant(tenantId, async (client) => {
      const previous =
        (
          await client.query<{ sha256: string }>(
            "SELECT sha256 FROM workspace_logos WHERE tenant_id=$1 FOR UPDATE",
            [tenantId],
          )
        ).rows[0]?.sha256 ?? null;
      // Repeating a save changes nothing, so it leaves no audit entry.
      if (previous !== sha256) {
        await write(client);
        await appendAudit(client, request.principal, {
          action,
          targetType: "tenant",
          targetId: tenantId,
          requestId: String(request.id),
          previousValue: { logo_sha256: previous },
          newValue: { logo_sha256: sha256 },
        });
      }
      return { logo_sha256: sha256 };
    });
  }
}

function requireOwner(request: AuthenticatedRequest) {
  if (request.principal.role !== "tenant_owner")
    throw new ForbiddenException(
      "Only a tenant owner can change the workspace logo",
    );
}

function logoBytes(value: unknown) {
  const refused = () =>
    new BadRequestException({
      code: "WORKSPACE_LOGO_INVALID",
      message: "Choose another picture for the logo",
    });
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(WORKSPACE_LOGO_MAX_BYTES / 3) * 4
  )
    throw refused();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || !workspaceLogoValid(bytes))
    throw refused();
  return bytes;
}
